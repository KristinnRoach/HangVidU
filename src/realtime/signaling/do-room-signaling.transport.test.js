import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

// Real `createSignalingSocket` + real DO adapter; only the browser WebSocket
// and the token provider are faked. Covers admission, reconnect replay and
// cancellation without replacing the socket's real send queue.

vi.mock('../../auth/index.js', () => ({
  getLoggedInUserToken: vi.fn(async () => 'test-token'),
}));

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  readyState = FakeWebSocket.CONNECTING;
  sent = [];
  listeners = new Map();

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, handler) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(handler);
    this.listeners.set(type, set);
  }

  dispatch(type, event = {}) {
    this.listeners.get(type)?.forEach((h) => h(event));
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatch('open');
  }

  receive(message) {
    this.dispatch('message', { data: JSON.stringify(message) });
  }

  close(code) {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch('close', { code });
  }
}

const { createDoRoomSignaling } = await import('./do-room-signaling.ts');

const joins = (ws) => ws.sent.filter((m) => m.t === 'join');

describe('createDoRoomSignaling over the real signaling socket', () => {
  let signaling;

  // Flush the async token lookup so the socket is constructed.
  async function connected() {
    await vi.advanceTimersByTimeAsync(0);
    return FakeWebSocket.instances.at(-1);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    FakeWebSocket.instances = [];
    signaling = createDoRoomSignaling({ roomId: 'room-1' });
  });

  afterEach(() => {
    signaling.cleanupSignaling();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends a join made before open exactly once', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const ws = await connected();
    expect(ws.protocols).toEqual(['bearer', 'test-token']);

    const joined = signaling.join('peer-a');
    ws.open();
    expect(ws.sent).toEqual([
      { t: 'join', peerId: 'peer-a', requestId: 'req-1' },
    ]);
    ws.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
  });

  it.each([
    ['timeout', () => vi.advanceTimersByTimeAsync(5_000)],
    ['leave', () => signaling.leave('peer-a')],
  ])('sends no stale join after a %s before open', async (_, cancel) => {
    const ws = await connected();
    const rejected = expect(signaling.join('peer-a')).rejects.toThrow();
    await cancel();
    await rejected;
    ws.open();
    expect(ws.sent).toEqual([]);
  });

  it('retries after cancellation with only the current request ID', async () => {
    vi.spyOn(crypto, 'randomUUID')
      .mockReturnValueOnce('first')
      .mockReturnValueOnce('second');
    const ws = await connected();
    const cancelled = expect(signaling.join('peer-a')).rejects.toThrow();
    signaling.leave('peer-a');
    await cancelled;

    const joined = signaling.join('peer-a');
    ws.open();
    expect(joins(ws)).toEqual([
      { t: 'join', peerId: 'peer-a', requestId: 'second' },
    ]);
    ws.receive({ t: 'joined', peerId: 'peer-a', requestId: 'second' });
    await joined;
  });

  it('re-joins an admitted registration with current presence on reconnect', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a', { muted: false });
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    signaling.updatePresenceData('peer-a', { muted: true });

    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    expect(second).not.toBe(first);
    second.open();
    expect(second.sent).toEqual([
      {
        t: 'join',
        peerId: 'peer-a',
        requestId: 'req-1',
        data: { muted: true },
        resume: true,
      },
    ]);
  });

  it('stays closed after the server replaces this endpoint', async () => {
    const first = await connected();
    first.open();
    first.close(4000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeWebSocket.instances).toEqual([first]);
  });

  it('re-joins before replaying queued SDP, ICE and restart requests', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a');
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    first.close();

    const peer = signaling.createPeerSignaling({ remotePeerId: 'peer-b' });
    peer.sendOffer({ type: 'offer', sdp: 'restart-offer' });
    peer.sendCandidate({ candidate: 'restart-candidate' });
    peer.sendIceRestartRequest({ requestId: 'restart-1' });
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();

    // Queued relays stay held until the server confirms the resume wasn't evicted.
    expect(second.sent).toEqual([
      { t: 'join', peerId: 'peer-a', requestId: 'req-1', resume: true },
    ]);

    second.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });

    expect(second.sent).toEqual([
      { t: 'join', peerId: 'peer-a', requestId: 'req-1', resume: true },
      {
        t: 'relay',
        to: 'peer-b',
        channel: 'sdp',
        data: {
          kind: 'offer',
          payload: { type: 'offer', sdp: 'restart-offer' },
        },
      },
      {
        t: 'relay',
        to: 'peer-b',
        channel: 'ice',
        data: { candidate: 'restart-candidate' },
      },
      {
        t: 'relay',
        to: 'peer-b',
        channel: 'ice-restart',
        data: { requestId: 'restart-1' },
      },
    ]);
  });

  it('replays only the latest queued offer per peer', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a');
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    first.close();

    const peerB = signaling.createPeerSignaling({ remotePeerId: 'peer-b' });
    const peerC = signaling.createPeerSignaling({ remotePeerId: 'peer-c' });
    peerC.sendOffer({ type: 'offer', sdp: 'offer-c' });
    peerB.sendOffer({ type: 'offer', sdp: 'stale-offer' });
    peerB.sendAnswer({ type: 'answer', sdp: 'answer' });
    peerB.sendCandidate({ candidate: 'candidate' });
    peerB.sendOffer({ type: 'offer', sdp: 'latest-offer' });
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();
    second.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });

    expect(
      second.sent
        .filter((message) => message.t === 'relay')
        .map(({ to, data }) => [to, data.payload?.sdp ?? data.candidate]),
    ).toEqual([
      ['peer-c', 'offer-c'],
      ['peer-b', 'answer'],
      ['peer-b', 'candidate'],
      ['peer-b', 'latest-offer'],
    ]);
  });

  it('discards stale queued relays on evicted resume while keeping presence updates', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a', { muted: false });
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    first.close();

    const peerB = signaling.createPeerSignaling({ remotePeerId: 'peer-b' });
    peerB.sendOffer({ type: 'offer', sdp: 'stale-ice-restart-offer' });
    peerB.sendCandidate({ candidate: 'stale-candidate' });
    peerB.sendIceRestartRequest({ requestId: 'stale-restart' });

    const snapshots = [];
    const offers = [];
    signaling.onPeers((snapshot) => snapshots.push(snapshot));
    peerB.onOffer((offer) => offers.push(offer));

    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();
    // Mute toggled while awaiting resume ack; must survive eviction cleanup.
    signaling.updatePresenceData('peer-a', { muted: true });
    // Inbound peers + early offer buffered until joined resolves eviction state.
    second.receive({
      t: 'peers',
      peers: [{ peerId: 'peer-b' }],
      departed: ['peer-c'],
    });
    second.receive({
      t: 'peers',
      peers: [
        { peerId: 'peer-b' },
        { peerId: 'peer-a', data: { muted: false } },
      ],
    });
    second.receive({
      t: 'relay',
      from: 'peer-b',
      channel: 'sdp',
      data: { kind: 'offer', payload: { type: 'offer', sdp: 'fresh-offer' } },
    });
    expect(snapshots).toEqual([]);
    expect(offers).toEqual([]);

    second.receive({
      t: 'joined',
      peerId: 'peer-a',
      requestId: 'req-1',
      evicted: true,
    });

    // No stale relays sent; only join + the queued presence update.
    expect(second.sent).toEqual([
      {
        t: 'join',
        peerId: 'peer-a',
        requestId: 'req-1',
        data: { muted: false },
        resume: true,
      },
      { t: 'presence', data: { muted: true } },
    ]);
    // Local pairs reset first (without explicit `departed`, which would fire an
    // alone('left') hangup while peer-b is present), then current snapshot + offer.
    expect(snapshots).toEqual([
      {
        members: [{ memberId: 'peer-a', data: { muted: false } }],
      },
      {
        members: [
          { memberId: 'peer-b', data: undefined },
          { memberId: 'peer-a', data: { muted: false } },
        ],
      },
    ]);
    expect(offers).toEqual([{ type: 'offer', sdp: 'fresh-offer' }]);
  });

  it('releases the resume hold when no ack arrives on an open socket', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a');
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();

    const snapshots = [];
    signaling.onPeers((snapshot) => snapshots.push(snapshot));
    const peerB = signaling.createPeerSignaling({ remotePeerId: 'peer-b' });
    peerB.sendCandidate({ candidate: 'held' });
    second.receive({ t: 'peers', peers: [{ peerId: 'peer-a' }] });
    await expect(signaling.join('peer-a')).rejects.toThrow(
      'join already pending',
    );

    await vi.advanceTimersByTimeAsync(4_999);
    expect(second.sent).toHaveLength(1);
    expect(snapshots).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(second.sent.slice(1)).toEqual([
      { t: 'relay', to: 'peer-b', channel: 'ice', data: { candidate: 'held' } },
    ]);
    expect(snapshots).toEqual([
      { members: [{ memberId: 'peer-a', data: undefined }] },
    ]);
  });

  it('applies an evicted ack that arrives after the resume wait expired', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a');
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();
    await vi.advanceTimersByTimeAsync(5_000);

    const snapshots = [];
    signaling.onPeers((snapshot) => snapshots.push(snapshot));
    second.receive({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }, { peerId: 'peer-b' }],
    });
    second.receive({
      t: 'joined',
      peerId: 'peer-a',
      requestId: 'req-1',
      evicted: true,
    });
    const current = {
      members: [
        { memberId: 'peer-a', data: undefined },
        { memberId: 'peer-b', data: undefined },
      ],
    };
    expect(snapshots).toEqual([
      current,
      { members: [{ memberId: 'peer-a', data: undefined }] },
      current,
    ]);
  });

  it('does not replay a closed socket buffer when the resume wait expires', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a');
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'req-1' });
    await joined;
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();

    const snapshots = [];
    signaling.onPeers((snapshot) => snapshots.push(snapshot));
    second.receive({
      t: 'peers',
      peers: [{ peerId: 'peer-a' }],
      departed: ['peer-b'],
    });
    second.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshots).toEqual([]);
  });

  it('sends leave when a retransmitted initial join times out while resume hold is active', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('req-1');
    const first = await connected();
    first.open();
    const rejected = expect(signaling.join('peer-a')).rejects.toThrow(
      'timed out',
    );
    // Socket drops and reconnects before initial join ack, activating resume hold.
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();
    expect(second.sent).toEqual([
      { t: 'join', peerId: 'peer-a', requestId: 'req-1', resume: true },
    ]);

    // Join times out while still awaiting the resume ack; leave must still go out.
    await vi.advanceTimersByTimeAsync(4_500);
    await rejected;
    expect(second.sent).toEqual([
      { t: 'join', peerId: 'peer-a', requestId: 'req-1', resume: true },
      { t: 'leave' },
    ]);
  });

  it('discards queued relays, presence and leave before a new registration', async () => {
    vi.spyOn(crypto, 'randomUUID')
      .mockReturnValueOnce('first')
      .mockReturnValueOnce('second');
    const first = await connected();
    first.open();
    const joined = signaling.join('peer-a');
    first.receive({ t: 'joined', peerId: 'peer-a', requestId: 'first' });
    await joined;
    first.close();

    signaling
      .createPeerSignaling({ remotePeerId: 'peer-b' })
      .sendOffer({ type: 'offer', sdp: 'cancelled-offer' });
    signaling.updatePresenceData('peer-a', { muted: true });
    signaling.leave('peer-a');
    const rejoined = signaling.join('peer-a', { muted: false });
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeWebSocket.instances.at(-1);
    second.open();

    second.receive({ t: 'joined', peerId: 'peer-a', requestId: 'second' });
    await rejoined;
    expect(second.sent).toEqual([
      {
        t: 'join',
        peerId: 'peer-a',
        requestId: 'second',
        data: { muted: false },
      },
    ]);
  });
});
