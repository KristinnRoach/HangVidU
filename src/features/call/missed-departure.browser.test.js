import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createRoot } from 'solid-js';
import { P2PRoom, Peer } from '@kidlib/p2p';
import { useP2PRoom } from '@kidlib/p2p/solid';
import { createRoomSignaling } from '../../realtime';
import { CallHandshakeController } from './call-handshake-controller';

vi.mock('../../auth/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getLoggedInUserId: () => 'callee-id',
  getLoggedInUserToken: async () => 'test-token',
}));
vi.mock('./call-service.js', () => ({
  initCallService: vi.fn(),
  cleanupCallService: vi.fn(),
  getCallService: () => ({ respondToIncomingCallInvite: async () => {} }),
}));
vi.mock('@sentry/browser', () => ({
  logger: { info: vi.fn() },
  captureMessage: vi.fn(),
  flush: async () => true,
  setTag: vi.fn(),
  getIsolationScope: () => ({ setAttribute() {}, removeAttribute() {} }),
  metrics: { count: vi.fn(), distribution: vi.fn() },
}));

// Only the signaling network/server is simulated. Both native WebRTC rooms,
// the Solid adapter, reconnecting transport, DO adapter and controller are real.
// Worker tests separately verify persistence/expiry of this wire snapshot.
function createNetwork({ replay, autoOpen = true, holdOnClose = false }) {
  const sockets = [];
  const departures = new Set();
  const heldPeers = new Set();
  const peers = () => {
    const liveIds = new Set(
      sockets.filter((ws) => ws.peerId).map((ws) => ws.peerId),
    );
    return [...new Set([...liveIds, ...heldPeers])].map((peerId) => ({
      peerId,
    }));
  };
  const broadcast = (departed) => {
    for (const ws of sockets) {
      ws.receive({
        t: 'peers',
        peers: peers(),
        ...(departed ? { departed } : {}),
      });
    }
  };
  class Socket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    listeners = new Map();
    peerId = null;
    blackholed = false;
    sent = [];

    constructor() {
      sockets.push(this);
      if (autoOpen) setTimeout(() => this.open());
    }
    open() {
      this.readyState = Socket.OPEN;
      // The server sends its connect-time snapshot before handling rejoin.
      const snapshot = {
        t: 'peers',
        peers: peers(),
        ...(replay && departures.size ? { departed: [...departures] } : {}),
      };
      this.dispatch('open');
      this.receive(snapshot);
    }
    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) ?? new Set();
      listeners.add(listener);
      this.listeners.set(type, listeners);
    }
    dispatch(type, event) {
      this.listeners.get(type)?.forEach((listener) => listener(event));
    }
    receive(message) {
      if (this.readyState !== Socket.OPEN || this.blackholed) return;
      this.dispatch('message', { data: JSON.stringify(message) });
    }
    send(raw) {
      if (this.blackholed) return;
      const message = JSON.parse(raw);
      this.sent.push(message);
      queueMicrotask(() => {
        if (message.t === 'join') {
          const wasPresent =
            this.peerId === message.peerId ||
            sockets.some((ws) => ws.peerId === message.peerId) ||
            heldPeers.has(message.peerId);
          const evicted = Boolean(message.resume && !wasPresent);
          heldPeers.delete(message.peerId);
          this.peerId = message.peerId;
          departures.delete(this.peerId);
          const peersMessage = { t: 'peers', peers: peers() };
          this.receive(peersMessage);
          this.receive({
            t: 'joined',
            peerId: this.peerId,
            requestId: message.requestId,
            ...(evicted ? { evicted: true } : {}),
          });
          for (const ws of sockets) {
            if (ws !== this) ws.receive(peersMessage);
          }
        } else if (message.t === 'leave') {
          const id = this.peerId;
          this.peerId = null;
          if (id) {
            heldPeers.delete(id);
            departures.add(id);
          }
          broadcast(id ? [id] : undefined);
        } else if (message.t === 'relay') {
          if (!this.peerId) {
            this.receive({ t: 'error', message: 'join before relaying' });
            return;
          }
          sockets
            .find((ws) => ws.peerId === message.to)
            ?.receive({
              t: 'relay',
              from: this.peerId,
              channel: message.channel,
              data: message.data,
            });
        }
      });
    }
    close() {
      if (this.readyState === Socket.CLOSED) return;
      const droppedId = this.peerId;
      this.peerId = null;
      this.readyState = Socket.CLOSED;
      if (droppedId) {
        if (holdOnClose) heldPeers.add(droppedId);
        else broadcast();
      }
      this.dispatch('close', {});
    }
  }
  return { Socket, sockets, departures, heldPeers };
}

describe('call recovery and missed hangups through DO signaling', () => {
  const cleanups = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['initiator', 'joiner'])(
    'replays a queued %s recovery message after rejoining',
    async (role) => {
      // Peer stays held in drop grace during brief socket disconnect, so
      // queued ICE recovery messages replay onto the still-live peer connection.
      const network = createNetwork({
        replay: false,
        autoOpen: false,
        holdOnClose: true,
      });
      vi.stubGlobal('WebSocket', network.Socket);
      const a = createRoomSignaling({ roomId: 'recovery' });
      const b = createRoomSignaling({ roomId: 'recovery' });
      cleanups.push(
        () => a.cleanupSignaling(),
        () => b.cleanupSignaling(),
      );
      await expect.poll(() => network.sockets.length).toBe(2);
      network.sockets.forEach((socket) => socket.open());
      await Promise.all([a.join('a'), b.join('b')]);

      const signalingA = a.createPeerSignaling({ remotePeerId: 'b' });
      const signalingB = b.createPeerSignaling({ remotePeerId: 'a' });
      const options = {
        rtcConfig: { iceServers: [{ urls: 'stun:127.0.0.1:3478' }] },
        iceRecovery: { maxAttempts: 1, attemptTimeoutMs: 3000 },
      };
      const initiator = new Peer({
        ...options,
        role: 'initiator',
        dataChannel: true,
        signaling: signalingA,
      });
      const joiner = new Peer({
        ...options,
        role: 'joiner',
        signaling: signalingB,
      });
      cleanups.push(
        () => initiator.dispose(),
        () => joiner.dispose(),
      );
      await Promise.all([initiator.start(), joiner.start()]);
      // Native ICE/DTLS setup can exceed the default poll timeout on busy CI.
      // WebKit can also report 'connected' after the data channel opens;
      // recovery must wait for both peers to finish their initial connection.
      await expect
        .poll(
          () => [
            initiator.dataChannel?.readyState,
            joiner.dataChannel?.readyState,
            initiator.state,
            joiner.state,
          ],
          { timeout: 5000 },
        )
        .toEqual(['open', 'open', 'connected', 'connected']);

      const target = role === 'initiator' ? initiator : joiner;
      const sendRecovery = vi.spyOn(
        role === 'initiator' ? signalingA : signalingB,
        role === 'initiator' ? 'sendOffer' : 'sendIceRestartRequest',
      );
      const recovered = vi.fn();
      target.on('iceReconnected', recovered);
      const initialUfrag =
        initiator.pc.localDescription.sdp.match(/a=ice-ufrag:(.*)/)[1];
      network.sockets[role === 'initiator' ? 0 : 1].close();
      // Trigger the real recovery path without depending on physical ICE loss.
      target._startIceRecovery('failed');
      await expect.poll(() => sendRecovery.mock.calls.length).toBe(1);
      await expect.poll(() => network.sockets.length).toBe(3);
      const reconnected = network.sockets.at(-1);
      reconnected.open();

      await expect
        .poll(() => recovered.mock.calls.length, { timeout: 4000 })
        .toBe(1);
      expect(recovered.mock.calls[0][0]).toMatchObject({ attempt: 1 });
      expect(reconnected.sent[0]).toMatchObject({ t: 'join' });
      expect(
        initiator.pc.localDescription.sdp.match(/a=ice-ufrag:(.*)/)[1],
      ).not.toBe(initialUfrag);
      const message = vi.fn();
      joiner.on('message', message);
      initiator.send('recovered');
      await expect
        .poll(() => message.mock.calls.length, { timeout: 4000 })
        .toBe(1);
      expect(message.mock.calls[0][0]).toEqual({ data: 'recovered' });
    },
    15000,
  );

  it.each(['replayed', 'missing', 'late'])(
    'reconnect after a half-open socket with departure %s',
    async (delivery) => {
      const replay = delivery === 'replayed';
      const network = createNetwork({ replay });
      vi.stubGlobal('WebSocket', network.Socket);
      vi.spyOn(navigator.mediaDevices, 'getUserMedia').mockResolvedValue(
        new MediaStream(),
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                iceServers: [{ urls: 'stun:127.0.0.1:3478' }],
              }),
            ),
        ),
      );
      let disposeRoot;
      const p2p = createRoot((dispose) => {
        disposeRoot = dispose;
        return useP2PRoom();
      });
      cleanups.push(() => disposeRoot());
      cleanups.push(() => p2p.dispose());
      const onReconnectStatus = vi.fn();
      const controller = new CallHandshakeController({
        p2p,
        createSignaling: createRoomSignaling,
        getCallerName: () => 'Callee',
        onStateChange() {},
        onInviteOutcome() {},
        onCallConversationChange() {},
        onReconnectStatus,
      });
      const hangUp = vi.spyOn(controller, 'hangUp');
      controller.showIncomingCallFromNotification({
        callInviteId: 'call-1',
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: true,
        startedAt: Date.now(),
      });
      controller.acceptIncoming();
      await expect.poll(() => p2p.state(), { timeout: 5000 }).toBe('joined');
      const calleeSocket = network.sockets.find((ws) =>
        ws.peerId?.startsWith('callee-id:'),
      );
      const calleePeerId = calleeSocket.peerId;
      const remote = new P2PRoom({
        peerId: 'caller-id',
        roomId: 'room-1',
        createSignaling: createRoomSignaling,
        localStream: new MediaStream(),
        dataChannel: true,
        rtcConfig: { iceServers: [] },
      });
      cleanups.push(() => remote.dispose());
      await remote.ready;
      await expect
        .poll(
          () =>
            [...p2p.dataChannels().values()].some(
              (channel) => channel.readyState === 'open',
            ),
          { timeout: 8000 },
        )
        .toBe(true);

      // A network switch can leave the signaling socket apparently OPEN while
      // WebRTC recovers independently. Returning online does not replace it.
      calleeSocket.blackholed = true;
      window.dispatchEvent(new Event('online'));
      expect(network.sockets).toHaveLength(2);
      expect(calleeSocket.readyState).toBe(network.Socket.OPEN);
      await remote.dispose();
      await expect.poll(() => network.departures.has('caller-id')).toBe(true);
      expect(hangUp).not.toHaveBeenCalled();
      expect(onReconnectStatus).not.toHaveBeenCalledWith('reconnecting');

      // Once TCP failure is detected, the real transport reconnects and the
      // first absence snapshot must carry the explicit leave.
      vi.useFakeTimers();
      calleeSocket.close();
      await vi.advanceTimersByTimeAsync(501);
      if (replay) {
        expect(hangUp).toHaveBeenCalledExactlyOnceWith('peer-left');
        expect(onReconnectStatus).not.toHaveBeenCalledWith('reconnecting');
      } else {
        expect(onReconnectStatus).toHaveBeenCalledWith('reconnecting');
        expect(hangUp).not.toHaveBeenCalled();
        if (delivery === 'late') {
          network.sockets.at(-1).receive({
            t: 'peers',
            peers: [{ peerId: calleePeerId }],
            departed: ['caller-id'],
          });
          // p2p classifies the first disappearance only; a later correction
          // does not upgrade the existing dropped event or end its grace.
          expect(hangUp).not.toHaveBeenCalled();
        }
        await vi.advanceTimersByTimeAsync(12_500);
        expect(hangUp).toHaveBeenCalledExactlyOnceWith('reconnect-timeout');
      }
      await expect.poll(() => p2p.room()).toBeUndefined();
      await expect.poll(() => p2p.state()).toBe('idle');
    },
  );

  it('rebuilds the peer connection and data channel when an evicted initiator resumes', async () => {
    // holdOnClose: false models a drop that outlived the server's grace window,
    // so the joiner tears down its session before the initiator reconnects.
    const network = createNetwork({
      replay: false,
      autoOpen: false,
      holdOnClose: false,
    });
    vi.stubGlobal('WebSocket', network.Socket);
    const errors = [];
    const options = {
      roomId: 'evicted-initiator',
      createSignaling: createRoomSignaling,
      localStream: new MediaStream(),
      dataChannel: true,
      dataChannelOpenTimeoutMs: 4000,
      rtcConfig: { iceServers: [] },
      iceRecovery: { maxAttempts: 1, attemptTimeoutMs: 3000 },
      onError: ({ error }) => errors.push(error),
    };
    // 'a-peer' < 'b-peer' so 'a-peer' is the initiator and 'b-peer' is the joiner.
    const initiator = new P2PRoom({ ...options, peerId: 'a-peer' });
    const joiner = new P2PRoom({ ...options, peerId: 'b-peer' });
    cleanups.push(
      () => initiator.dispose(),
      () => joiner.dispose(),
    );
    await expect.poll(() => network.sockets.length).toBe(2);
    network.sockets.forEach((socket) => socket.open());
    await Promise.all([initiator.ready, joiner.ready]);

    await expect
      .poll(
        () => [
          initiator.dataChannels.get('b-peer')?.readyState,
          joiner.dataChannels.get('a-peer')?.readyState,
        ],
        { timeout: 6000 },
      )
      .toEqual(['open', 'open']);

    const originalPc = initiator.getPeerConnection('b-peer');
    const originalPair = initiator.pairs.get('b-peer');

    // Initiator's signaling drops past grace: joiner tears down its pair while
    // initiator's stale PC attempts ICE recovery and queues a stale offer.
    network.sockets[0].close();
    await expect
      .poll(() => joiner.getPeerConnection('a-peer'), { timeout: 3000 })
      .toBeNull();
    originalPair.peer._startIceRecovery('failed');

    await expect.poll(() => network.sockets.length, { timeout: 3000 }).toBe(3);
    network.sockets.at(-1).open();

    // Eviction resets the initiator's stale pair and establishes a fresh PC +
    // open data channel without hitting DATA_CHANNEL_OPEN_TIMEOUT.
    await expect
      .poll(
        () => [
          initiator.getPeerConnection('b-peer') !== null &&
            initiator.getPeerConnection('b-peer') !== originalPc,
          initiator.dataChannels.get('b-peer')?.readyState,
          joiner.dataChannels.get('a-peer')?.readyState,
        ],
        { timeout: 8000 },
      )
      .toEqual([true, 'open', 'open']);

    const received = vi.fn();
    joiner.on('dataChannelMessage', ({ data }) => received(data));
    initiator.send('b-peer', 'after-eviction');
    await expect
      .poll(() => received.mock.calls.length, { timeout: 4000 })
      .toBe(1);
    expect(received).toHaveBeenCalledWith('after-eviction');
    expect(errors).toEqual([]);
  }, 15000);
});
