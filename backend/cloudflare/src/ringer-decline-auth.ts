import type { Identity } from './auth';
import type { WorkerEnv } from './types';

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
