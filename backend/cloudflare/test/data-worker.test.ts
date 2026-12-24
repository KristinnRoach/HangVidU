import { env, SELF } from 'cloudflare:test';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { insertMessage, resolveOrCreateDirect } from '../src/data/repo';

// End-to-end coverage of the security seam: the Bearer-auth + membership guard
// on a real route (GET /conversations/:id/messages), exercised through the full
// worker via SELF.fetch with a mocked JWKS and locally signed RS256 tokens. This
// is the chain we most don't want to break silently; the status codes are
// deliberate contracts (404 — not 403 — so non-members can't probe which ids
// exist). The JWKS-mock + signing harness mirrors files-worker.test.ts.

const PROJECT_ID = (env as { FIREBASE_PROJECT_ID: string }).FIREBASE_PROJECT_ID;
const KID = 'test-key-1';
const ORIGIN = 'https://hangvidu.com';
const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const TURN_API_TOKEN = 'test-turn-api-token';

let privateKey: CryptoKey;
const originalFetch = globalThis.fetch;
const NO_MESSAGE = Symbol('no message');
const turnCredentialFetch =
  vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

function b64urlFromString(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlFromBytes(buf: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]);
  return b64urlFromString(binary);
}

function validClaims(sub = 'user-a'): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    iat: now - 10,
    exp: now + 3600,
    sub,
  };
}

async function signToken(claims: Record<string, unknown>): Promise<string> {
  const headerB64 = b64urlFromString(
    JSON.stringify({ alg: 'RS256', kid: KID }),
  );
  const payloadB64 = b64urlFromString(JSON.stringify(claims));
  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  return `${headerB64}.${payloadB64}.${b64urlFromBytes(sig)}`;
}

function messagesRequest(conversationId: string, token?: string) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (token) headers.Authorization = `Bearer ${token}`;
  return SELF.fetch(
    `https://data/conversations/${encodeURIComponent(conversationId)}/messages`,
    { headers },
  );
}

function jsonPost(path: string, token: string, body: unknown) {
  return SELF.fetch(`https://data${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: ORIGIN,
    },
    body: JSON.stringify(body),
  });
}

function turnCredentialsRequest(token?: string) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (token) headers.Authorization = `Bearer ${token}`;
  return SELF.fetch('https://data/turn-credentials', {
    method: 'POST',
    headers,
  });
}

function jsonPut(path: string, token: string, body: unknown) {
  return SELF.fetch(`https://data${path}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: ORIGIN,
    },
    body: JSON.stringify(body),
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
  const waiters: ((message: unknown) => void)[] = [];
  ws.addEventListener('message', (event: MessageEvent) => {
    const parsed = JSON.parse(event.data as string) as unknown;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });

  return {
    close: () => ws.close(),
    next: () =>
      new Promise<unknown>((resolve) => {
        const queued = queue.shift();
        if (queued) resolve(queued);
        else waiters.push(resolve);
      }),
  };
}

async function connectConversation(conversationId: string, token: string) {
  const res = await SELF.fetch(
    `https://data/conversations/${encodeURIComponent(conversationId)}/ws`,
    {
      headers: {
        Upgrade: 'websocket',
        Origin: ORIGIN,
        'Sec-WebSocket-Protocol': `bearer, ${token}`,
      },
    },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  return {
    close: () => ws.close(),
    next: () =>
      new Promise<unknown>((resolve, reject) => {
        ws.addEventListener(
          'message',
          (event: MessageEvent) => resolve(JSON.parse(event.data as string)),
          { once: true },
        );
        ws.addEventListener(
          'close',
          () => reject(new Error('websocket closed before message')),
          { once: true },
        );
      }),
  };
}

async function nextOrNoMessage(
  socket: { next: () => Promise<unknown> },
  timeoutMs = 100,
): Promise<unknown | typeof NO_MESSAGE> {
  return Promise.race([
    socket.next(),
    new Promise<typeof NO_MESSAGE>((resolve) => {
      setTimeout(() => resolve(NO_MESSAGE), timeoutMs);
    }),
  ]);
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
    if (url.includes('/credentials/generate-ice-servers')) {
      return turnCredentialFetch(input, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  turnCredentialFetch.mockReset();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM message_reactions'),
    env.DB.prepare('DELETE FROM message_attachments'),
    env.DB.prepare('DELETE FROM messages'),
    env.DB.prepare('DELETE FROM conversation_members'),
    env.DB.prepare('DELETE FROM conversations'),
    env.DB.prepare('DELETE FROM users'),
  ]);
});

describe('POST /turn-credentials', () => {
  it('rejects unauthenticated requests without calling Cloudflare', async () => {
    const response = await turnCredentialsRequest();

    expect(response.status).toBe(401);
    expect(turnCredentialFetch).not.toHaveBeenCalled();
  });

  it('returns short-lived ICE servers without exposing the server API token', async () => {
    const iceServers = [
      { urls: 'stun:stun.cloudflare.com:3478' },
      {
        urls: 'turn:turn.cloudflare.com:3478?transport=udp',
        username: 'short-lived-user',
        credential: 'short-lived-credential',
      },
    ];
    turnCredentialFetch.mockImplementation(async () =>
      Response.json({ iceServers }, { status: 201 }),
    );
    const token = await signToken(validClaims());
    const before = Date.now();

    const response = await turnCredentialsRequest(token);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(turnCredentialFetch).toHaveBeenCalledOnce();
    const [url, init] = turnCredentialFetch.mock.calls[0];
    expect(String(url)).toContain('/credentials/generate-ice-servers');
    expect(init).toEqual({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TURN_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: 3600 }),
      signal: expect.any(AbortSignal),
    });
    const body = (await response.json()) as {
      iceServers: RTCIceServer[];
      expiresAt: number;
    };
    expect(body.iceServers).toEqual(iceServers);
    expect(body.expiresAt).toBeGreaterThan(before);
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(JSON.stringify(body)).not.toContain(TURN_API_TOKEN);
  });

  it.each([
    [
      'an HTTP error',
      () => new Response('sensitive upstream detail', { status: 500 }),
    ],
    [
      'an invalid response',
      () => Response.json({ iceServers: [] }, { status: 201 }),
    ],
    [
      'an ICE server without urls',
      () => Response.json({ iceServers: [{}] }, { status: 201 }),
    ],
    [
      'an ICE server with an invalid urls array',
      () =>
        Response.json(
          { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 42] }] },
          { status: 201 },
        ),
    ],
    [
      'an ICE server with a non-string username',
      () =>
        Response.json(
          {
            iceServers: [
              {
                urls: 'turn:turn.cloudflare.com:3478',
                username: 42,
              },
            ],
          },
          { status: 201 },
        ),
    ],
    [
      'an ICE server with a non-string credential',
      () =>
        Response.json(
          {
            iceServers: [
              {
                urls: 'turn:turn.cloudflare.com:3478',
                credential: null,
              },
            ],
          },
          { status: 201 },
        ),
    ],
  ])('sanitizes %s from Cloudflare', async (_label, createUpstreamResponse) => {
    turnCredentialFetch.mockImplementation(async () =>
      createUpstreamResponse(),
    );
    const token = await signToken(validClaims());

    const response = await turnCredentialsRequest(token);

    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'service unavailable' });
  });
});

describe('message reactions', () => {
  it('allows PUT in CORS preflight responses', async () => {
    const res = await SELF.fetch(
      'https://data/conversations/c1/messages/m1/reaction',
      { method: 'OPTIONS', headers: { Origin: ORIGIN } },
    );

    expect(res.status).toBe(204);
    const allowedMethods = res.headers.get('Access-Control-Allow-Methods');
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(allowedMethods).toContain(method);
    }
  });

  it('persists, hydrates, and broadcasts authoritative reaction counts', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    await insertMessage(
      env.DB,
      convoId,
      'm1',
      'user-a',
      'text',
      'hi',
      null,
      2000,
    );
    const aliceToken = await signToken(validClaims('user-a'));
    const bobToken = await signToken(validClaims('user-b'));
    const bobChannel = await connectConversation(convoId, bobToken);

    try {
      const eventPromise = bobChannel.next();
      const res = await jsonPut(
        `/conversations/${convoId}/messages/m1/reaction`,
        aliceToken,
        { reactionKey: 'heart' },
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        messageId: 'm1',
        reactions: [{ key: 'heart', count: 1, reactedByMe: true }],
      });
      expect(await eventPromise).toEqual({
        t: 'reaction',
        messageId: 'm1',
        actorUserId: 'user-a',
        actorReactionKey: 'heart',
        reactions: [{ key: 'heart', count: 1 }],
      });

      const history = await messagesRequest(convoId, bobToken);
      expect((await history.json()).messages[0].reactions).toEqual([
        { key: 'heart', count: 1, reactedByMe: false },
      ]);
    } finally {
      bobChannel.close();
    }
  });

  it('uses null to remove and rejects invalid or inaccessible reactions', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const otherConvoId = await resolveOrCreateDirect(
      env.DB,
      'user-c',
      'user-d',
      1000,
    );
    await insertMessage(
      env.DB,
      convoId,
      'm1',
      'user-a',
      'text',
      'hi',
      null,
      2000,
    );
    const token = await signToken(validClaims('user-a'));

    expect(
      (
        await jsonPut(`/conversations/${convoId}/messages/m1/reaction`, token, {
          reactionKey: 'heart',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jsonPut(`/conversations/${convoId}/messages/m1/reaction`, token, {
          reactionKey: null,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jsonPut(`/conversations/${convoId}/messages/m1/reaction`, token, {
          reactionKey: 'x'.repeat(65),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await jsonPut(
          `/conversations/${otherConvoId}/messages/m1/reaction`,
          token,
          { reactionKey: 'heart' },
        )
      ).status,
    ).toBe(404);
  });
});

describe('auth + membership guard on GET /conversations/:id/messages', () => {
  it('401s when no bearer token is provided', async () => {
    const res = await messagesRequest('any-id');
    expect(res.status).toBe(401);
  });

  it('401s an expired token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signToken({ ...validClaims(), exp: now - 1 });
    const res = await messagesRequest('any-id', token);
    expect(res.status).toBe(401);
  });

  it('401s a token for the wrong Firebase project (aud mismatch)', async () => {
    const token = await signToken({ ...validClaims(), aud: 'someone-else' });
    const res = await messagesRequest('any-id', token);
    expect(res.status).toBe(401);
  });

  it('404s a valid token for a non-member (no id probing)', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const token = await signToken(validClaims('user-c'));
    const res = await messagesRequest(convoId, token);
    expect(res.status).toBe(404);
  });

  it('200s a valid token for a member (positive control)', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const token = await signToken(validClaims('user-a'));
    const res = await messagesRequest(convoId, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });
});

describe('system messages', () => {
  it.each(['call.unanswered', 'call.declined', 'call.busy'] as const)(
    'persists and broadcasts %s with server-owned caller identity',
    async (systemType) => {
      const conversationId = await resolveOrCreateDirect(
        env.DB,
        'user-a',
        'user-b',
        1000,
      );
      const callerToken = await signToken(validClaims('user-a'));
      const calleeToken = await signToken(validClaims('user-b'));
      const calleeChannel = await connectConversation(
        conversationId,
        calleeToken,
      );

      try {
        const eventPromise = calleeChannel.next();
        const response = await jsonPost(
          `/conversations/${conversationId}/call-events`,
          callerToken,
          {
            messageId: `${systemType}-1`,
            kind: 'system',
            systemType,
            senderId: 'user-b',
          },
        );

        expect(response.status).toBe(200);
        const wire = (await response.json()).message;
        expect(wire).toMatchObject({
          conversationId,
          senderId: 'user-a',
          kind: 'system',
          body: null,
          systemType,
          attachments: [],
          reactions: [],
        });
        expect(await eventPromise).toEqual({ t: 'message', message: wire });

        const history = await messagesRequest(conversationId, calleeToken);
        expect((await history.json()).messages).toEqual([wire]);

        const retry = await jsonPost(
          `/conversations/${conversationId}/call-events`,
          callerToken,
          {
            messageId: `${systemType}-1`,
            systemType,
          },
        );
        expect(retry.status).toBe(200);
        expect((await retry.json()).message).toEqual(wire);

        const reaction = await jsonPut(
          `/conversations/${conversationId}/messages/${systemType}-1/reaction`,
          calleeToken,
          { reactionKey: 'heart' },
        );
        expect(reaction.status).toBe(404);
      } finally {
        calleeChannel.close();
      }
    },
  );

  it('persists completed-call metadata and fans silent mailbox activity', async () => {
    const conversationId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const callerToken = await signToken(validClaims('user-a'));
    const calleeToken = await signToken(validClaims('user-b'));
    const calleeMailbox = await connectMailbox(calleeToken);

    try {
      const completedActivity = calleeMailbox.next();
      const completed = await jsonPost(
        `/conversations/${conversationId}/call-events`,
        callerToken,
        {
          messageId: 'completed-1',
          systemType: 'call.completed',
          metadata: { audioOnly: true, durationSeconds: 83 },
        },
      );
      expect(completed.status).toBe(200);
      const completedWire = (await completed.json()).message;
      expect(completedWire).toMatchObject({
        kind: 'system',
        systemType: 'call.completed',
        systemMetadata: { audioOnly: true, durationSeconds: 83 },
      });
      expect(await completedActivity).toEqual({
        t: 'activity',
        conversationId,
        category: 'silent',
        sentAt: completedWire.sentAt,
      });

      const declinedActivity = calleeMailbox.next();
      const declined = await jsonPost(
        `/conversations/${conversationId}/call-events`,
        callerToken,
        { messageId: 'declined-1', systemType: 'call.declined' },
      );
      expect(declined.status).toBe(200);
      expect(await declinedActivity).toEqual({
        t: 'activity',
        conversationId,
        category: 'silent',
        sentAt: (await declined.json()).message.sentAt,
      });

      const missedActivity = calleeMailbox.next();
      const missed = await jsonPost(
        `/conversations/${conversationId}/call-events`,
        callerToken,
        { messageId: 'missed-1', systemType: 'call.unanswered' },
      );
      expect(missed.status).toBe(200);
      expect(await missedActivity).toEqual({
        t: 'activity',
        conversationId,
        category: 'missed_call',
        sentAt: (await missed.json()).message.sentAt,
      });
    } finally {
      calleeMailbox.close();
    }
  });

  it('rejects unknown system message types', async () => {
    const conversationId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const token = await signToken(validClaims('user-a'));

    const response = await jsonPost(
      `/conversations/${conversationId}/call-events`,
      token,
      {
        messageId: 'unknown-system-1',
        kind: 'system',
        systemType: 'anything.goes',
      },
    );

    expect(response.status).toBe(400);
  });
});

describe('PUT /conversations/:id/read round-trip', () => {
  it('persists the marker and surfaces it on GET /conversations for the reader only', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    await insertMessage(
      env.DB,
      convoId,
      'm1',
      'user-b',
      'text',
      'hi',
      null,
      2000,
    );
    const aToken = await signToken(validClaims('user-a'));
    const bToken = await signToken(validClaims('user-b'));

    const put = await jsonPut(`/conversations/${convoId}/read`, aToken, {});
    expect(put.status).toBe(200);
    const { lastReadAt } = (await put.json()) as { lastReadAt: number };
    expect(lastReadAt).toBeGreaterThan(0);

    const listA = await SELF.fetch('https://data/conversations', {
      headers: { Authorization: `Bearer ${aToken}`, Origin: ORIGIN },
    });
    const aBody = (await listA.json()) as {
      conversations: { id: string; last_read_at: number }[];
    };
    expect(
      aBody.conversations.find((c) => c.id === convoId)?.last_read_at,
    ).toBe(lastReadAt);

    const listB = await SELF.fetch('https://data/conversations', {
      headers: { Authorization: `Bearer ${bToken}`, Origin: ORIGIN },
    });
    const bBody = (await listB.json()) as {
      conversations: { id: string; last_read_at: number }[];
    };
    expect(
      bBody.conversations.find((c) => c.id === convoId)?.last_read_at,
    ).toBe(0);
  });

  it('broadcasts reads only while the reader shares read receipts', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const aToken = await signToken(validClaims('user-a'));
    const bToken = await signToken(validClaims('user-b'));
    const bChannel = await connectConversation(convoId, bToken);
    const share = (shareReadReceipts: boolean) =>
      jsonPut('/users/me/share-read-receipts', aToken, { shareReadReceipts });
    const read = async () => {
      const res = await jsonPut(`/conversations/${convoId}/read`, aToken, {});
      expect(res.status).toBe(200);
      return ((await res.json()) as { lastReadAt: number }).lastReadAt;
    };

    try {
      const event = bChannel.next();
      await share(false);
      expect(await read()).toBeGreaterThan(0);
      expect(await nextOrNoMessage({ next: () => event })).toBe(NO_MESSAGE);

      await share(true);
      const lastReadAt = await read();
      expect(await event).toEqual({ t: 'read', userId: 'user-a', lastReadAt });
    } finally {
      bChannel.close();
    }
  });

  it('404s a non-member', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const token = await signToken(validClaims('user-c'));
    const res = await jsonPut(`/conversations/${convoId}/read`, token, {});
    expect(res.status).toBe(404);
  });
});

describe('call cancel mailbox route', () => {
  it('404s when the caller is not a conversation member', async () => {
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const token = await signToken(validClaims('user-c'));

    const res = await jsonPost('/calls/cancel', token, {
      conversationId: convoId,
      calleeId: 'user-b',
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('delivers the cancel envelope with room and caller identity', async () => {
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      'user-a',
      'user-b',
      1000,
    );
    const callerToken = await signToken(validClaims('user-a'));
    const calleeToken = await signToken(validClaims('user-b'));
    const mailbox = await connectMailbox(calleeToken);

    try {
      expect(
        (
          await jsonPost('/calls/invite', callerToken, {
            callInviteId,
            conversationId: convoId,
            calleeId: 'user-b',
          })
        ).status,
      ).toBe(200);
      await mailbox.next();
      const res = await jsonPost('/calls/cancel', callerToken, {
        callInviteId,
        conversationId: convoId,
        calleeId: 'user-b',
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(await mailbox.next()).toEqual({
        t: 'cancel',
        callInviteId,
        roomId: convoId,
        by: 'user-a',
      });
    } finally {
      mailbox.close();
    }
  });
});

describe('call invite retention', () => {
  it('rejects an oversized client-supplied invite identifier', async () => {
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));

    const response = await jsonPost('/calls/invite', callerToken, {
      callInviteId: 'x'.repeat(129),
      conversationId: convoId,
      calleeId,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'callInviteId too long' });
  });

  it('replays a fresh pending invite when the callee connects late', async () => {
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    const res = await jsonPost('/calls/invite', callerToken, {
      callInviteId,
      conversationId: convoId,
      calleeId,
      callerName: 'Caller',
      audioOnly: true,
      expiresAt: Date.now() + 30_000,
    });
    expect(res.status).toBe(200);

    const mailbox = await connectMailbox(calleeToken);
    try {
      expect(await mailbox.next()).toEqual({
        t: 'invite',
        invite: {
          callInviteId,
          roomId: convoId,
          callerId,
          calleeId,
          callerName: 'Caller',
          audioOnly: true,
          startedAt: expect.any(Number),
          expiresAt: expect.any(Number),
        },
      });
    } finally {
      mailbox.close();
    }
  });

  it('delivers the live call room an invite asks the callee to join', async () => {
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    const res = await jsonPost('/calls/invite', callerToken, {
      callInviteId: `invite-${crypto.randomUUID()}`,
      conversationId: convoId,
      calleeId,
      joinRoomId: 'live-room',
    });
    expect(res.status).toBe(200);

    const mailbox = await connectMailbox(calleeToken);
    try {
      expect(await mailbox.next()).toMatchObject({
        t: 'invite',
        invite: { roomId: convoId, joinRoomId: 'live-room' },
      });
    } finally {
      mailbox.close();
    }
  });

  it('does not replay a pending invite after caller cancel', async () => {
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    expect(
      (
        await jsonPost('/calls/invite', callerToken, {
          callInviteId,
          conversationId: convoId,
          calleeId,
          expiresAt: Date.now() + 30_000,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jsonPost('/calls/cancel', callerToken, {
          callInviteId,
          conversationId: convoId,
          calleeId,
        })
      ).status,
    ).toBe(200);

    const mailbox = await connectMailbox(calleeToken);
    try {
      expect(await nextOrNoMessage(mailbox)).toBe(NO_MESSAGE);
    } finally {
      mailbox.close();
    }
  });

  it('drops an invite whose cancel arrived first', async () => {
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));
    const live = await connectMailbox(calleeToken);

    try {
      expect(
        (
          await jsonPost('/calls/cancel', callerToken, {
            callInviteId,
            conversationId: convoId,
            calleeId,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await jsonPost('/calls/invite', callerToken, {
            callInviteId,
            conversationId: convoId,
            calleeId,
            expiresAt: Date.now() + 30_000,
          })
        ).status,
      ).toBe(200);
      expect(await nextOrNoMessage(live)).toBe(NO_MESSAGE);
    } finally {
      live.close();
    }

    const later = await connectMailbox(calleeToken);
    try {
      expect(await nextOrNoMessage(later)).toBe(NO_MESSAGE);
    } finally {
      later.close();
    }
  });

  describe('Android Ringer decline relay', () => {
    function ringerDecline(key: string, userId: string, body: unknown) {
      return SELF.fetch('https://data/calls/response', {
        method: 'POST',
        headers: {
          Authorization: `Internal ${key}`,
          'X-HangVidU-User': userId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    }

    async function pendingInvite() {
      const callInviteId = `invite-${crypto.randomUUID()}`;
      const callerId = `caller-${crypto.randomUUID()}`;
      const calleeId = `callee-${crypto.randomUUID()}`;
      const conversationId = await resolveOrCreateDirect(
        env.DB,
        callerId,
        calleeId,
        1000,
      );
      const callerToken = await signToken(validClaims(callerId));
      expect(
        (
          await jsonPost('/calls/invite', callerToken, {
            callInviteId,
            conversationId,
            calleeId,
            expiresAt: Date.now() + 30_000,
          })
        ).status,
      ).toBe(200);
      return { callInviteId, callerId, calleeId, conversationId };
    }

    it('declines the pending invite as the callee', async () => {
      const call = await pendingInvite();
      const body = {
        callInviteId: call.callInviteId,
        conversationId: call.conversationId,
        callerId: call.callerId,
        responseType: 'rejected',
      };

      const res = await ringerDecline(
        'test-ringer-decline-key',
        call.calleeId,
        body,
      );
      expect(res.status).toBe(200);
      // The invite is consumed, so a second response finds nothing pending.
      expect(
        (await ringerDecline('test-ringer-decline-key', call.calleeId, body))
          .status,
      ).toBe(409);
    });

    it('cannot accept a call', async () => {
      const call = await pendingInvite();
      const res = await ringerDecline(
        'test-ringer-decline-key',
        call.calleeId,
        {
          callInviteId: call.callInviteId,
          conversationId: call.conversationId,
          callerId: call.callerId,
          responseType: 'accepted',
        },
      );
      expect(res.status).toBe(403);
    });

    it('rejects a wrong key', async () => {
      const call = await pendingInvite();
      const res = await ringerDecline('wrong-key', call.calleeId, {
        callInviteId: call.callInviteId,
        conversationId: call.conversationId,
        callerId: call.callerId,
        responseType: 'rejected',
      });
      expect(res.status).toBe(401);
    });
  });

  it('does not replay a pending invite after callee response', async () => {
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    expect(
      (
        await jsonPost('/calls/invite', callerToken, {
          callInviteId,
          conversationId: convoId,
          calleeId,
          expiresAt: Date.now() + 30_000,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jsonPost('/calls/response', calleeToken, {
          callInviteId,
          conversationId: convoId,
          callerId,
          responseType: 'accepted',
        })
      ).status,
    ).toBe(200);

    const mailbox = await connectMailbox(calleeToken);
    try {
      expect(await nextOrNoMessage(mailbox)).toBe(NO_MESSAGE);
    } finally {
      mailbox.close();
    }
  });

  it('rejects a response for an older call invite without consuming the current invite', async () => {
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const currentCallInviteId = `invite-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    expect(
      (
        await jsonPost('/calls/invite', callerToken, {
          callInviteId: currentCallInviteId,
          conversationId: convoId,
          calleeId,
          expiresAt: Date.now() + 30_000,
        })
      ).status,
    ).toBe(200);

    const stale = await jsonPost('/calls/response', calleeToken, {
      callInviteId: 'older-call-invite',
      conversationId: convoId,
      callerId,
      responseType: 'accepted',
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'stale_call_invite' });

    expect(
      (
        await jsonPost('/calls/response', calleeToken, {
          callInviteId: currentCallInviteId,
          conversationId: convoId,
          callerId,
          responseType: 'accepted',
        })
      ).status,
    ).toBe(200);
  });

  it('rejects a forged response that targets the responder instead of the caller', async () => {
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const calleeToken = await signToken(validClaims(calleeId));

    const res = await jsonPost('/calls/response', calleeToken, {
      conversationId: convoId,
      callerId: calleeId,
      responseType: 'accepted',
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it("fans 'handled' to the responder's other sockets on response", async () => {
    // A second tab/device of the callee is still ringing; answering on one
    // device must dismiss the incoming dialog everywhere, not just clear storage.
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    const otherTab = await connectMailbox(calleeToken);
    try {
      expect(
        (
          await jsonPost('/calls/invite', callerToken, {
            callInviteId,
            conversationId: convoId,
            calleeId,
            expiresAt: Date.now() + 30_000,
          })
        ).status,
      ).toBe(200);
      // The live invite reaches the other tab.
      expect(((await otherTab.next()) as { t: string }).t).toBe('invite');

      expect(
        (
          await jsonPost('/calls/response', calleeToken, {
            callInviteId,
            conversationId: convoId,
            callerId,
            responseType: 'accepted',
          })
        ).status,
      ).toBe(200);

      expect(await otherTab.next()).toEqual({
        t: 'handled',
        callInviteId,
        roomId: convoId,
        by: calleeId,
      });
    } finally {
      otherTab.close();
    }
  });

  it('replays pending invites from multiple callers', async () => {
    const calleeId = `callee-${crypto.randomUUID()}`;
    const callerAId = `caller-${crypto.randomUUID()}`;
    const callerBId = `caller-${crypto.randomUUID()}`;
    const convoA = await resolveOrCreateDirect(
      env.DB,
      callerAId,
      calleeId,
      1000,
    );
    const convoB = await resolveOrCreateDirect(
      env.DB,
      callerBId,
      calleeId,
      1000,
    );
    const calleeToken = await signToken(validClaims(calleeId));
    const callerAToken = await signToken(validClaims(callerAId));
    const callerBToken = await signToken(validClaims(callerBId));

    for (const [token, convoId] of [
      [callerAToken, convoA],
      [callerBToken, convoB],
    ] as const) {
      expect(
        (
          await jsonPost('/calls/invite', token, {
            callInviteId: `invite-${convoId}`,
            conversationId: convoId,
            calleeId,
            expiresAt: Date.now() + 30_000,
          })
        ).status,
      ).toBe(200);
    }

    const mailbox = await connectMailbox(calleeToken);
    try {
      const a = (await mailbox.next()) as {
        t: string;
        invite: { roomId: string };
      };
      const b = (await mailbox.next()) as {
        t: string;
        invite: { roomId: string };
      };
      expect([a.t, b.t]).toEqual(['invite', 'invite']);
      expect(new Set([a.invite.roomId, b.invite.roomId])).toEqual(
        new Set([convoA, convoB]),
      );
    } finally {
      mailbox.close();
    }
  });
});

describe('call response retention', () => {
  it('replays an accepted response until the caller acknowledges it', async () => {
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    expect(
      (
        await jsonPost('/calls/invite', callerToken, {
          callInviteId,
          conversationId: convoId,
          calleeId,
          expiresAt: Date.now() + 30_000,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jsonPost('/calls/response', calleeToken, {
          callInviteId,
          conversationId: convoId,
          callerId,
          responseType: 'accepted',
          expiresAt: Date.now() + 30_000,
        })
      ).status,
    ).toBe(200);

    const mailbox = await connectMailbox(callerToken);
    try {
      expect(await mailbox.next()).toEqual({
        t: 'response',
        response: {
          callInviteId,
          roomId: convoId,
          responseType: 'accepted',
          by: calleeId,
          respondedAt: expect.any(Number),
          expiresAt: expect.any(Number),
        },
      });
    } finally {
      mailbox.close();
    }

    expect(
      (
        await jsonPost('/calls/response/ack', callerToken, {
          callInviteId,
          conversationId: convoId,
        })
      ).status,
    ).toBe(200);

    const reconnected = await connectMailbox(callerToken);
    try {
      expect(await nextOrNoMessage(reconnected)).toBe(NO_MESSAGE);
    } finally {
      reconnected.close();
    }
  });

  it('treats a retried accepted response as idempotent', async () => {
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const callInviteId = `invite-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));

    expect(
      (
        await jsonPost('/calls/invite', callerToken, {
          callInviteId,
          conversationId: convoId,
          calleeId,
          expiresAt: Date.now() + 30_000,
        })
      ).status,
    ).toBe(200);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(
        (
          await jsonPost('/calls/response', calleeToken, {
            callInviteId,
            conversationId: convoId,
            callerId,
            responseType: 'accepted',
            expiresAt: Date.now() + 30_000,
          })
        ).status,
      ).toBe(200);
    }
  });

  it('supports an omitted invite identifier during the compatibility window', async () => {
    const callerId = `caller-${crypto.randomUUID()}`;
    const calleeId = `callee-${crypto.randomUUID()}`;
    const convoId = await resolveOrCreateDirect(
      env.DB,
      callerId,
      calleeId,
      1000,
    );
    const callerToken = await signToken(validClaims(callerId));
    const calleeToken = await signToken(validClaims(calleeId));
    const mailbox = await connectMailbox(calleeToken);

    try {
      const inviteResponse = await jsonPost('/calls/invite', callerToken, {
        conversationId: convoId,
        calleeId,
        expiresAt: Date.now() + 30_000,
      });
      expect(inviteResponse.status).toBe(200);
      const inviteBody = (await inviteResponse.json()) as {
        callInviteId: string;
      };
      expect(inviteBody.callInviteId).toBeTypeOf('string');
      expect(inviteBody.callInviteId.length).toBeGreaterThan(0);
      expect(await mailbox.next()).toEqual({
        t: 'invite',
        invite: expect.objectContaining({
          callInviteId: inviteBody.callInviteId,
          roomId: convoId,
        }),
      });

      const response = await jsonPost('/calls/response', calleeToken, {
        conversationId: convoId,
        callerId,
        responseType: 'accepted',
        expiresAt: Date.now() + 30_000,
      });
      expect(response.status).toBe(200);
    } finally {
      mailbox.close();
    }
  });
});
