import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { P2P_ERROR_CODES } from '@kidlib/p2p';
import { flush } from '@sentry/browser';

const mocks = vi.hoisted(() => ({
  incomingCallback: undefined,
  responseCallback: undefined,
  initCallService: vi.fn(),
  getCallService: vi.fn(),
  cleanupCallService: vi.fn(),
  onIncomingCall: vi.fn((callback) => {
    mocks.incomingCallback = callback;
    return vi.fn();
  }),
  respondToIncomingCallInvite: vi.fn(),
  sendOutgoingCallInvite: vi.fn(),
  cancelOutgoingCall: vi.fn(),
  onCalleeResponse: vi.fn((callback) => {
    mocks.responseCallback = callback;
    return vi.fn();
  }),
  ackCallResponse: vi.fn(),
  getLoggedInUserId: vi.fn(() => 'callee-id'),
  getLoggedInUserToken: vi.fn(async () => 'token'),
  publish: vi.fn(),
  resolveDirectConversationId: vi.fn(),
  getUserMedia: vi.fn(),
  sentryInfo: vi.fn(),
  captureMessage: vi.fn(),
  setTag: vi.fn(),
  scope: { setAttribute: vi.fn(), removeAttribute: vi.fn() },
  metrics: { count: vi.fn(), distribution: vi.fn() },
}));

vi.mock('@sentry/browser', () => ({
  logger: { info: mocks.sentryInfo },
  captureMessage: mocks.captureMessage,
  flush: vi.fn(async () => true),
  setTag: mocks.setTag,
  getIsolationScope: () => mocks.scope,
  metrics: mocks.metrics,
}));

vi.mock('./call-service.js', () => ({
  initCallService: mocks.initCallService,
  getCallService: mocks.getCallService,
  cleanupCallService: mocks.cleanupCallService,
}));

vi.mock('../../auth/index.js', () => ({
  getLoggedInUserId: mocks.getLoggedInUserId,
  getLoggedInUserToken: mocks.getLoggedInUserToken,
}));

vi.mock('@shared/events/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  publish: mocks.publish,
}));

vi.mock('../../stores/conversation/conversations-client.js', () => ({
  resolveDirectConversationId: mocks.resolveDirectConversationId,
}));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMediaTrack(kind) {
  return { kind, enabled: true, readyState: 'live', stop: vi.fn() };
}

function createMediaStream({ audio = true, video = false } = {}) {
  const tracks = [
    ...(audio ? [createMediaTrack('audio')] : []),
    ...(video ? [createMediaTrack('video')] : []),
  ];
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
  };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

function createP2PMock(overrides = {}) {
  return {
    join: vi.fn(),
    dispose: vi.fn(() => Promise.resolve()),
    broadcast: vi.fn(),
    state: vi.fn(() => 'idle'),
    members: vi.fn(() => []),
    error: vi.fn(),
    room: vi.fn(),
    ...overrides,
  };
}

function createController(p2p, overrides = {}) {
  return new CallHandshakeController({
    p2p,
    createSignaling: vi.fn(),
    getCallerName: () => 'Callee',
    onStateChange: vi.fn(),
    onInviteOutcome: vi.fn(),
    onReconnectStatus: vi.fn(),
    ...overrides,
  });
}

const { CallHandshakeController } =
  await import('./call-handshake-controller.js');
const CALL_INVITE_ID = 'call-invite-1';

describe('CallHandshakeController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.incomingCallback = undefined;
    mocks.responseCallback = undefined;
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(CALL_INVITE_ID);
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia: mocks.getUserMedia,
          getSupportedConstraints: () => ({}),
        },
        userAgent: '',
      },
      configurable: true,
    });
    mocks.getUserMedia.mockResolvedValue(createMediaStream());
    const service = {
      onIncomingCall: mocks.onIncomingCall,
      respondToIncomingCallInvite: mocks.respondToIncomingCallInvite,
      sendOutgoingCallInvite: mocks.sendOutgoingCallInvite,
      cancelOutgoingCall: mocks.cancelOutgoingCall,
      onCalleeResponse: mocks.onCalleeResponse,
      ackCallResponse: mocks.ackCallResponse,
    };
    mocks.initCallService.mockReturnValue(service);
    mocks.getCallService.mockReturnValue(service);
    mocks.respondToIncomingCallInvite.mockResolvedValue(undefined);
    mocks.sendOutgoingCallInvite.mockResolvedValue(undefined);
    mocks.cancelOutgoingCall.mockResolvedValue(undefined);
    mocks.ackCallResponse.mockResolvedValue(undefined);
    mocks.resolveDirectConversationId.mockResolvedValue('room-1');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { mode: 'dev', dev: true, preview: '', micOn: false },
    { mode: 'preview:watch', dev: false, preview: '1', micOn: false },
    { mode: 'production', dev: false, preview: '', micOn: true },
  ])(
    'sets initial microphone state before joining in $mode',
    async ({ dev, preview, micOn }) => {
      vi.stubEnv('DEV', dev);
      vi.stubEnv('VITE_PREVIEW_WATCH', preview);
      const stream = createMediaStream({ video: true });
      const p2p = createP2PMock({
        join: vi.fn(async (options) => {
          expect(stream.getAudioTracks()[0].enabled).toBe(micOn);
          expect(stream.getVideoTracks()[0].enabled).toBe(true);
          expect(options.presenceData).toEqual({ micOn, cameraOn: true });
          return { roomId: options.roomId, members: [] };
        }),
      });
      const controller = createController(p2p);

      await controller.joinRoomLink('room-1', 'guest-id', stream);
      expect(p2p.join).toHaveBeenCalledOnce();
    },
  );

  it('stops guest media if the room rejects the join before taking ownership', async () => {
    const error = new Error('signaling unavailable');
    const p2p = createP2PMock({ join: vi.fn().mockRejectedValue(error) });
    const controller = createController(p2p);
    const stream = createMediaStream({ video: true });

    await expect(
      controller.joinRoomLink('room-1', 'guest-id', stream),
    ).rejects.toBe(error);

    for (const track of stream.getTracks()) {
      expect(track.stop).toHaveBeenCalledOnce();
    }
  });

  it('dismisses a matching incoming call when another device handles it', () => {
    const onStateChange = vi.fn();
    const controller = createController(createP2PMock(), { onStateChange });

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: false,
        expiresAt: Date.now() + 60_000,
      },
    });
    mocks.incomingCallback?.({
      type: 'handled',
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      by: 'callee-id',
    });

    expect(onStateChange).toHaveBeenLastCalledWith(null);
  });

  it('dismisses an incoming call when its invite expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T12:00:00Z'));
    try {
      const onStateChange = vi.fn();
      const controller = createController(createP2PMock(), { onStateChange });

      controller.init();
      mocks.incomingCallback?.({
        type: 'invite',
        invite: {
          callInviteId: CALL_INVITE_ID,
          roomId: 'room-1',
          callerId: 'caller-id',
          callerName: 'Caller',
          startedAt: Date.now(),
          expiresAt: Date.now() + 1_000,
        },
      });

      expect(onStateChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ direction: 'incoming' }),
      );
      vi.advanceTimersByTime(1_000);
      expect(onStateChange).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not surface an invite that is already expired', () => {
    const onStateChange = vi.fn();
    const controller = createController(createP2PMock(), { onStateChange });

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        startedAt: Date.now() - 2_000,
        expiresAt: Date.now() - 1_000,
      },
    });

    expect(onStateChange).not.toHaveBeenCalled();
  });

  it('does not accept an invite that expired while its dialog was open', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T12:00:00Z'));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const onStateChange = vi.fn();
      const p2p = createP2PMock();
      const controller = createController(p2p, { onStateChange });

      controller.init();
      mocks.incomingCallback?.({
        type: 'invite',
        invite: {
          callInviteId: CALL_INVITE_ID,
          roomId: 'room-1',
          callerId: 'caller-id',
          callerName: 'Caller',
          startedAt: Date.now(),
          expiresAt: Date.now() + 1_000,
        },
      });
      vi.setSystemTime(Date.now() + 1_000);

      controller.acceptIncoming();

      expect(onStateChange).toHaveBeenLastCalledWith(null);
      expect(mocks.getUserMedia).not.toHaveBeenCalled();
      expect(p2p.join).not.toHaveBeenCalled();
      expect(mocks.respondToIncomingCallInvite).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('[call] incoming acceptance stopped', {
        reason: 'expired-before-start',
        roomId: 'room-1',
        callInviteId: CALL_INVITE_ID,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs when incoming acceptance cannot start without its service', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = createController(createP2PMock());

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        expiresAt: Date.now() + 60_000,
      },
    });
    mocks.getCallService.mockReturnValue(null);

    controller.acceptIncoming();

    expect(warn).toHaveBeenCalledWith(
      '[call] incoming acceptance unavailable',
      {
        reason: 'service-unavailable',
        roomId: 'room-1',
        callInviteId: CALL_INVITE_ID,
      },
    );
  });

  it('aborts acceptance when media permission resolves after invite expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T12:00:00Z'));
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const localStream = createMediaStream({ audio: true, video: true });
      const pendingMedia = deferred();
      mocks.getUserMedia.mockReturnValue(pendingMedia.promise);
      const onStateChange = vi.fn((state) => {
        if (state?.direction === 'accepting') {
          // Acceptance timing includes synchronous work caused by the state update.
          vi.setSystemTime(Date.now() + 200);
        }
      });
      const p2p = createP2PMock();
      const controller = createController(p2p, { onStateChange });

      controller.init();
      mocks.incomingCallback?.({
        type: 'invite',
        invite: {
          callInviteId: CALL_INVITE_ID,
          roomId: 'room-1',
          callerId: 'caller-id',
          callerName: 'Caller',
          startedAt: Date.now(),
          expiresAt: Date.now() + 1_000,
        },
      });
      controller.acceptIncoming();

      await vi.advanceTimersByTimeAsync(800);
      await flushPromises();

      expect(onStateChange).toHaveBeenLastCalledWith(null);
      expect(p2p.join).not.toHaveBeenCalled();
      expect(mocks.respondToIncomingCallInvite).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        {
          reason: 'expired-during-acceptance',
          roomId: 'room-1',
          callInviteId: CALL_INVITE_ID,
          acceptanceElapsedMs: 1_000,
          remainingAtAcceptMs: 1_000,
        },
        '[call] incoming acceptance stopped',
      );

      pendingMedia.resolve(localStream);
      await flushPromises();
      localStream
        .getTracks()
        .forEach((track) => expect(track.stop).toHaveBeenCalledOnce());
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not accept when the invite expires before a delayed join resolves', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T12:00:00Z'));
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const join = deferred();
      let joinOptions;
      const p2p = createP2PMock({
        join: vi.fn((options) => {
          joinOptions = options;
          return join.promise;
        }),
      });
      const controller = createController(p2p);

      controller.init();
      mocks.incomingCallback?.({
        type: 'invite',
        invite: {
          callInviteId: CALL_INVITE_ID,
          roomId: 'room-1',
          callerId: 'caller-id',
          callerName: 'Caller',
          startedAt: Date.now(),
          expiresAt: Date.now() + 1_000,
        },
      });
      controller.acceptIncoming();
      await flushPromises();

      // Move the clock past the deadline without running the timeout callback.
      vi.setSystemTime(Date.now() + 1_000);
      join.resolve({ roomId: 'room-1', members: ['callee-id'] });
      await flushPromises();

      expect(joinOptions.signal.aborted).toBe(true);
      expect(mocks.respondToIncomingCallInvite).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        {
          reason: 'expired-during-acceptance',
          roomId: 'room-1',
          callInviteId: CALL_INVITE_ID,
          acceptanceElapsedMs: 1_000,
          remainingAtAcceptMs: 1_000,
        },
        '[call] incoming acceptance stopped',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts an active acceptance when the invite is dismissed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const join = deferred();
    let joinOptions;
    const onStateChange = vi.fn();
    const p2p = createP2PMock({
      join: vi.fn((options) => {
        joinOptions = options;
        return join.promise;
      }),
    });
    const controller = createController(p2p, { onStateChange });

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        expiresAt: Date.now() + 60_000,
      },
    });
    controller.acceptIncoming();
    await flushPromises();

    mocks.incomingCallback?.({
      type: 'cancel',
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      by: 'caller-id',
    });

    expect(joinOptions.signal.aborted).toBe(true);
    expect(onStateChange).toHaveBeenLastCalledWith(null);

    join.resolve({ roomId: 'room-1', members: ['callee-id'] });
    await flushPromises();
    expect(mocks.respondToIncomingCallInvite).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[call] incoming acceptance stopped', {
      reason: 'cancelled-during-acceptance',
      roomId: 'room-1',
      callInviteId: CALL_INVITE_ID,
    });
    expect(warn).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mocks.setTag).toHaveBeenLastCalledWith('call.room', undefined),
    );
    expect(mocks.scope.removeAttribute).toHaveBeenCalledWith('call.room');
  });

  it('clears room context when an accept request succeeds after cancellation', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const respond = deferred();
    mocks.respondToIncomingCallInvite.mockReturnValueOnce(respond.promise);
    const p2p = createP2PMock({
      join: vi.fn(async () => ({ roomId: 'room-1', members: ['callee-id'] })),
    });
    const controller = createController(p2p);

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        expiresAt: Date.now() + 60_000,
      },
    });
    controller.acceptIncoming();
    await vi.waitFor(() =>
      expect(mocks.respondToIncomingCallInvite).toHaveBeenCalled(),
    );
    mocks.incomingCallback?.({
      type: 'cancel',
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      by: 'caller-id',
    });
    expect(mocks.scope.removeAttribute).not.toHaveBeenCalled();

    respond.resolve();
    await vi.waitFor(() =>
      expect(mocks.scope.removeAttribute).toHaveBeenCalledWith('call.room'),
    );
    expect(mocks.setTag).toHaveBeenLastCalledWith('call.room', undefined);
  });

  it('keeps a newer call room context when a cancelled acceptance settles', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const respondA = deferred();
    mocks.respondToIncomingCallInvite.mockReturnValueOnce(respondA.promise);
    const p2p = createP2PMock({
      join: vi.fn(async ({ roomId }) => ({ roomId, members: ['callee-id'] })),
    });
    const controller = createController(p2p);
    const invite = (callInviteId, roomId) =>
      mocks.incomingCallback?.({
        type: 'invite',
        invite: {
          callInviteId,
          roomId,
          callerId: 'caller-id',
          callerName: 'Caller',
          expiresAt: Date.now() + 60_000,
        },
      });

    controller.init();
    invite(CALL_INVITE_ID, 'room-1');
    controller.acceptIncoming();
    await vi.waitFor(() =>
      expect(mocks.respondToIncomingCallInvite).toHaveBeenCalledTimes(1),
    );
    mocks.incomingCallback?.({
      type: 'cancel',
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      by: 'caller-id',
    });

    invite('call-invite-2', 'room-2');
    controller.acceptIncoming();
    await vi.waitFor(() =>
      expect(mocks.setTag).toHaveBeenLastCalledWith('call.room', 'room-2'),
    );

    respondA.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.scope.removeAttribute).not.toHaveBeenCalled();
    expect(mocks.setTag).toHaveBeenLastCalledWith('call.room', 'room-2');
  });

  it('keeps accepting when the responding callee receives its handled echo', async () => {
    const response = deferred();
    mocks.respondToIncomingCallInvite.mockReturnValue(response.promise);
    let joinOptions;
    const onStateChange = vi.fn();
    const p2p = createP2PMock({
      join: vi.fn(async (options) => {
        joinOptions = options;
        return { roomId: 'room-1', members: ['callee-id'] };
      }),
    });
    const controller = createController(p2p, { onStateChange });

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        expiresAt: Date.now() + 60_000,
      },
    });
    controller.acceptIncoming();
    await flushPromises();

    mocks.incomingCallback?.({
      type: 'handled',
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      by: 'callee-id',
    });

    expect(joinOptions.signal.aborted).toBe(false);
    expect(onStateChange).toHaveBeenLastCalledWith({
      direction: 'accepting',
      call: expect.objectContaining({ callInviteId: CALL_INVITE_ID }),
    });

    response.resolve();
    await vi.waitFor(() => {
      expect(onStateChange).toHaveBeenLastCalledWith(null);
    });
  });

  it('joins the room before notifying the caller that an incoming call was accepted', async () => {
    const join = deferred();
    const p2p = createP2PMock({ join: vi.fn(() => join.promise) });
    const onStateChange = vi.fn();
    const controller = createController(p2p, { onStateChange });

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: false,
        expiresAt: Date.now() + 60_000,
      },
    });

    controller.acceptIncoming();

    await flushPromises();

    expect(p2p.join).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: 'room-1',
        peerId: expect.stringMatching(/^callee-id:/),
        dataChannel: true,
        dataChannelOpenTimeoutMs: 0,
        iceRecovery: {},
        iceServersProvider: expect.any(Function),
      }),
    );
    expect(mocks.respondToIncomingCallInvite).not.toHaveBeenCalled();
    expect(onStateChange).toHaveBeenLastCalledWith({
      direction: 'accepting',
      call: expect.objectContaining({ roomId: 'room-1' }),
    });

    join.resolve({ roomId: 'room-1', members: ['callee-id'] });
    await flushPromises();

    expect(mocks.respondToIncomingCallInvite).toHaveBeenCalledWith({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      callerId: 'caller-id',
      responseType: 'accepted',
    });
    await vi.waitFor(() => {
      expect(onStateChange).toHaveBeenLastCalledWith(null);
    });
  });

  it('provides authenticated TURN credentials to the room', async () => {
    const credentials = {
      iceServers: [
        {
          urls: 'turn:turn.cloudflare.com:3478?transport=udp',
          username: 'short-lived-user',
          credential: 'short-lived-credential',
        },
      ],
      expiresAt: Date.now() + 3_600_000,
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json(credentials));
    const p2p = createP2PMock({
      join: vi.fn(async () => ({
        roomId: 'room-1',
        members: ['callee-id'],
      })),
    });
    const controller = createController(p2p);
    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      callerId: 'caller-id',
    });
    controller.acceptIncoming();
    await flushPromises();
    const provider = p2p.join.mock.calls[0][0].iceServersProvider;
    const signal = new AbortController().signal;

    await expect(provider({ reason: 'initial', signal })).resolves.toEqual(
      credentials,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.hangvidu.com/turn-credentials',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('joins the live call room for an add-to-call invite opened from a notification', async () => {
    const p2p = createP2PMock({
      join: vi.fn(async () => ({
        roomId: 'live-room',
        members: ['callee-id'],
      })),
    });
    const controller = createController(p2p);
    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      joinRoomId: 'live-room',
      callerId: 'caller-id',
    });
    controller.acceptIncoming();
    await flushPromises();

    expect(p2p.join.mock.calls[0][0].roomId).toBe('live-room');
  });

  it('ignores a mailbox replay of the invite it is already accepting', async () => {
    const p2p = createP2PMock({ join: vi.fn(() => new Promise(() => {})) });
    const controller = createController(p2p);
    controller.init();
    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      callerId: 'caller-id',
    });
    controller.acceptIncoming();
    await flushPromises();

    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        expiresAt: Date.now() + 60_000,
      },
    });
    await flushPromises();

    expect(mocks.respondToIncomingCallInvite).not.toHaveBeenCalled();
  });

  it('falls back to Google STUN when the TURN credential fetch hangs', async () => {
    vi.useFakeTimers();
    try {
      const timeout = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => {
          const controller = new AbortController();
          setTimeout(
            () =>
              controller.abort(new DOMException('Timed out', 'TimeoutError')),
            ms,
          );
          return controller.signal;
        });
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        (_input, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const p2p = createP2PMock({
        join: vi.fn(async () => ({
          roomId: 'room-1',
          members: ['callee-id'],
        })),
      });
      const controller = createController(p2p);
      controller.showIncomingCallFromNotification({
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
      });
      controller.acceptIncoming();
      await flushPromises();
      const provider = p2p.join.mock.calls[0][0].iceServersProvider;

      const result = provider({
        reason: 'initial',
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(4_000);

      await expect(result).resolves.toEqual({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      expect(timeout).toHaveBeenCalledWith(4_000);
      expect(warn).toHaveBeenCalledWith(
        {
          reason: 'initial',
          responseStatus: undefined,
          errorName: 'TimeoutError',
        },
        '[call] TURN credentials unavailable; using STUN fallback',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to Google STUN after ordinary provider failure but preserves aborts', async () => {
    const networkError = new Error('network unavailable');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(networkError);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p2p = createP2PMock({
      join: vi.fn(async () => ({
        roomId: 'room-1',
        members: ['callee-id'],
      })),
    });
    const controller = createController(p2p);
    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      callerId: 'caller-id',
    });
    controller.acceptIncoming();
    await flushPromises();
    const provider = p2p.join.mock.calls[0][0].iceServersProvider;

    await expect(
      provider({
        reason: 'initial',
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    expect(warn).toHaveBeenCalledWith(
      { reason: 'initial', responseStatus: undefined, errorName: 'Error' },
      '[call] TURN credentials unavailable; using STUN fallback',
    );

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response('unavailable', { status: 503 }),
    );
    await expect(
      provider({ reason: 'initial', signal: new AbortController().signal }),
    ).resolves.toEqual({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    expect(warn).toHaveBeenLastCalledWith(
      { reason: 'initial', responseStatus: 503, errorName: 'Error' },
      '[call] TURN credentials unavailable; using STUN fallback',
    );

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response('invalid json'),
    );
    await expect(
      provider({ reason: 'initial', signal: new AbortController().signal }),
    ).resolves.toEqual({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    expect(warn).toHaveBeenLastCalledWith(
      { reason: 'initial', responseStatus: 200, errorName: 'SyntaxError' },
      '[call] TURN credentials unavailable; using STUN fallback',
    );

    const controllerForAbort = new AbortController();
    controllerForAbort.abort();
    await expect(
      provider({ reason: 'manual', signal: controllerForAbort.signal }),
    ).rejects.toBe(networkError);
  });

  it.each([
    null,
    {},
    { iceServers: [] },
    { iceServers: [null] },
    { iceServers: [{}] },
    { iceServers: [{ urls: [] }] },
    { iceServers: [{ urls: ['stun:example.org', 42] }] },
    { iceServers: [{ urls: 'stun:example.org', credential: 42 }] },
    { iceServers: [{ urls: 'stun:example.org' }], expiresAt: 0 },
    { iceServers: [{ urls: 'stun:example.org' }], expiresAt: 'tomorrow' },
  ])(
    'falls back to STUN for invalid TURN credentials: %j',
    async (credentials) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json(credentials),
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const p2p = createP2PMock({
        join: vi.fn(async () => ({ roomId: 'room-1', members: ['callee-id'] })),
      });
      const controller = createController(p2p);
      controller.showIncomingCallFromNotification({
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
      });
      controller.acceptIncoming();
      await flushPromises();
      const provider = p2p.join.mock.calls[0][0].iceServersProvider;
      await expect(
        provider({ reason: 'initial', signal: new AbortController().signal }),
      ).resolves.toEqual({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      expect(warn).toHaveBeenCalledWith(
        { reason: 'initial', responseStatus: 200, errorName: 'TypeError' },
        '[call] TURN credentials unavailable; using STUN fallback',
      );
      controller.cleanup();
    },
  );

  it('reserves a video slot when joining an audio-only call', async () => {
    const stream = createMediaStream({ audio: true, video: false });
    mocks.getUserMedia.mockResolvedValue(stream);
    const p2p = createP2PMock({
      join: vi.fn(async () => ({
        roomId: 'room-1',
        members: ['callee-id'],
      })),
    });
    const controller = createController(p2p);

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: true,
        expiresAt: Date.now() + 60_000,
      },
    });

    controller.acceptIncoming();
    await flushPromises();

    expect(mocks.getUserMedia).toHaveBeenCalledWith(
      expect.objectContaining({ video: false }),
    );
    expect(p2p.join).toHaveBeenCalledWith(
      expect.objectContaining({
        localTrackSlots: [
          {
            id: 'microphone',
            kind: 'audio',
            track: stream.getAudioTracks()[0],
          },
          { id: 'primary-video', kind: 'video', track: null },
        ],
        presenceData: { cameraOn: false, micOn: false },
      }),
    );
    const joinOptions = p2p.join.mock.calls[0][0];
    await expect(joinOptions.getLocalStream()).resolves.toBe(stream);
  });

  it('tags an incoming call with its room and records connect time once', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const p2p = createP2PMock({
        join: vi.fn(async () => ({
          roomId: 'room-1',
          members: ['callee-id', 'caller-id'],
        })),
      });
      const controller = createController(p2p);
      controller.showIncomingCallFromNotification({
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        startedAt: Date.now(),
      });
      controller.acceptIncoming();
      await flushPromises();
      expect(mocks.setTag).toHaveBeenCalledWith('call.room', 'room-1');
      expect(mocks.scope.setAttribute).toHaveBeenCalledWith(
        'call.room',
        'room-1',
      );

      const options = p2p.join.mock.calls[0][0];
      expect(options.dataChannelOpenTimeoutMs).toBe(0);
      expect(options.onDataChannelOpen).toBeUndefined();
      vi.advanceTimersByTime(1_500);
      options.onPeerConnection({ memberId: 'caller-id:11111111-aaaa' });
      options.onPeerConnection({ memberId: 'caller-id:11111111-aaaa' });
      expect(mocks.metrics.distribution).toHaveBeenCalledOnce();
      expect(mocks.metrics.distribution).toHaveBeenCalledWith(
        'call.time_to_connected',
        1_500,
        { unit: 'millisecond' },
      );

      controller.hangUp();
      expect(mocks.setTag).toHaveBeenLastCalledWith('call.room', undefined);
      expect(mocks.scope.removeAttribute).toHaveBeenCalledWith('call.room');
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs media recovery independently of room presence without ending the call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const p2p = createP2PMock({
      join: vi.fn(async () => ({
        roomId: 'room-1',
        members: ['callee-id', 'caller-id'],
      })),
    });
    const onMemberConnectionStatuses = vi.fn();
    const controller = createController(p2p, { onMemberConnectionStatuses });
    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      callerId: 'caller-id',
      startedAt: Date.now(),
    });
    controller.acceptIncoming();
    await flushPromises();
    const options = p2p.join.mock.calls[0][0];
    const remoteMemberId =
      'alice-secret-uid:12345678-aaaa-bbbb-cccc-dddddddddddd';

    options.onIceReconnecting({
      memberId: remoteMemberId,
      attempt: 1,
      maxAttempts: 3,
      reason: 'disconnected',
      nextDelayMs: 0,
    });
    expect(onMemberConnectionStatuses).toHaveBeenLastCalledWith(
      new Map([[remoteMemberId, 'reconnecting']]),
    );
    expect(warn).toHaveBeenCalledWith(
      {
        roomId: 'room-1',
        leg: '12345678',
        attempt: 1,
        maxAttempts: 3,
        reason: 'disconnected',
        nextDelayMs: 0,
      },
      '[call] media connection interrupted; recovering',
    );
    expect(mocks.metrics.count).toHaveBeenCalledWith(
      'call.ice_reconnect_attempt',
      1,
    );
    options.onIceReconnected({
      memberId: remoteMemberId,
      attempt: 1,
      durationMs: 1200,
    });
    expect(onMemberConnectionStatuses).toHaveBeenLastCalledWith(
      new Map([[remoteMemberId, 'connected']]),
    );
    expect(mocks.metrics.count).toHaveBeenCalledWith('call.ice_reconnected', 1);
    expect(log).toHaveBeenCalledWith('[call] media connection recovered', {
      roomId: 'room-1',
      leg: '12345678',
      attempt: 1,
      durationMs: 1200,
    });
    expect(mocks.sentryInfo).toHaveBeenCalledWith(
      '[call] media connection recovered',
      {
        roomId: 'room-1',
        leg: '12345678',
        attempt: 1,
        durationMs: 1200,
      },
    );
    options.onIceReconnectFailed({
      memberId: remoteMemberId,
      attempts: 3,
      reason: 'failed',
      error: Object.assign(new Error('Recovery timed out'), {
        code: P2P_ERROR_CODES.CONNECTION_FAILED,
      }),
    });
    expect(onMemberConnectionStatuses).toHaveBeenLastCalledWith(
      new Map([[remoteMemberId, 'failed']]),
    );
    expect(warn).toHaveBeenCalledWith(
      {
        roomId: 'room-1',
        leg: '12345678',
        attempts: 3,
        reason: 'failed',
        code: P2P_ERROR_CODES.CONNECTION_FAILED,
        message: 'Recovery timed out',
      },
      '[call] media connection recovery failed',
    );
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      '[call] ice-reconnect-failed',
      expect.objectContaining({
        fingerprint: ['call-failure', 'ice-reconnect-failed', 'failed'],
        extra: expect.objectContaining({
          leg: '12345678',
          code: P2P_ERROR_CODES.CONNECTION_FAILED,
        }),
      }),
    );
    // Uncoded ICE recovery exhaustion still logs and reports a stable fallback code.
    options.onIceReconnectFailed({
      memberId: remoteMemberId,
      attempts: 3,
      reason: 'disconnected',
      error: new Error('Peer: ICE recovery attempt timed out after 10000ms'),
    });
    expect(warn).toHaveBeenLastCalledWith(
      {
        roomId: 'room-1',
        leg: '12345678',
        attempts: 3,
        reason: 'disconnected',
        code: 'ICE_RECONNECT_FAILED',
        message: 'Peer: ICE recovery attempt timed out after 10000ms',
      },
      '[call] media connection recovery failed',
    );
    expect(mocks.captureMessage).toHaveBeenLastCalledWith(
      '[call] ice-reconnect-failed',
      expect.objectContaining({
        extra: expect.objectContaining({
          leg: '12345678',
          code: 'ICE_RECONNECT_FAILED',
        }),
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('alice-secret-uid');
    expect(JSON.stringify(log.mock.calls)).not.toContain('alice-secret-uid');
    expect(JSON.stringify(mocks.captureMessage.mock.calls)).not.toContain(
      'alice-secret-uid',
    );
    expect(p2p.dispose).not.toHaveBeenCalled();
    controller.cleanup();
    expect(onMemberConnectionStatuses).toHaveBeenLastCalledWith(new Map());
  });

  it('holds a reconnect grace window when the remote peer drops silently, then tears down', async () => {
    vi.useFakeTimers();
    try {
      let joinOptions;
      const acceptResponse = deferred();
      mocks.respondToIncomingCallInvite.mockReturnValue(acceptResponse.promise);
      const p2p = createP2PMock({
        join: vi.fn(async (options) => {
          joinOptions = options;
          return { roomId: 'room-1', members: ['callee-id'] };
        }),
      });
      const onReconnectStatus = vi.fn();
      const controller = createController(p2p, { onReconnectStatus });

      controller.showIncomingCallFromNotification({
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: false,
        startedAt: Date.now(),
      });

      controller.acceptIncoming();
      await flushPromises();

      // Silent drop (`dropped`): grace window, not an immediate teardown.
      joinOptions?.onAlone?.({
        members: ['callee-id'],
        memberCount: 1,
        reason: 'dropped',
      });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('reconnecting');
      expect(p2p.dispose).not.toHaveBeenCalled();

      // Grace elapses → "failed" shown → final teardown after the display delay.
      vi.advanceTimersByTime(10_000);
      expect(onReconnectStatus).toHaveBeenLastCalledWith('failed');
      expect(mocks.captureMessage).toHaveBeenCalledWith(
        '[call] reconnect-timeout',
        expect.objectContaining({
          fingerprint: ['call-failure', 'reconnect-timeout'],
        }),
      );
      expect(p2p.dispose).not.toHaveBeenCalled();

      vi.advanceTimersByTime(2_500);
      expect(p2p.dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails the call on initial peer/session errors, ignoring other room errors', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let joinOptions;
      mocks.respondToIncomingCallInvite.mockReturnValue(deferred().promise);
      const p2p = createP2PMock({
        join: vi.fn(async (options) => {
          joinOptions = options;
          return { roomId: 'room-1', members: ['callee-id'] };
        }),
      });
      const onReconnectStatus = vi.fn();
      const controller = createController(p2p, { onReconnectStatus });

      controller.showIncomingCallFromNotification({
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: false,
        startedAt: Date.now(),
      });
      controller.acceptIncoming();
      await flushPromises();

      expect(joinOptions?.connectedTimeoutMs).toBe(20_000);
      expect(joinOptions?.startTimeoutMs).toBe(20_000);

      joinOptions?.onError?.({ error: new Error('presence refresh failed') });
      for (const code of [
        P2P_ERROR_CODES.ABORTED,
        P2P_ERROR_CODES.START_CLOSED,
      ]) {
        joinOptions?.onError?.({
          error: Object.assign(new Error('teardown'), { code }),
        });
      }
      expect(onReconnectStatus).not.toHaveBeenCalledWith('connect-failed');
      expect(warn).not.toHaveBeenCalled();

      joinOptions?.onError?.({
        error: Object.assign(new Error('Peer.start: timed out after 20000ms'), {
          code: P2P_ERROR_CODES.START_TIMEOUT,
        }),
      });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('connect-failed');
      expect(warn).toHaveBeenCalledWith(
        {
          message: 'Peer.start: timed out after 20000ms',
          code: P2P_ERROR_CODES.START_TIMEOUT,
          roomId: 'room-1',
          memberCount: 0,
          state: 'idle',
        },
        '[call] connection failed',
      );
      expect(mocks.captureMessage).toHaveBeenCalledTimes(1);
      expect(mocks.captureMessage).toHaveBeenCalledWith(
        '[call] connect-failed',
        expect.objectContaining({
          fingerprint: ['call-failure', 'connect-failed', 'START_TIMEOUT'],
        }),
      );

      joinOptions?.onError?.({
        error: Object.assign(
          new Error('P2PSession: data channel open timed out after 10000ms'),
          { code: P2P_ERROR_CODES.DATA_CHANNEL_OPEN_TIMEOUT },
        ),
      });
      expect(mocks.captureMessage).toHaveBeenLastCalledWith(
        '[call] connect-failed',
        expect.objectContaining({
          fingerprint: [
            'call-failure',
            'connect-failed',
            'DATA_CHANNEL_OPEN_TIMEOUT',
          ],
        }),
      );
      expect(onReconnectStatus).toHaveBeenLastCalledWith('connect-failed');
      expect(p2p.dispose).not.toHaveBeenCalled();

      // A member event can cancel reconnect grace, but not the bounded exit
      // scheduled for an initial connection failure.
      joinOptions?.onMemberJoined?.({ memberId: 'caller-id' });
      vi.advanceTimersByTime(4_000);
      expect(p2p.dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exits immediately on an explicit `left` departure, skipping the grace window', async () => {
    let joinOptions;
    const acceptResponse = deferred();
    mocks.respondToIncomingCallInvite.mockReturnValue(acceptResponse.promise);
    const p2p = createP2PMock({
      join: vi.fn(async (options) => {
        joinOptions = options;
        return { roomId: 'room-1', members: ['callee-id'] };
      }),
    });
    const onReconnectStatus = vi.fn();
    const controller = createController(p2p, { onReconnectStatus });

    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      callerId: 'caller-id',
      callerName: 'Caller',
      audioOnly: false,
      startedAt: Date.now(),
    });

    controller.acceptIncoming();
    await flushPromises();

    // Intentional hangup: the room reports `alone` with reason `left` → close now.
    joinOptions?.onAlone?.({
      members: ['callee-id'],
      memberCount: 1,
      reason: 'left',
    });

    expect(onReconnectStatus).not.toHaveBeenCalledWith('reconnecting');
    expect(p2p.dispose).toHaveBeenCalledTimes(1);
  });

  it('cancels the reconnect grace when the peer rejoins', async () => {
    vi.useFakeTimers();
    try {
      let joinOptions;
      const acceptResponse = deferred();
      mocks.respondToIncomingCallInvite.mockReturnValue(acceptResponse.promise);
      const p2p = createP2PMock({
        join: vi.fn(async (options) => {
          joinOptions = options;
          return { roomId: 'room-1', members: ['callee-id'] };
        }),
      });
      const onReconnectStatus = vi.fn();
      const controller = createController(p2p, { onReconnectStatus });

      controller.showIncomingCallFromNotification({
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: false,
        startedAt: Date.now(),
      });
      controller.acceptIncoming();
      await flushPromises();

      joinOptions?.onAlone?.({
        members: ['callee-id'],
        memberCount: 1,
        reason: 'dropped',
      });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('reconnecting');

      joinOptions?.onMemberJoined?.({ memberId: 'caller-id' });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('connected');

      // Timers were cleared: no teardown even after the full window elapses.
      vi.advanceTimersByTime(20_000);
      expect(p2p.dispose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects instead of accepting when joining the room fails', async () => {
    const joinError = new Error('camera blocked');
    const stream = createMediaStream({ audio: true, video: true });
    mocks.getUserMedia.mockResolvedValue(stream);
    const p2p = createP2PMock({
      join: vi.fn(() => Promise.resolve(undefined)),
      error: vi.fn(() => joinError),
    });
    const controller = createController(p2p);

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-1',
        joinRoomId: 'live-room',
        callerId: 'caller-id',
        callerName: 'Caller',
        audioOnly: false,
        expiresAt: Date.now() + 60_000,
      },
    });

    controller.acceptIncoming();
    await flushPromises();

    // The caller stops ringing instead of waiting for the invite to expire.
    await vi.waitFor(() =>
      expect(mocks.respondToIncomingCallInvite).toHaveBeenCalledWith(
        expect.objectContaining({ roomId: 'room-1', responseType: 'rejected' }),
      ),
    );
    expect(mocks.respondToIncomingCallInvite).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(p2p.dispose).toHaveBeenCalled());
    expect(p2p.error).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(mocks.captureMessage).toHaveBeenCalledWith(
        '[call] accept-failed',
        expect.objectContaining({
          fingerprint: ['call-failure', 'accept-failed', 'Error'],
          tags: expect.objectContaining({ 'call.room': 'live-room' }),
          extra: expect.objectContaining({
            message: 'camera blocked',
            roomId: 'live-room',
          }),
        }),
      ),
    );
    stream
      .getTracks()
      .forEach((track) => expect(track.stop).toHaveBeenCalled());
  });

  it('listens for a response before sending the invite', async () => {
    const send = deferred();
    const join = deferred();
    mocks.sendOutgoingCallInvite.mockReturnValue(send.promise);
    const p2p = createP2PMock({ join: vi.fn(() => join.promise) });
    const controller = createController(p2p);

    const start = controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: false,
    });
    await flushPromises();
    expect(mocks.responseCallback).toBeTypeOf('function');

    const response = mocks.responseCallback?.({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      responseType: 'accepted',
      by: 'callee-id',
      respondedAt: Date.now(),
    });
    await flushPromises();
    expect(p2p.join).toHaveBeenCalled();

    send.resolve();
    await start;
    expect(mocks.publish).not.toHaveBeenCalledWith(
      'evt:call:invite:sent',
      expect.anything(),
    );

    join.resolve({ roomId: 'room-1', members: ['caller-id'] });
    await response;
    expect(mocks.ackCallResponse).toHaveBeenCalledWith(
      'room-1',
      CALL_INVITE_ID,
    );
  });

  it('rings a contact into the live room without new media or a rejoin', async () => {
    mocks.getLoggedInUserId.mockReturnValue('caller-id');
    mocks.resolveDirectConversationId.mockResolvedValue('room-ac');
    const p2p = createP2PMock({
      state: vi.fn(() => 'joined'),
      room: vi.fn(() => ({ roomId: 'room-ab' })),
    });
    const controller = createController(p2p, {
      getCallerName: () => 'Caller',
    });

    await controller.startCall({
      calleeId: 'callee-c',
      calleeName: 'C',
      audioOnly: false,
    });

    expect(mocks.getUserMedia).not.toHaveBeenCalled();
    expect(mocks.sendOutgoingCallInvite).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: 'room-ac', joinRoomId: 'room-ab' }),
    );

    const [{ callInviteId }] = mocks.sendOutgoingCallInvite.mock.calls[0];
    await mocks.responseCallback({
      callInviteId,
      roomId: 'room-ac',
      responseType: 'accepted',
      by: 'callee-c',
      respondedAt: Date.now(),
    });
    expect(mocks.ackCallResponse).toHaveBeenCalledWith('room-ac', callInviteId);
    expect(p2p.join).not.toHaveBeenCalled();
    expect(p2p.dispose).not.toHaveBeenCalled();
  });

  it('joins the invite join room when accepting an add-to-call invite', async () => {
    const p2p = createP2PMock({
      join: vi.fn().mockResolvedValue({ roomId: 'room-ab', members: [] }),
    });
    const controller = createController(p2p);

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-ac',
        joinRoomId: 'room-ab',
        callerId: 'caller-id',
        expiresAt: Date.now() + 60_000,
      },
    });
    controller.acceptIncoming();
    await flushPromises();

    expect(p2p.join).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: 'room-ab' }),
    );
    await vi.waitFor(() => {
      expect(mocks.respondToIncomingCallInvite).toHaveBeenCalledExactlyOnceWith(
        {
          callInviteId: CALL_INVITE_ID,
          roomId: 'room-ac',
          callerId: 'caller-id',
          responseType: 'accepted',
        },
      );
    });
  });

  it.each(['resolve', 'send'])(
    'keeps the live call when the invite fails to %s',
    async (step) => {
      const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
      const p2p = createP2PMock({
        state: () => 'joined',
        room: () => ({ roomId: 'live-room' }),
      });
      const onInviteOutcome = vi.fn();
      const controller = createController(p2p, { onInviteOutcome });
      const operation =
        step === 'resolve'
          ? mocks.resolveDirectConversationId
          : mocks.sendOutgoingCallInvite;
      operation.mockRejectedValueOnce(new Error('Network failed'));

      await controller.startCall({
        calleeId: 'cleo',
        calleeName: 'Cleo',
        audioOnly: false,
      });

      expect(onInviteOutcome).toHaveBeenLastCalledWith({
        call: expect.objectContaining({
          calleeName: 'Cleo',
          joinRoomId: 'live-room',
        }),
        result: 'failed',
      });
      expect(alert).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
      expect(p2p.dispose).not.toHaveBeenCalled();
    },
  );

  it('keeps a newer invite ringing when a cancelled send fails', async () => {
    const p2p = createP2PMock({
      state: () => 'joined',
      room: () => ({ roomId: 'live-room' }),
    });
    const onStateChange = vi.fn();
    const onInviteOutcome = vi.fn();
    const controller = createController(p2p, {
      onStateChange,
      onInviteOutcome,
    });
    const send = deferred();
    mocks.sendOutgoingCallInvite.mockReturnValueOnce(send.promise);
    const first = controller.startCall({
      calleeId: 'cleo',
      calleeName: 'Cleo',
      audioOnly: false,
    });
    await vi.waitFor(() =>
      expect(mocks.sendOutgoingCallInvite).toHaveBeenCalledOnce(),
    );
    controller.cancelOutgoing();

    crypto.randomUUID.mockReturnValue('new-invite');
    await controller.startCall({
      calleeId: 'alice',
      calleeName: 'Alice',
      audioOnly: false,
    });
    send.reject(new Error('Network failed'));
    await first;

    expect(onStateChange).toHaveBeenLastCalledWith({
      direction: 'outgoing',
      call: expect.objectContaining({ callInviteId: 'new-invite' }),
    });
    expect(onInviteOutcome).toHaveBeenLastCalledWith(null);
    await mocks.responseCallback({
      callInviteId: 'new-invite',
      roomId: 'room-1',
      responseType: 'accepted',
    });
    expect(mocks.ackCallResponse).toHaveBeenCalledWith('room-1', 'new-invite');
  });

  it('does not send an invite if the caller hangs up while resolving it', async () => {
    const controller = createController(
      createP2PMock({
        state: () => 'joined',
        room: () => ({ roomId: 'live-room' }),
      }),
    );
    const room = deferred();
    mocks.resolveDirectConversationId.mockReturnValueOnce(room.promise);
    const call = controller.startCall({
      calleeId: 'cleo',
      calleeName: 'Cleo',
      audioOnly: false,
    });
    controller.hangUp();
    room.resolve('conversation-room');
    await call;

    expect(mocks.sendOutgoingCallInvite).not.toHaveBeenCalled();
  });

  it('keeps the mailbox invite when its notification copy arrives later', async () => {
    const p2p = createP2PMock({ join: vi.fn(() => new Promise(() => {})) });
    const controller = createController(p2p);

    controller.init();
    mocks.incomingCallback?.({
      type: 'invite',
      invite: {
        callInviteId: CALL_INVITE_ID,
        roomId: 'room-ac',
        joinRoomId: 'room-ab',
        callerId: 'caller-id',
        expiresAt: Date.now() + 60_000,
      },
    });
    controller.showIncomingCallFromNotification({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-ac',
      callerId: 'caller-id',
    });
    controller.acceptIncoming();
    await flushPromises();

    expect(p2p.join).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: 'room-ab' }),
    );
  });

  it('publishes declined when the callee rejects', async () => {
    mocks.getLoggedInUserId.mockReturnValue('caller-id');
    const onInviteOutcome = vi.fn();
    const controller = createController(createP2PMock({ join: vi.fn() }), {
      getCallerName: () => 'Caller',
      onInviteOutcome,
    });

    await controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: false,
    });
    await mocks.responseCallback?.({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      responseType: 'rejected',
      by: 'callee-id',
      respondedAt: Date.now(),
    });

    expect(mocks.publish).toHaveBeenCalledWith(
      'evt:call:invite:declined',
      expect.objectContaining({ roomId: 'room-1', callerId: 'caller-id' }),
    );
    expect(onInviteOutcome).toHaveBeenLastCalledWith({
      call: expect.objectContaining({ calleeId: 'callee-id' }),
      result: 'declined',
    });
  });

  it('publishes busy when the callee is already in a call', async () => {
    mocks.getLoggedInUserId.mockReturnValue('caller-id');
    const controller = createController(createP2PMock({ join: vi.fn() }), {
      getCallerName: () => 'Caller',
    });

    await controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: false,
    });
    await mocks.responseCallback?.({
      callInviteId: CALL_INVITE_ID,
      roomId: 'room-1',
      responseType: 'busy',
      by: 'callee-id',
      respondedAt: Date.now(),
    });

    expect(mocks.publish).toHaveBeenCalledWith(
      'evt:call:invite:busy',
      expect.objectContaining({ roomId: 'room-1', callerId: 'caller-id' }),
    );
  });

  it.each(['hangUp', 'cleanup'])(
    'publishes a completed call when %s ends the connection',
    async (endMethod) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-16T12:00:00Z'));
      try {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        mocks.getLoggedInUserId.mockReturnValue('caller-id');
        let joinOptions;
        const p2p = createP2PMock({
          join: vi.fn(async (options) => {
            joinOptions = options;
            return { roomId: 'room-1', members: ['caller-id'] };
          }),
        });
        const controller = createController(p2p, {
          getCallerName: () => 'Caller',
        });

        await controller.startCall({
          calleeId: 'callee-id',
          calleeName: 'Callee',
          audioOnly: true,
        });
        await mocks.responseCallback?.({
          callInviteId: CALL_INVITE_ID,
          roomId: 'room-1',
          responseType: 'accepted',
          by: 'callee-id',
          respondedAt: Date.now(),
        });

        joinOptions.onPeerConnection({ memberId: 'callee-id:aaaa1111' });
        vi.advanceTimersByTime(83_000);
        controller[endMethod]();

        expect(mocks.publish).toHaveBeenCalledWith(
          'evt:call:session:completed',
          expect.objectContaining({
            roomId: 'room-1',
            audioOnly: true,
            durationSeconds: 83,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('publishes unanswered when the caller cancels while ringing', async () => {
    mocks.getLoggedInUserId.mockReturnValue('caller-id');
    const controller = createController(createP2PMock({ join: vi.fn() }), {
      getCallerName: () => 'Caller',
    });

    await controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: false,
    });
    controller.cancelOutgoing();

    expect(mocks.publish).toHaveBeenCalledWith(
      'evt:call:invite:unanswered',
      expect.objectContaining({ roomId: 'room-1', callerId: 'caller-id' }),
    );
  });

  it('does not send the invite when caller media permission fails', async () => {
    mocks.getUserMedia.mockRejectedValue(new Error('camera blocked'));
    const p2p = createP2PMock({ join: vi.fn() });
    const controller = createController(p2p, { getCallerName: () => 'Caller' });

    await controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: false,
    });

    expect(mocks.sendOutgoingCallInvite).not.toHaveBeenCalled();
    expect(mocks.onCalleeResponse).not.toHaveBeenCalled();
    expect(p2p.join).not.toHaveBeenCalled();
  });

  it('reports caller media failure as a call failure grouped by error name', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    mocks.getUserMedia.mockRejectedValue(
      Object.assign(new Error('Permission denied'), {
        name: 'NotAllowedError',
      }),
    );
    const controller = createController(createP2PMock(), {
      getCallerName: () => 'Caller',
    });

    await controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: true,
    });

    expect(mocks.captureMessage).toHaveBeenCalledWith(
      '[call] caller-media-failed',
      expect.objectContaining({
        fingerprint: ['call-failure', 'caller-media-failed', 'NotAllowedError'],
        tags: {
          'call.failure': 'caller-media-failed',
          'call.failure.sub': 'NotAllowedError',
        },
        extra: expect.objectContaining({
          errorName: 'NotAllowedError',
          message: 'Permission denied',
          audioOnly: true,
          permissions: { camera: 'unsupported', microphone: 'unsupported' },
          msSinceLoad: expect.any(Number),
          mediaRejectedAfterMs: expect.any(Number),
        }),
      }),
    );
    // No reload: it never clears a NotAllowedError. Unknown permission
    // state could be a denial, so the message covers both fixes.
    expect(alert).toHaveBeenCalledWith(
      expect.stringMatching(/browser settings.*fully close HangVidU/),
    );
  });

  it('tells the user to allow access when media permission is denied', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    // beforeEach replaces navigator, so this doesn't leak.
    navigator.permissions = { query: async () => ({ state: 'denied' }) };
    mocks.getUserMedia.mockRejectedValue(
      Object.assign(new Error('Permission denied'), {
        name: 'NotAllowedError',
      }),
    );
    const controller = createController(createP2PMock(), {
      getCallerName: () => 'Caller',
    });

    await controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: true,
    });

    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining('Allow it in your browser settings'),
    );
  });

  it.each([true, false])(
    'considers denied camera permission only when video is requested (audioOnly=%s)',
    async (audioOnly) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
      navigator.permissions = {
        query: async ({ name }) => ({
          state: name === 'camera' ? 'denied' : 'prompt',
        }),
      };
      mocks.getUserMedia.mockRejectedValue(
        Object.assign(new Error('Permission denied'), {
          name: 'NotAllowedError',
        }),
      );
      const controller = createController(createP2PMock(), {
        getCallerName: () => 'Caller',
      });

      await controller.startCall({
        calleeId: 'callee-id',
        calleeName: 'Callee',
        audioOnly,
      });

      expect(alert).toHaveBeenCalledWith(
        expect.stringContaining(
          audioOnly
            ? 'Fully close HangVidU'
            : 'Allow it in your browser settings',
        ),
      );
    },
  );

  it('stops stale caller media when cleanup wins the permission race', async () => {
    const media = deferred();
    const stop = vi.fn();
    mocks.getUserMedia.mockReturnValue(media.promise);
    const p2p = createP2PMock({ join: vi.fn() });
    const controller = createController(p2p, { getCallerName: () => 'Caller' });

    const start = controller.startCall({
      calleeId: 'callee-id',
      calleeName: 'Callee',
      audioOnly: false,
    });
    await flushPromises();

    controller.cleanup();
    media.resolve({ getTracks: () => [{ stop }] });
    await start;

    expect(stop).toHaveBeenCalledOnce();
    expect(mocks.sendOutgoingCallInvite).not.toHaveBeenCalled();
    expect(mocks.onCalleeResponse).not.toHaveBeenCalled();
  });

  it('tracks per-member connection status across a 3-way mesh call and prunes on leave', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const peerB = 'bob-uid:bbbb1111-2222-3333-4444-555555555555';
    const peerC = 'carol-uid:cccc9999-2222-3333-4444-555555555555';
    const activePeerConnections = new Map();
    const room = {
      roomId: 'room-1',
      members: ['callee-id:call-invite-1', peerB, peerC],
      peerConnections: () => activePeerConnections,
    };
    const p2p = createP2PMock({
      join: vi.fn(async () => room),
      room: vi.fn(() => room),
      members: vi.fn(() => room.members),
      state: vi.fn(() => 'joined'),
    });
    const onReconnectStatus = vi.fn();
    let latestStatuses = new Map();
    const onMemberConnectionStatuses = vi.fn((statuses) => {
      latestStatuses = statuses;
    });
    const controller = createController(p2p, {
      onReconnectStatus,
      onMemberConnectionStatuses,
    });

    await controller.joinRoomLink(
      'room-1',
      'callee-id',
      createMediaStream({ audio: true, video: true }),
    );
    const options = p2p.join.mock.calls[0][0];

    options.onMemberJoined({ memberId: peerB });
    options.onMemberJoined({ memberId: peerC });
    expect(latestStatuses).toEqual(
      new Map([
        [peerB, 'connecting'],
        [peerC, 'connecting'],
      ]),
    );

    // Muted stream from initial SDP negotiation keeps peer B in connecting.
    options.onMemberStream({
      memberId: peerB,
      stream: {
        getTracks: () => [{ readyState: 'live', enabled: true, muted: true }],
      },
    });
    expect(latestStatuses.get(peerB)).toBe('connecting');

    // Peer B reaches connected via onPeerConnection (no data channel needed).
    activePeerConnections.set(peerB, {});
    options.onPeerConnection({ memberId: peerB });
    expect(latestStatuses.get(peerB)).toBe('connected');

    // Peer C fails initial connect: only C is marked failed, room stays up.
    options.onError({
      memberId: peerC,
      error: Object.assign(new Error('Peer.start: connection timed out'), {
        code: P2P_ERROR_CODES.CONNECTION_TIMEOUT,
      }),
    });
    expect(latestStatuses).toEqual(
      new Map([
        [peerB, 'connected'],
        [peerC, 'failed'],
      ]),
    );
    expect(onReconnectStatus).not.toHaveBeenCalledWith('connect-failed');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        code: P2P_ERROR_CODES.CONNECTION_TIMEOUT,
        leg: 'cccc9999',
        roomId: 'room-1',
      }),
      '[call] connection failed',
    );
    expect(log).toHaveBeenCalledWith('[call] room error', {
      message: 'Peer.start: connection timed out',
      code: P2P_ERROR_CODES.CONNECTION_TIMEOUT,
      leg: 'cccc9999',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('carol-uid');
    expect(JSON.stringify(log.mock.calls)).not.toContain('carol-uid');

    // Failed peer C later leaves presence without memberLeft firing:
    // onMembersChanged prunes C's stale status.
    options.onMembersChanged({
      members: ['callee-id:call-invite-1', peerB],
    });
    expect(latestStatuses).toEqual(new Map([[peerB, 'connected']]));

    // Peer B explicitly leaves via onMemberLeft.
    options.onMemberLeft({ memberId: peerB });
    expect(latestStatuses).toEqual(new Map());

    // Hang up resets cleanly.
    options.onMemberJoined({ memberId: peerB });
    expect(latestStatuses.get(peerB)).toBe('connecting');
    controller.hangUp();
    expect(latestStatuses).toEqual(new Map());
  });

  it('clears a pending connect-failed exit when a peer connects without a data channel and hashes opaque leg IDs', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const p2p = createP2PMock({
        join: vi.fn(async () => ({ roomId: 'room-1', members: ['callee-id'] })),
      });
      const onReconnectStatus = vi.fn();
      let latestStatuses = new Map();
      const controller = createController(p2p, {
        onReconnectStatus,
        onMemberConnectionStatuses: (statuses) => {
          latestStatuses = statuses;
        },
      });

      await controller.joinRoomLink(
        'room-1',
        'callee-id',
        createMediaStream({ audio: true, video: true }),
      );
      const options = p2p.join.mock.calls[0][0];

      options.onError({
        memberId: 'opaque-peer-secret',
        error: Object.assign(new Error('Peer.start: connection timed out'), {
          code: P2P_ERROR_CODES.CONNECTION_TIMEOUT,
        }),
      });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('connect-failed');
      const warnDetail = warn.mock.calls.at(-1)[0];
      expect(warnDetail.leg).toMatch(/^[0-9a-f]{8}$/);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(
        'opaque-peer-secret',
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain(
        'opaque-peer-secret',
      );

      // A peer connects before the 4s connect-failed timer expires.
      options.onPeerConnection({ memberId: 'other-uid:deadbeef-0000' });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('connected');
      expect(latestStatuses.get('other-uid:deadbeef-0000')).toBe('connected');

      vi.advanceTimersByTime(5_000);
      expect(p2p.dispose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks uncoded remote setup errors failed and waits for other connecting legs before ending the call', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const peerB = 'bob-uid:bbbb1111-0000';
      const peerC = 'carol-uid:cccc2222-0000';
      const room = {
        roomId: 'room-1',
        members: ['callee-id:call-invite-1', peerB, peerC],
        peerConnections: () => new Map(),
      };
      const p2p = createP2PMock({
        join: vi.fn(async () => room),
        room: vi.fn(() => room),
        members: vi.fn(() => room.members),
        state: vi.fn(() => 'joined'),
      });
      const onReconnectStatus = vi.fn();
      let latestStatuses = new Map();
      const controller = createController(p2p, {
        onReconnectStatus,
        onMemberConnectionStatuses: (statuses) => {
          latestStatuses = statuses;
        },
      });

      await controller.joinRoomLink(
        'room-1',
        'callee-id',
        createMediaStream({ audio: true, video: true }),
      );
      const options = p2p.join.mock.calls[0][0];

      options.onMemberJoined({ memberId: peerB });
      options.onMemberJoined({ memberId: peerC });

      // Teardown errors do not mark a member failed.
      options.onError({
        memberId: peerB,
        error: Object.assign(new Error('aborted'), {
          code: P2P_ERROR_CODES.ABORTED,
        }),
      });
      expect(latestStatuses.get(peerB)).toBe('connecting');

      // An uncoded terminal setup error (e.g. rejected SDP offer) marks peer B
      // failed rather than leaving its tile stuck on Connecting….
      options.onError({
        memberId: peerB,
        error: new Error('Failed to set remote offer sdp'),
      });
      expect(latestStatuses.get(peerB)).toBe('failed');
      expect(onReconnectStatus).not.toHaveBeenCalledWith('connect-failed');

      // Reset B to connecting, then fail C with a coded timeout while B is still
      // within its own setup window: do not start room-wide teardown yet.
      options.onMemberJoined({ memberId: peerB });
      options.onError({
        memberId: peerC,
        error: Object.assign(new Error('connection failed'), {
          code: P2P_ERROR_CODES.CONNECTION_FAILED,
        }),
      });
      expect(latestStatuses).toEqual(
        new Map([
          [peerB, 'connecting'],
          [peerC, 'failed'],
        ]),
      );
      expect(onReconnectStatus).not.toHaveBeenCalledWith('connect-failed');
      vi.advanceTimersByTime(5_000);
      expect(p2p.dispose).not.toHaveBeenCalled();

      // Once the last remaining connecting leg also fails, room-wide failure starts.
      options.onError({
        memberId: peerB,
        error: Object.assign(new Error('connection timed out'), {
          code: P2P_ERROR_CODES.CONNECTION_TIMEOUT,
        }),
      });
      expect(onReconnectStatus).toHaveBeenLastCalledWith('connect-failed');
      vi.advanceTimersByTime(4_000);
      expect(p2p.dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
