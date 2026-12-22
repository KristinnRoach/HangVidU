import { env, SELF } from 'cloudflare:test';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vite-plus/test';

// Coverage for the Users → D1 slice: profile, handle directory lookup,
// contacts CRUD, and the request/accept handshake (incl. the mailbox nudge).
// Auth harness (mocked JWKS + locally signed RS256 tokens) mirrors
// data-worker.test.ts.

const PROJECT_ID = (env as { FIREBASE_PROJECT_ID: string }).FIREBASE_PROJECT_ID;
const KID = 'test-key-1';
const ORIGIN = 'https://hangvidu.com';
const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let privateKey: CryptoKey;
const originalFetch = globalThis.fetch;
const NO_MESSAGE = Symbol('no message');

function b64urlFromString(s: string): string {
  return b64urlFromBytes(new TextEncoder().encode(s).buffer);
}
function b64urlFromBytes(buf: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
function validClaims(
  sub: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    iat: now - 10,
    exp: now + 3600,
    sub,
    ...extra,
  };
}
async function signToken(
  sub: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const headerB64 = b64urlFromString(
    JSON.stringify({ alg: 'RS256', kid: KID }),
  );
  const payloadB64 = b64urlFromString(JSON.stringify(validClaims(sub, extra)));
  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  return `${headerB64}.${payloadB64}.${b64urlFromBytes(sig)}`;
}

function req(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(`https://data${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: ORIGIN,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function connectMailbox(token: string) {
  const res = await SELF.fetch('https://data/users/me/mailbox/ws', {
    headers: {
      Upgrade: 'websocket',
      Origin: ORIGIN,
      'Sec-WebSocket-Protocol': `bearer, ${token}`,
    },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const queue: unknown[] = [];
  const waiters: ((m: unknown) => void)[] = [];
  ws.addEventListener('message', (event: MessageEvent) => {
    const parsed = JSON.parse(event.data as string) as unknown;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  return {
    close: () => ws.close(),
    next: () =>
      Promise.race([
        new Promise<unknown>((resolve) => {
          const queued = queue.shift();
          if (queued) resolve(queued);
          else waiters.push(resolve);
        }),
        new Promise<typeof NO_MESSAGE>((resolve) =>
          setTimeout(() => resolve(NO_MESSAGE), 200),
        ),
      ]),
  };
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  privateKey = pair.privateKey;
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const jwks = { keys: [{ ...publicJwk, kid: KID, alg: 'RS256', use: 'sig' }] };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();
    if (url === JWKS_URL) {
      return new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { 'cache-control': 'max-age=3600' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM contact_requests'),
    env.DB.prepare('DELETE FROM contacts'),
    env.DB.prepare('DELETE FROM conversation_members'),
    env.DB.prepare('DELETE FROM conversations'),
    env.DB.prepare('DELETE FROM users'),
  ]);
});

describe('profile + directory', () => {
  it('saves a profile and looks it up by handle (discoverable only)', async () => {
    const alice = await signToken('alice');
    await req('PUT', '/users/me/profile', alice, {
      displayName: 'Alice',
      username: 'alice99',
    });

    // Bob finds Alice by handle.
    const bob = await signToken('bob');
    const found = await (
      await req('GET', '/users/lookup?handle=alice99', bob)
    ).json();
    expect(found.users).toHaveLength(1);
    expect(found.users[0]).toMatchObject({
      uid: 'alice',
      displayName: 'Alice',
      username: 'alice99',
    });

    // Alice opts out → no longer findable.
    await req('PUT', '/users/me/discoverable', alice, { discoverable: false });
    const gone = await (
      await req('GET', '/users/lookup?handle=alice99', bob)
    ).json();
    expect(gone.users).toHaveLength(0);
  });

  it('saves the read receipt setting on the own profile only', async () => {
    const alice = await signToken('alice');
    const ownSetting = async () =>
      (await (await req('GET', '/users/me/profile', alice)).json()).profile
        .shareReadReceipts;
    expect(await ownSetting()).toBe(true);

    const invalid = await req('PUT', '/users/me/share-read-receipts', alice, {
      shareReadReceipts: 'no',
    });
    expect(invalid.status).toBe(400);
    expect(await ownSetting()).toBe(true);

    const saved = await req('PUT', '/users/me/share-read-receipts', alice, {
      shareReadReceipts: false,
    });
    expect(saved.status).toBe(200);
    expect(await ownSetting()).toBe(false);

    const bob = await signToken('bob');
    const seenByBob = await (
      await req('GET', '/users/alice/profile', bob)
    ).json();
    expect(seenByBob.profile).not.toHaveProperty('shareReadReceipts');
  });

  it('looks up handles by partial, case-insensitive query', async () => {
    const alice = await signToken('alice');
    await req('PUT', '/users/me/profile', alice, {
      displayName: 'Alice Smith',
      username: 'alice_smith',
    });

    const bob = await signToken('bob');
    const found = await (
      await req('GET', '/users/lookup?handle=Alice%20Sm', bob)
    ).json();
    expect(found.users).toHaveLength(1);
    expect(found.users[0]).toMatchObject({
      uid: 'alice',
      username: 'alice_smith',
    });
  });

  it('matches Icelandic letters against romanized handles', async () => {
    const david = await signToken('david');
    await req('PUT', '/users/me/profile', david, {
      displayName: 'David',
      username: 'david',
    });

    const bob = await signToken('bob');
    const found = await (
      await req('GET', '/users/lookup?handle=Dav%C3%AD%C3%B0', bob)
    ).json();
    expect(found.users).toHaveLength(1);
    expect(found.users[0]).toMatchObject({
      uid: 'david',
      username: 'david',
    });
  });

  it('rejects a colliding handle with 409', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');
    await req('PUT', '/users/me/profile', alice, { username: 'shared' });
    const res = await req('PUT', '/users/me/profile', bob, {
      username: 'SHARED',
    });
    expect(res.status).toBe(409);
  });

  it('normalizes valid handles to lowercase and rejects invalid profile input with 400', async () => {
    const alice = await signToken('alice');
    const saved = await req('PUT', '/users/me/profile', alice, {
      displayName: '  Alice  ',
      username: '  Alice_99 ',
    });
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({
      profile: {
        displayName: 'Alice',
        username: 'alice_99',
        discoverable: true,
      },
    });

    const badHandle = await req('PUT', '/users/me/profile', alice, {
      username: 'bad handle!',
    });
    expect(badHandle.status).toBe(400);
    await expect(badHandle.json()).resolves.toEqual({
      error: 'invalid_username',
    });

    const tooLongName = await req('PUT', '/users/me/profile', alice, {
      displayName: 'a'.repeat(81),
    });
    expect(tooLongName.status).toBe(400);
    await expect(tooLongName.json()).resolves.toEqual({
      error: 'display_name_too_long',
    });

    const blankName = await req('PUT', '/users/me/profile', alice, {
      displayName: '   ',
    });
    expect(blankName.status).toBe(400);
    await expect(blankName.json()).resolves.toEqual({
      error: 'display_name_required',
    });

    const blankHandle = await req('PUT', '/users/me/profile', alice, {
      username: '   ',
    });
    expect(blankHandle.status).toBe(400);
    await expect(blankHandle.json()).resolves.toEqual({
      error: 'invalid_username',
    });
  });

  it('ignores a client-sent emailHash and derives it from the verified token', async () => {
    // HangVidU#18: claiming an email key must require proof of ownership.
    const victimHash = 'YXR0YWNrZXItdGFyZ2V0QGV4YW1wbGUuY29t'; // attacker-target@example.com
    const mallory = await signToken('mallory');
    await req('PUT', '/users/me/profile', mallory, {
      displayName: 'Mallory',
      emailHash: victimHash,
    });
    const unverified = await signToken('eve', {
      email: 'attacker-target@example.com',
      email_verified: false,
    });
    await req('PUT', '/users/me/profile', unverified, { displayName: 'Eve' });

    const bob = await signToken('bob');
    const lookupVictim = () =>
      req(
        'GET',
        `/users/lookup?emailHash=${encodeURIComponent(victimHash)}`,
        bob,
      ).then((r) => r.json());
    expect((await lookupVictim()).users).toHaveLength(0);

    // Verified email: normalized and hashed like src/lib/utils/email-hash.js.
    const alice = await signToken('alice', {
      email: '  Ölf+?@Example.COM ',
      email_verified: true,
    });
    await req('PUT', '/users/me/profile', alice, {
      displayName: 'Alice',
      emailHash: victimHash,
    });
    expect((await lookupVictim()).users).toHaveLength(0);
    const found = await (
      await req('GET', '/users/lookup?emailHash=w7ZsZis-QGV4YW1wbGUuY29t', bob)
    ).json();
    expect(found.users).toEqual([expect.objectContaining({ uid: 'alice' })]);
  });

  it('lookup returns an array and excludes the caller', async () => {
    const alice = await signToken('alice');
    await req('PUT', '/users/me/profile', alice, { username: 'alice99' });
    const self = await (
      await req('GET', '/users/lookup?handle=alice99', alice)
    ).json();
    expect(Array.isArray(self.users)).toBe(true);
    expect(self.users).toHaveLength(0);
  });
});

describe('contacts CRUD', () => {
  it('upserts, lists, patches, and removes a contact', async () => {
    const alice = await signToken('alice');
    const resolved = await (
      await req('POST', '/conversations/resolve-direct', alice, {
        otherUserId: 'bob',
      })
    ).json<{ conversationId: string }>();

    await req('POST', '/users/me/contacts', alice, {
      contactId: 'bob',
      conversationId: resolved.conversationId,
    });

    let list = await (await req('GET', '/users/me/contacts', alice)).json();
    expect(list.contacts).toHaveLength(1);
    expect(list.contacts[0]).toMatchObject({
      contactId: 'bob',
      conversationId: resolved.conversationId,
    });

    await req('PATCH', '/users/me/contacts/bob', alice, {
      lastInteractionAt: 123,
    });
    list = await (await req('GET', '/users/me/contacts', alice)).json();
    expect(list.contacts[0]).toMatchObject({
      conversationId: resolved.conversationId,
      lastInteractionAt: 123,
    });

    await req('DELETE', '/users/me/contacts/bob', alice);
    list = await (await req('GET', '/users/me/contacts', alice)).json();
    expect(list.contacts).toHaveLength(0);
  });

  it('rejects a conversationId the caller is not a member of', async () => {
    const alice = await signToken('alice');
    await req('POST', '/users/me/contacts', alice, {
      contactId: 'bob',
      conversationId: '00000000-0000-4000-8000-000000000000',
    });
    const list = await (await req('GET', '/users/me/contacts', alice)).json();
    expect(list.contacts[0].conversationId).toBeNull();
  });
});

describe('contact request handshake', () => {
  it('delivers a nudge, then accept saves the contact on both sides', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');
    await req('PUT', '/users/me/profile', alice, { displayName: 'Alice' });

    const bobMailbox = await connectMailbox(bob);
    try {
      const res = await req('POST', '/contact-requests', alice, {
        toId: 'bob',
      });
      expect(res.status).toBe(200);

      const nudge = await bobMailbox.next();
      expect(nudge).toMatchObject({
        t: 'contact_request',
        fromId: 'alice',
        fromName: 'Alice',
      });

      const incoming = await (
        await req('GET', '/contact-requests', bob)
      ).json();
      expect(incoming.requests).toHaveLength(1);
      expect(incoming.requests[0]).toMatchObject({
        fromId: 'alice',
        fromName: 'Alice',
      });

      const outgoing = await (
        await req('GET', '/contact-requests?direction=outgoing', alice)
      ).json();
      expect(outgoing.requests).toHaveLength(1);
      expect(outgoing.requests[0]).toMatchObject({
        fromId: 'alice',
        toId: 'bob',
      });

      const accept = await req('POST', '/contact-requests/alice/accept', bob);
      expect(accept.status).toBe(200);
      const accepted = (await accept.json()) as { conversationId: string };
      expect(accepted.conversationId).toBeTruthy();

      const bobContacts = await (
        await req('GET', '/users/me/contacts', bob)
      ).json();
      const aliceContacts = await (
        await req('GET', '/users/me/contacts', alice)
      ).json();
      expect(bobContacts.contacts).toContainEqual(
        expect.objectContaining({
          contactId: 'alice',
          displayName: 'Alice',
          conversationId: accepted.conversationId,
        }),
      );
      expect(aliceContacts.contacts).toContainEqual(
        expect.objectContaining({
          contactId: 'bob',
          conversationId: accepted.conversationId,
        }),
      );

      // Request no longer pending for Bob.
      const after = await (await req('GET', '/contact-requests', bob)).json();
      expect(after.requests).toHaveLength(0);
    } finally {
      bobMailbox.close();
    }
  });

  it('declines a request without creating contacts', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');
    await req('PUT', '/users/me/profile', alice, { displayName: 'Alice' });
    await req('POST', '/contact-requests', alice, { toId: 'bob' });

    const declined = await req('POST', '/contact-requests/alice/decline', bob);
    expect(declined.status).toBe(200);

    const incoming = await (await req('GET', '/contact-requests', bob)).json();
    expect(incoming.requests).toHaveLength(0);
    const bobContacts = await (
      await req('GET', '/users/me/contacts', bob)
    ).json();
    expect(bobContacts.contacts).toHaveLength(0);
  });

  it('accepting clears the reverse pending request (mutual requests)', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');

    // Both sides send a request to each other before either accepts.
    await req('POST', '/contact-requests', alice, { toId: 'bob' });
    await req('POST', '/contact-requests', bob, { toId: 'alice' });

    // Bob accepts Alice's request.
    const accept = await req('POST', '/contact-requests/alice/accept', bob);
    expect(accept.status).toBe(200);

    // Neither side has a stale incoming request afterwards.
    const bobIncoming = await (
      await req('GET', '/contact-requests', bob)
    ).json();
    const aliceIncoming = await (
      await req('GET', '/contact-requests', alice)
    ).json();
    expect(bobIncoming.requests).toHaveLength(0);
    expect(aliceIncoming.requests).toHaveLength(0);
  });

  it('does not create a request when the pair are already contacts', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');
    await req('POST', '/contact-requests', alice, { toId: 'bob' });
    await req('POST', '/contact-requests/alice/accept', bob);

    const bobMailbox = await connectMailbox(bob);
    try {
      // Alice tries to request Bob again after they're connected.
      const res = await req('POST', '/contact-requests', alice, {
        toId: 'bob',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ alreadyContacts: true });
      expect(await bobMailbox.next()).toBe(NO_MESSAGE);

      // Bob sees no new incoming request.
      const bobIncoming = await (
        await req('GET', '/contact-requests', bob)
      ).json();
      expect(bobIncoming.requests).toHaveLength(0);
    } finally {
      bobMailbox.close();
    }
  });

  it('reopens an accepted request after the sender deletes the contact', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');
    await req('POST', '/contact-requests', alice, { toId: 'bob' });
    await req('POST', '/contact-requests/alice/accept', bob);
    await req('DELETE', '/users/me/contacts/bob', alice);

    const bobMailbox = await connectMailbox(bob);
    try {
      const res = await req('POST', '/contact-requests', alice, {
        toId: 'bob',
      });
      expect(res.status).toBe(200);
      expect(await bobMailbox.next()).toMatchObject({
        t: 'contact_request',
        fromId: 'alice',
      });

      const bobIncoming = await (
        await req('GET', '/contact-requests', bob)
      ).json();
      expect(bobIncoming.requests).toHaveLength(1);
      expect(bobIncoming.requests[0]).toMatchObject({ fromId: 'alice' });
    } finally {
      bobMailbox.close();
    }
  });

  it('connects referral users without a pending request', async () => {
    const alice = await signToken('alice');
    const bob = await signToken('bob');

    const connected = await req('POST', '/referrals/connect', bob, {
      referrerId: 'alice',
    });
    expect(connected.status).toBe(200);
    const body = (await connected.json()) as { conversationId: string };
    expect(body.conversationId).toBeTruthy();

    const bobContacts = await (
      await req('GET', '/users/me/contacts', bob)
    ).json();
    const aliceContacts = await (
      await req('GET', '/users/me/contacts', alice)
    ).json();
    expect(bobContacts.contacts).toContainEqual(
      expect.objectContaining({
        contactId: 'alice',
        conversationId: body.conversationId,
      }),
    );
    expect(aliceContacts.contacts).toContainEqual(
      expect.objectContaining({
        contactId: 'bob',
        conversationId: body.conversationId,
      }),
    );
  });
});
