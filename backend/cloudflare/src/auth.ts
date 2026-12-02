import type { WorkerEnv } from './types';

export interface Identity {
  userId: string;
  /** Present only when the token's `email_verified` claim is true. */
  verifiedEmail?: string;
  token: string;
  /** Set for the Firebase Functions relay; see authenticateRingerDecline. */
  ringerDecline?: true;
}

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SEC = 300;

interface KeyCache {
  keys: Map<string, CryptoKey>;
  expiresAt: number;
}

let keyCache: KeyCache | null = null;

export async function authenticate(
  request: Request,
  env: WorkerEnv,
): Promise<Identity | null> {
  const header = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const token = match?.[1]?.trim();
  if (!token) return null;

  return authenticateToken(token, env);
}

/**
 * The Android Ringer holds device credentials (verified by the Firebase
 * function declineNativeCall), not a Firebase ID token. That function relays
 * the decline with a shared key and the device owner's uid. Callers must limit
 * this identity to declining a call.
 */
export function authenticateRingerDecline(
  request: Request,
  env: WorkerEnv,
): Identity | null {
  const key = env.RINGER_DECLINE_KEY;
  const match = /^Internal\s+(.+)$/i.exec(
    request.headers.get('Authorization') ?? '',
  );
  const userId = request.headers.get('X-HangVidU-User')?.trim();
  if (!key || !match || !userId) return null;

  const encoder = new TextEncoder();
  const given = encoder.encode(match[1].trim());
  const expected = encoder.encode(key);
  if (
    given.byteLength !== expected.byteLength ||
    !crypto.subtle.timingSafeEqual(given, expected)
  ) {
    return null;
  }
  return { userId, token: '', ringerDecline: true };
}

export async function authenticateWebSocket(
  request: Request,
  env: WorkerEnv,
): Promise<Identity | null> {
  const protocols = request.headers.get('Sec-WebSocket-Protocol') ?? '';
  const parts = protocols.split(',').map((part) => part.trim());
  const token = parts[0] === 'bearer' ? parts[1] : undefined;
  return token ? authenticateToken(token, env) : null;
}

async function authenticateToken(
  token: string,
  env: WorkerEnv,
): Promise<Identity | null> {
  const identity = await verifyFirebaseIdToken(token, env);
  return identity ? { ...identity, token } : null;
}

async function verifyFirebaseIdToken(
  token: string,
  env: WorkerEnv,
): Promise<Omit<Identity, 'token'> | null> {
  const segments = token.split('.');
  if (segments.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = segments;

  const header = decodeJson(headerB64);
  const claims = decodeJson(payloadB64);
  if (!header || !claims) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;

  const projectId = env.FIREBASE_PROJECT_ID;
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== projectId) return null;
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) return null;
  if (typeof claims.exp !== 'number' || claims.exp <= now) return null;
  if (typeof claims.iat !== 'number' || claims.iat > now + CLOCK_SKEW_SEC) {
    return null;
  }
  if (
    typeof claims.auth_time === 'number' &&
    claims.auth_time > now + CLOCK_SKEW_SEC
  ) {
    return null;
  }
  if (typeof claims.sub !== 'string' || !claims.sub) return null;

  const key = await getSigningKey(header.kid);
  if (!key) return null;

  const signature = base64UrlToBytes(signatureB64);
  if (!signature) return null;
  const signed = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    signature,
    signed,
  );
  if (!valid) return null;

  const verifiedEmail =
    claims.email_verified === true && typeof claims.email === 'string'
      ? claims.email
      : undefined;
  return { userId: claims.sub, verifiedEmail };
}

async function getSigningKey(kid: string): Promise<CryptoKey | null> {
  if (!keyCache || keyCache.expiresAt <= Date.now()) {
    const refreshed = await fetchSigningKeys();
    if (refreshed.keys.size > 0) {
      keyCache = refreshed;
    } else if (keyCache) {
      console.warn(
        '[auth] JWKS refresh yielded no usable keys; keeping cache',
        {
          cachedKeys: keyCache.keys.size,
          cacheExpiresAt: keyCache.expiresAt,
        },
      );
    }
  }
  return keyCache?.keys.get(kid) ?? null;
}

async function fetchSigningKeys(): Promise<KeyCache> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  let response: Response;
  try {
    response = await fetch(JWKS_URL, { signal: controller.signal });
  } catch (error) {
    clearTimeout(timeoutId);
    logJwksProblem('fetch', error);
    return { keys: new Map(), expiresAt: 0 };
  }
  clearTimeout(timeoutId);

  if (!response.ok) {
    logJwksProblem('response', response.status);
    return { keys: new Map(), expiresAt: 0 };
  }

  let body: { keys?: (JsonWebKey & { kid?: string })[] };
  try {
    body = (await response.json()) as {
      keys?: (JsonWebKey & { kid?: string })[];
    };
  } catch (error) {
    logJwksProblem('parse', error);
    return { keys: new Map(), expiresAt: 0 };
  }

  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (typeof jwk.kid !== 'string') continue;
    try {
      keys.set(
        jwk.kid,
        await crypto.subtle.importKey(
          'jwk',
          jwk,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify'],
        ),
      );
    } catch {
      // Skip unusable key.
    }
  }

  const maxAge = parseMaxAge(response.headers.get('Cache-Control'));
  return { keys, expiresAt: Date.now() + maxAge * 1000 };
}

function logJwksProblem(
  stage: 'fetch' | 'response' | 'parse',
  errorOrStatus?: unknown,
): void {
  console.error('[auth] Firebase JWKS lookup failed', {
    stage,
    jwksUrl: JWKS_URL,
    error:
      typeof errorOrStatus === 'number'
        ? { status: errorOrStatus }
        : describeError(errorOrStatus),
    cachedKeys: keyCache?.keys.size ?? 0,
    cacheExpiresAt: keyCache?.expiresAt ?? null,
  });
}

function describeError(
  error: unknown,
): { name?: string; message?: string } | unknown {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return error;
}

function parseMaxAge(cacheControl: string | null): number {
  const match = cacheControl?.match(/max-age=(\d+)/);
  const seconds = match ? Number(match[1]) : 3600;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 3600;
}

function base64UrlToBase64(segment: string): string {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  return base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
}

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const bytes = base64UrlToBytes(segment);
    if (!bytes) return null;
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function base64UrlToBytes(segment: string): ArrayBuffer | null {
  try {
    const binary = atob(base64UrlToBase64(segment));
    const buffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return buffer;
  } catch {
    return null;
  }
}
