import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { describe, expect, it } from 'vite-plus/test';
import {
  REPLACED_CLOSE_CODE,
  ROOM_MEMBER_LIMIT,
  type ServerMessage,
} from '../../../shared/signaling/protocol';
import { DROP_GRACE_MS } from '../src/realtime/signaling-room';

/** Open a hibernatable WS straight to the DO (bypasses the Worker auth layer). */
async function connect(
  roomId: string,
  ownerUid = 'peer-a',
  includeAcknowledgments = false,
) {
  const stub = env.SIGNALING_ROOM.getByName(roomId);
  const res = await stub.fetch(
    new Request(`https://do/rooms/${roomId}/signal`, {
      headers: { Upgrade: 'websocket', 'X-Hangvidu-Signaling-Uid': ownerUid },
    }),
  );
  const ws = res.webSocket as WebSocket;
  ws.accept();

  const queue: ServerMessage[] = [];
  const waiters: ((m: ServerMessage) => void)[] = [];
  ws.addEventListener('message', (e: MessageEvent) => {
    const msg = JSON.parse(e.data as string) as ServerMessage;
    if (msg.t === 'joined' && !includeAcknowledgments) return;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });

  const closed = new Promise<number>((resolve) =>
    ws.addEventListener('close', (e: CloseEvent) => resolve(e.code)),
  );

  return {
    send: (m: unknown) => ws.send(JSON.stringify(m)),
    close: () => ws.close(),
    closed,
    next: () =>
      new Promise<ServerMessage>((resolve) => {
        const m = queue.shift();
        if (m) resolve(m);
        else waiters.push(resolve);
      }),
  };
}

/** peerIds from a `peers` message, sorted (presence members → ids). */
function memberIds(msg: ServerMessage): string[] {
  return msg.t === 'peers' ? msg.peers.map((m) => m.peerId).sort() : [];
}

async function nextMembers(
  peer: Awaited<ReturnType<typeof connect>>,
  expected: string[],
): Promise<string[]> {
  for (let i = 0; i < 3; i++) {
    const ids = memberIds(await peer.next());
    if (ids.join() === expected.join()) return ids;
  }
  return [];
}

/** The drop is written in `webSocketClose`, which can finish after the client
 * observes its close event. */
async function waitForPendingDrops(
  roomId: string,
): Promise<Array<Record<string, unknown>>> {
  const stub = env.SIGNALING_ROOM.getByName(roomId);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 10));
    const drops = await runInDurableObject(
      stub,
      async (_instance, state) =>
        (await state.storage.get<Array<Record<string, unknown>>>(
          'pending-drops',
        )) ?? [],
    );
    if (drops.length) return drops;
  }
  throw new Error(`no pending drop stored in ${roomId}`);
}

/** Backdate pending-drop expiries past now and run the DO alarm. */
async function expirePendingDrops(roomId: string): Promise<void> {
  const stub = env.SIGNALING_ROOM.getByName(roomId);
  const drops = await waitForPendingDrops(roomId);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put(
      'pending-drops',
      drops.map((drop) => ({ ...drop, expiresAt: Date.now() - 1 })),
    );
    await state.storage.setAlarm(Date.now() + 1_000);
  });
  await runDurableObjectAlarm(stub);
}

describe('SignalingRoom', () => {
  it('rejects another owner claiming an occupied peer ID', async () => {
    const victim = await connect('takeover', 'victim');
    await victim.next();
    victim.send({ t: 'join', peerId: 'victim' });
    await victim.next();
    const attacker = await connect('takeover', 'attacker');
    await attacker.next();
    attacker.send({ t: 'join', peerId: 'victim' });
    expect(await attacker.next()).toEqual({
      t: 'error',
      message: 'unauthorized peerId',
    });
    attacker.send({ t: 'relay', to: 'victim', channel: 'ice', data: {} });
    expect(await attacker.next()).toEqual({
      t: 'error',
      message: 'join before relaying',
    });
    victim.send({ t: 'presence', data: { alive: true } });
    expect(await victim.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'victim', data: { alive: true } }],
    });
  });

  it('rejects a vacant victim ID before allowing its owner to join', async () => {
    const attacker = await connect('squatting', 'attacker');
    await attacker.next();
    attacker.send({ t: 'join', peerId: 'victim' });
    expect(await attacker.next()).toEqual({
      t: 'error',
      message: 'unauthorized peerId',
    });
    const victim = await connect('squatting', 'victim');
    expect(await victim.next()).toEqual({ t: 'peers', peers: [] });
    victim.send({ t: 'join', peerId: 'victim' });
    expect(memberIds(await victim.next())).toEqual(['victim']);
  });

  it('replaces an account endpoint and keeps its place in join order', async () => {
    const first = 'owner:11111111-1111-4111-8111-111111111111';
    const second = 'owner:22222222-2222-4222-8222-222222222222';
    const a = await connect('endpoints', 'owner');
    await a.next();
    a.send({ t: 'join', peerId: first });
    await a.next();
    const other = await connect('endpoints', 'other');
    await other.next();
    other.send({ t: 'join', peerId: 'other' });
    await other.next();
    const b = await connect('endpoints', 'owner');
    await b.next();
    b.send({ t: 'join', peerId: second });
    expect(await b.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: second }, { peerId: 'other' }],
    });
    expect(await a.closed).toBe(REPLACED_CLOSE_CODE);
    b.send({ t: 'join', peerId: 'victim' });
    expect(await b.next()).toEqual({
      t: 'error',
      message: 'unauthorized peerId',
    });
  });

  it('refuses a resume once another endpoint of the account has joined', async () => {
    const first = 'owner:11111111-1111-4111-8111-111111111111';
    const second = 'owner:22222222-2222-4222-8222-222222222222';
    const b = await connect('resume', 'owner');
    await b.next();
    b.send({ t: 'join', peerId: second });
    await b.next();
    const a = await connect('resume', 'owner');
    await a.next();
    a.send({ t: 'join', peerId: first, requestId: 'r1', resume: true });
    expect(await a.next()).toEqual({
      t: 'error',
      message: 'endpoint replaced',
      requestId: 'r1',
    });
    a.send({ t: 'join', peerId: second, requestId: 'r2', resume: true });
    expect(memberIds(await a.next())).toEqual([second]);
    expect(await b.closed).toBe(REPLACED_CLOSE_CODE);
  });

  it('rejects a join beyond the member limit but admits a returning account', async () => {
    const owners = Array.from(
      { length: ROOM_MEMBER_LIMIT },
      (_, i) => `member-${i}`,
    );
    await joinAll('full', owners);
    const late = await connect('full', 'late');
    await late.next();
    late.send({ t: 'join', peerId: 'late', requestId: 'r1' });
    expect(await late.next()).toEqual({
      t: 'error',
      message: 'room full',
      requestId: 'r1',
    });
    const returning = await connect('full', owners[0]);
    await returning.next();
    returning.send({ t: 'join', peerId: owners[0] });
    expect(memberIds(await returning.next())).toEqual(owners);
  });

  it('admits a new account after a member explicitly leaves a full room', async () => {
    const roomId = 'leave-at-capacity';
    const remaining = Array.from(
      { length: ROOM_MEMBER_LIMIT - 1 },
      (_, i) => `member-${i}`,
    );
    await joinAll(roomId, remaining);
    const leaving = await connect(roomId, 'leaving');
    await leaving.next();
    leaving.send({ t: 'join', peerId: 'leaving' });
    const full = ['leaving', ...remaining];
    expect(memberIds(await leaving.next())).toEqual(full);

    const newcomer = await connect(roomId, 'newcomer');
    expect(memberIds(await newcomer.next())).toEqual(full);
    leaving.send({ t: 'leave' });
    expect(memberIds(await newcomer.next())).toEqual(remaining);

    newcomer.send({ t: 'join', peerId: 'newcomer' });
    expect(memberIds(await newcomer.next())).toEqual([
      ...remaining,
      'newcomer',
    ]);
  });

  it('requires a trusted owner on upgrade', async () => {
    const response = await env.SIGNALING_ROOM.getByName('missing-owner').fetch(
      new Request('https://do/rooms/missing-owner/signal', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(response.status).toBe(401);
  });

  it('retires silent ownerless sockets on wake before routing or admission', async () => {
    const legacy = await connect('upgrade', 'victim');
    await legacy.next();
    legacy.send({ t: 'join', peerId: 'victim' });
    await legacy.next();
    const sender = await connect('upgrade', 'sender');
    await sender.next();
    sender.send({ t: 'join', peerId: 'sender' });
    await sender.next();
    await legacy.next();
    await runInDurableObject(
      env.SIGNALING_ROOM.getByName('upgrade'),
      (_instance, state) => {
        const old = state
          .getWebSockets()
          .find((ws) => ws.deserializeAttachment()?.peerId === 'victim')!;
        // Model an attachment written by the pre-fix release.
        old.serializeAttachment({ peerId: 'victim', joinedAt: 1 });
      },
    );
    await evictDurableObject(env.SIGNALING_ROOM.getByName('upgrade'));
    const victim = await connect('upgrade', 'victim');
    expect(await victim.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'sender' }],
    });
    expect(await sender.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'sender' }],
    });
    victim.send({ t: 'join', peerId: 'victim' });
    expect(memberIds(await victim.next())).toEqual(['sender', 'victim']);
    await sender.next();
    sender.send({ t: 'relay', to: 'victim', channel: 'sdp', data: 'private' });
    expect(await victim.next()).toEqual({
      t: 'relay',
      from: 'sender',
      channel: 'sdp',
      data: 'private',
    });
  });

  it('keeps only the newest endpoint per account on wake', async () => {
    const older = await connect('upgrade-dupes', 'owner');
    await older.next();
    older.send({ t: 'join', peerId: 'owner' });
    await older.next();
    const newer = await connect('upgrade-dupes', 'owner');
    await newer.next();
    await runInDurableObject(
      env.SIGNALING_ROOM.getByName('upgrade-dupes'),
      (_instance, state) => {
        const sockets = state.getWebSockets();
        const joined = sockets.find(
          (ws) => ws.deserializeAttachment()?.peerId,
        )!;
        const idle = sockets.find((ws) => ws !== joined)!;
        // Model a second endpoint joined under the earlier multi-endpoint rule.
        idle.serializeAttachment({
          ownerUid: 'owner',
          peerId: `owner:${crypto.randomUUID()}`,
          joinedAt: joined.deserializeAttachment().joinedAt + 1,
        });
      },
    );
    await evictDurableObject(env.SIGNALING_ROOM.getByName('upgrade-dupes'));
    const observer = await connect('upgrade-dupes', 'observer');
    const snapshot = await observer.next();
    expect(snapshot.t === 'peers' && snapshot.peers).toHaveLength(1);
    expect(await older.closed).toBe(REPLACED_CLOSE_CODE);
  });

  it('acknowledges this socket and request only after broadcasting current presence', async () => {
    const peer = await connect('admission', 'owner', true);
    await peer.next();
    peer.send({ t: 'join', peerId: 'owner', requestId: 'attempt-1' });
    expect(await peer.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'owner' }],
    });
    expect(await peer.next()).toEqual({
      t: 'joined',
      peerId: 'owner',
      requestId: 'attempt-1',
    });
    peer.send({ t: 'join', peerId: 'victim', requestId: 'attempt-2' });
    expect(await peer.next()).toEqual({
      t: 'error',
      message: 'unauthorized peerId',
      requestId: 'attempt-2',
    });
  });

  it('tracks presence and relays signaling between peers', async () => {
    const a = await connect('room-1');
    expect(await a.next()).toEqual({ t: 'peers', peers: [] });
    const b = await connect('room-1', 'peer-b');
    expect(await b.next()).toEqual({ t: 'peers', peers: [] });

    a.send({ t: 'join', peerId: 'peer-a' });
    // Joins broadcast to every socket, watchers included.
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });
    expect(await b.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });

    // A late watcher's connect-time snapshot reflects current occupancy.
    const c = await connect('room-1');
    expect(await c.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });

    b.send({ t: 'join', peerId: 'peer-b' });
    for (const peer of [a, b, c]) {
      expect(memberIds(await peer.next())).toEqual(['peer-a', 'peer-b']);
    }

    a.send({
      t: 'relay',
      to: 'peer-b',
      channel: 'sdp',
      data: { sdp: 'offer' },
    });
    expect(await b.next()).toEqual({
      t: 'relay',
      from: 'peer-a',
      channel: 'sdp',
      data: { sdp: 'offer' },
    });
  });

  it('carries presence data on join and re-broadcasts data-only updates', async () => {
    const a = await connect('room-2');
    expect(await a.next()).toEqual({ t: 'peers', peers: [] });

    // Join with presence data — echoed back in the snapshot.
    a.send({ t: 'join', peerId: 'peer-a', data: { muted: false } });
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a', data: { muted: false } }],
    });

    const b = await connect('room-2', 'peer-b');
    expect(await b.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a', data: { muted: false } }],
    });

    // Same members, only data changes (mute toggle) → both sockets re-notified.
    a.send({ t: 'presence', data: { muted: true } });
    for (const peer of [a, b]) {
      expect(await peer.next()).toEqual({
        t: 'peers',
        peers: [{ peerId: 'peer-a', data: { muted: true } }],
      });
    }
  });

  it('tags an explicit leave as departed on the snapshot where the peer drops out', async () => {
    const a = await connect('room-departed');
    expect(await a.next()).toEqual({ t: 'peers', peers: [] });
    a.send({ t: 'join', peerId: 'peer-a' });
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });

    const b = await connect('room-departed', 'peer-b');
    expect(await b.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(a, ['peer-a', 'peer-b']);
    await nextMembers(b, ['peer-a', 'peer-b']);

    // Explicit leave → peer gone from `peers` AND listed in `departed`, atomically.
    b.send({ t: 'leave' });
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
      departed: ['peer-b'],
    });
  });

  it('replays a recent explicit leave to a socket that reconnects after missing it', async () => {
    const a = await connect('room-missed-leave');
    await a.next();
    a.send({ t: 'join', peerId: 'peer-a' });
    await nextMembers(a, ['peer-a']);
    const b = await connect('room-missed-leave', 'peer-b');
    await b.next();
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(b, ['peer-a', 'peer-b']);

    // peer-a's socket died unnoticed; it reconnects only after peer-b left
    // and its own drop-grace slot expired.
    b.send({ t: 'leave' });
    expect(await b.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
      departed: ['peer-b'],
    });
    a.close();
    await a.closed;
    await expirePendingDrops('room-missed-leave');
    expect(await b.next()).toEqual({ t: 'peers', peers: [] });
    await evictDurableObject(env.SIGNALING_ROOM.getByName('room-missed-leave'));
    const reconnected = await connect('room-missed-leave');
    expect(await reconnected.next()).toEqual({
      t: 'peers',
      peers: [],
      departed: ['peer-b'],
    });

    // Rejoining clears the replay.
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(b, ['peer-b']);
    await evictDurableObject(env.SIGNALING_ROOM.getByName('room-missed-leave'));
    const later = await connect('room-missed-leave');
    expect(await later.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }],
    });
  });

  it.each(['connect', 'leave', 'alarm'])(
    'prunes expired durable departures on %s',
    async (trigger) => {
      const roomId = `departure-expiry-${trigger}`;
      const stub = env.SIGNALING_ROOM.getByName(roomId);
      const b = await connect(roomId, 'peer-b');
      await b.next();
      b.send({ t: 'join', peerId: 'peer-b' });
      await b.next();
      // Model an expired departure while the current peer remains joined.
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.put('recent-departures', [
          ['old-peer', Date.now() - 30_000],
        ]);
        await state.storage.setAlarm(Date.now() + 30_000);
      });
      if (trigger === 'leave') {
        b.send({ t: 'leave' });
        expect(await b.next()).toEqual({
          t: 'peers',
          peers: [],
          departed: ['peer-b'],
        });
      } else if (trigger === 'alarm') {
        await runDurableObjectAlarm(stub);
      } else {
        const watcher = await connect(roomId);
        expect(await watcher.next()).toEqual({
          t: 'peers',
          peers: [{ peerId: 'peer-b' }],
        });
      }
      await runInDurableObject(stub, async (_instance, state) => {
        const stored =
          await state.storage.get<[string, number][]>('recent-departures');
        expect(stored?.map(([id]) => id) ?? []).toEqual(
          trigger === 'leave' ? ['peer-b'] : [],
        );
        expect(await state.storage.getAlarm()).toEqual(
          trigger === 'leave' ? expect.any(Number) : null,
        );
      });
    },
  );

  it('bounds durable replay history during join/leave churn without new sockets', async () => {
    const roomId = 'departure-churn';
    const peer = await connect(roomId, 'owner');
    await peer.next();
    const ids: string[] = [];
    for (let i = 0; i < 257; i++) {
      const peerId = `owner:${crypto.randomUUID()}`;
      ids.push(peerId);
      peer.send({ t: 'join', peerId });
      await peer.next();
      peer.send({ t: 'leave' });
      await peer.next();
    }
    await evictDurableObject(env.SIGNALING_ROOM.getByName(roomId));
    const watcher = await connect(roomId);
    expect(await watcher.next()).toEqual({
      t: 'peers',
      peers: [],
      departed: ids.slice(1),
    });
  });

  it('does not tag a silent socket drop as departed', async () => {
    const a = await connect('room-dropped');
    expect(await a.next()).toEqual({ t: 'peers', peers: [] });
    a.send({ t: 'join', peerId: 'peer-a' });
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });

    const b = await connect('room-dropped', 'peer-b');
    expect(await b.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(a, ['peer-a', 'peer-b']);

    // Socket close (no `leave`) holds presence across the drop-grace window,
    // then removes the member with NO `departed` entry once grace expires.
    b.close();
    await b.closed;
    await expirePendingDrops('room-dropped');
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });
  });

  it('holds presence across DO eviction during drop grace and resumes without eviction', async () => {
    const roomId = 'drop-grace-resume';
    const stub = env.SIGNALING_ROOM.getByName(roomId);
    const a = await connect(roomId, 'peer-a');
    await a.next();
    a.send({ t: 'join', peerId: 'peer-a' });
    await a.next();

    const b = await connect(roomId, 'peer-b');
    await b.next();
    b.send({ t: 'join', peerId: 'peer-b', data: { micOn: true } });
    await nextMembers(a, ['peer-a', 'peer-b']);
    await nextMembers(b, ['peer-a', 'peer-b']);

    // Silent close enters drop grace without notifying peer-a.
    b.close();
    await b.closed;
    await waitForPendingDrops(roomId);
    await evictDurableObject(stub);

    const watcher = await connect(roomId, 'watcher');
    expect(await watcher.next()).toEqual({
      t: 'peers',
      peers: [
        { peerId: 'peer-a' },
        { peerId: 'peer-b', data: { micOn: true } },
      ],
    });

    // Reconnecting before grace expires preserves join order and does NOT set evicted.
    const bReconnected = await connect(roomId, 'peer-b', true);
    await bReconnected.next();
    bReconnected.send({
      t: 'join',
      peerId: 'peer-b',
      data: { micOn: false },
      requestId: 'resume-1',
      resume: true,
    });
    expect(await bReconnected.next()).toEqual({
      t: 'peers',
      peers: [
        { peerId: 'peer-a' },
        { peerId: 'peer-b', data: { micOn: false } },
      ],
    });
    expect(await bReconnected.next()).toEqual({
      t: 'joined',
      peerId: 'peer-b',
      requestId: 'resume-1',
    });

    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('pending-drops')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('flags a resume as evicted once the drop-grace window expires', async () => {
    const roomId = 'drop-grace-evicted';
    const a = await connect(roomId, 'peer-a');
    await a.next();
    a.send({ t: 'join', peerId: 'peer-a' });
    await a.next();

    const b = await connect(roomId, 'peer-b');
    await b.next();
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(a, ['peer-a', 'peer-b']);
    await nextMembers(b, ['peer-a', 'peer-b']);

    b.close();
    await b.closed;
    await expirePendingDrops(roomId);
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });

    // Reconnecting after eviction re-admits peer-b with evicted: true so it
    // resets stale local RTCPeerConnections before re-entering the room.
    const bReconnected = await connect(roomId, 'peer-b', true);
    expect(await bReconnected.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });
    bReconnected.send({
      t: 'join',
      peerId: 'peer-b',
      requestId: 'resume-after-evict',
      resume: true,
    });
    expect(await bReconnected.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    });
    expect(await bReconnected.next()).toEqual({
      t: 'joined',
      peerId: 'peer-b',
      requestId: 'resume-after-evict',
      evicted: true,
    });
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    });
  });

  it('repeats an unconfirmed eviction until the client sends after the ack', async () => {
    const roomId = 'drop-grace-unconfirmed-eviction';
    const a = await connect(roomId, 'peer-a');
    await a.next();
    a.send({ t: 'join', peerId: 'peer-a' });
    await a.next();

    const b = await connect(roomId, 'peer-b');
    await b.next();
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(a, ['peer-a', 'peer-b']);
    b.close();
    await b.closed;
    await expirePendingDrops(roomId);

    const resume = async () => {
      const socket = await connect(roomId, 'peer-b', true);
      await socket.next();
      socket.send({
        t: 'join',
        peerId: 'peer-b',
        requestId: 'resume',
        resume: true,
      });
      await socket.next();
      return { socket, ack: await socket.next() };
    };

    // The evicted ack is lost when the socket drops before the client sends.
    const first = await resume();
    expect(first.ack).toMatchObject({ t: 'joined', evicted: true });
    first.socket.close();
    await first.socket.closed;
    await waitForPendingDrops(roomId);

    const second = await resume();
    expect(second.ack).toMatchObject({ t: 'joined', evicted: true });
    // Any message after the ack confirms the client applied the reset.
    second.socket.send({ t: 'relay', to: 'peer-a', channel: 'ice', data: {} });
    second.socket.close();
    await second.socket.closed;
    await waitForPendingDrops(roomId);

    const third = await resume();
    expect(third.ack).toEqual({
      t: 'joined',
      peerId: 'peer-b',
      requestId: 'resume',
    });
  });

  it('broadcasts removal before re-admission when join crosses grace expiry before alarm runs', async () => {
    const roomId = 'drop-grace-cross-deadline';
    const stub = env.SIGNALING_ROOM.getByName(roomId);
    const a = await connect(roomId, 'peer-a');
    await a.next();
    a.send({ t: 'join', peerId: 'peer-a' });
    await a.next();

    const b = await connect(roomId, 'peer-b');
    await b.next();
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(a, ['peer-a', 'peer-b']);
    await nextMembers(b, ['peer-a', 'peer-b']);

    b.close();
    await b.closed;

    // Socket upgrades BEFORE grace expires (so connect-time snapshot still includes peer-b).
    const bReconnected = await connect(roomId, 'peer-b', true);
    expect(await bReconnected.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    });

    // Grace expires BEFORE alarm runs, then peer-b's resume join arrives.
    await runInDurableObject(stub, async (_instance, state) => {
      const drops =
        (await state.storage.get<Array<Record<string, unknown>>>(
          'pending-drops',
        )) ?? [];
      await state.storage.put(
        'pending-drops',
        drops.map((drop) => ({ ...drop, expiresAt: Date.now() - 1 })),
      );
    });

    bReconnected.send({
      t: 'join',
      peerId: 'peer-b',
      requestId: 'resume-crossed',
      resume: true,
    });
    expect(await bReconnected.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    });
    expect(await bReconnected.next()).toEqual({
      t: 'joined',
      peerId: 'peer-b',
      requestId: 'resume-crossed',
      evicted: true,
    });
    // Connected peer sees removal first, then re-admission, staying symmetric with evicted: true.
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    });
  });

  it('counts drop-grace slots toward capacity and enforces endpoint takeover', async () => {
    const roomId = 'drop-grace-capacity';
    const first = 'member-0:11111111-1111-4111-8111-111111111111';
    const second = 'member-0:22222222-2222-4222-8222-222222222222';
    const owner = await connect(roomId, 'member-0');
    await owner.next();
    owner.send({ t: 'join', peerId: first });
    await owner.next();

    const others = Array.from(
      { length: ROOM_MEMBER_LIMIT - 1 },
      (_, i) => `member-${i + 1}`,
    );
    await joinAll(roomId, others);

    // member-0 drops silently; its slot remains reserved during grace.
    owner.close();
    await owner.closed;

    const late = await connect(roomId, 'late');
    await late.next();
    late.send({ t: 'join', peerId: 'late', requestId: 'late-1' });
    expect(await late.next()).toEqual({
      t: 'error',
      message: 'room full',
      requestId: 'late-1',
    });

    // A fresh join from another endpoint of member-0 takes over the grace slot.
    const replacement = await connect(roomId, 'member-0');
    await replacement.next();
    replacement.send({ t: 'join', peerId: second });
    expect(memberIds(await replacement.next())).toEqual([second, ...others]);

    // If the replacement also drops silently, the older endpoint cannot resume.
    replacement.close();
    await replacement.closed;
    const stale = await connect(roomId, 'member-0');
    await stale.next();
    stale.send({
      t: 'join',
      peerId: first,
      requestId: 'stale-1',
      resume: true,
    });
    expect(await stale.next()).toEqual({
      t: 'error',
      message: 'endpoint replaced',
      requestId: 'stale-1',
    });

    // Once grace expires, the slot opens up for the waiting newcomer.
    await expirePendingDrops(roomId);
    expect(await nextMembers(late, others)).toEqual(others);
    late.send({ t: 'join', peerId: 'late', requestId: 'late-2' });
    expect(memberIds(await late.next())).toEqual(['late', ...others]);
  });

  it('keeps the shared alarm scheduled for departure replay after a drop expires', async () => {
    const roomId = 'shared-alarm';
    const stub = env.SIGNALING_ROOM.getByName(roomId);
    const a = await connect(roomId, 'peer-a');
    await a.next();
    a.send({ t: 'join', peerId: 'peer-a' });
    await a.next();
    const b = await connect(roomId, 'peer-b');
    await b.next();
    b.send({ t: 'join', peerId: 'peer-b' });
    await nextMembers(a, ['peer-a', 'peer-b']);
    await nextMembers(b, ['peer-a', 'peer-b']);
    const c = await connect(roomId, 'peer-c');
    await c.next();
    c.send({ t: 'join', peerId: 'peer-c' });
    await nextMembers(a, ['peer-a', 'peer-b', 'peer-c']);
    await nextMembers(b, ['peer-a', 'peer-b', 'peer-c']);
    await nextMembers(c, ['peer-a', 'peer-b', 'peer-c']);

    // peer-c leaves explicitly (30s departure replay), then peer-b drops silently (8s grace).
    c.send({ t: 'leave' });
    await a.next();
    await b.next();
    const beforeDrop = Date.now();
    b.close();
    await b.closed;
    await waitForPendingDrops(roomId);

    await runInDurableObject(stub, async (_instance, state) => {
      const alarm = await state.storage.getAlarm();
      expect(alarm).toBeGreaterThanOrEqual(beforeDrop + DROP_GRACE_MS - 500);
      expect(alarm).toBeLessThanOrEqual(beforeDrop + DROP_GRACE_MS + 5_000);
    });

    await expirePendingDrops(roomId);
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
    });

    // Departure replay for peer-c is still active, so the shared alarm stays set.
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('pending-drops')).toBeUndefined();
      const departures =
        await state.storage.get<[string, number][]>('recent-departures');
      expect(departures?.map(([id]) => id)).toEqual(['peer-c']);
      expect(await state.storage.getAlarm()).toEqual(expect.any(Number));
    });
  });

  it('rejects presence before join', async () => {
    const a = await connect('room-3');
    expect(await a.next()).toEqual({ t: 'peers', peers: [] });
    a.send({ t: 'presence', data: { muted: true } });
    expect(await a.next()).toEqual({
      t: 'error',
      message: 'join before setting presence',
    });
  });

  it('routes relays to the newest socket when a peer rejoins after reload', async () => {
    const oldB = await connect('room-4', 'peer-b');
    expect(await oldB.next()).toEqual({ t: 'peers', peers: [] });
    oldB.send({ t: 'join', peerId: 'peer-b' });
    expect(await oldB.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }],
    });

    const newB = await connect('room-4', 'peer-b');
    expect(await newB.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }],
    });
    newB.send({ t: 'join', peerId: 'peer-b' });
    expect(await newB.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }],
    });

    const a = await connect('room-4');
    expect(await a.next()).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }],
    });
    a.send({ t: 'join', peerId: 'peer-a' });
    expect(memberIds(await a.next())).toEqual(['peer-a', 'peer-b']);
    expect(await nextMembers(newB, ['peer-a', 'peer-b'])).toEqual([
      'peer-a',
      'peer-b',
    ]);

    a.send({
      t: 'relay',
      to: 'peer-b',
      channel: 'sdp',
      data: { sdp: 'offer-for-new-page' },
    });

    expect(await newB.next()).toEqual({
      t: 'relay',
      from: 'peer-a',
      channel: 'sdp',
      data: { sdp: 'offer-for-new-page' },
    });
  });

  async function joinAll(roomId: string, peerIds: string[]) {
    for (const peerId of peerIds) {
      const peer = await connect(roomId, peerId);
      await peer.next();
      peer.send({ t: 'join', peerId });
      await peer.next();
    }
  }

  async function snapshot(roomId: string) {
    return (await connect(roomId, 'watcher')).next();
  }

  it('lists presence in join order, not socket order', async () => {
    const sockets = await Promise.all(
      ['peer-a', 'peer-b', 'peer-c'].map(async (peerId) => {
        const peer = await connect('join-order', peerId);
        await peer.next();
        return { peer, peerId };
      }),
    );
    const joined: string[] = [];
    for (const index of [1, 0, 2]) {
      const { peer, peerId } = sockets[index];
      joined.push(peerId);
      peer.send({ t: 'join', peerId });
      await nextMembers(peer, [...joined].sort());
    }
    expect(await snapshot('join-order')).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }, { peerId: 'peer-a' }, { peerId: 'peer-c' }],
    });
  });

  it('keeps a reconnecting member ahead of later joiners', async () => {
    await joinAll('rejoin-order', ['peer-a', 'peer-b', 'peer-c']);
    const newA = await connect('rejoin-order', 'peer-a');
    await newA.next();
    newA.send({ t: 'join', peerId: 'peer-a' });
    await newA.next();
    expect(await snapshot('rejoin-order')).toEqual({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }, { peerId: 'peer-c' }],
    });
  });
});
