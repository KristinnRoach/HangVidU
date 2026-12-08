import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { Show, createEffect, createSignal } from 'solid-js';
import { render, cleanup } from '@solidjs/testing-library';
import { whenAppReloadAllowed } from '../../shared/app-reload/index.js';
import { CallHandshakeProvider, useCallHandshake } from './call-handshake';
import { createCallMedia } from './call-media';

const mocks = vi.hoisted(() => ({
  init: vi.fn(),
  cleanup: vi.fn(),
  showIncomingCallFromNotification: vi.fn(),
  acceptIncoming: vi.fn(),
  publish: vi.fn(),
  subscribe: vi.fn(),
  subscriptions: new Map(),
  user: () => null,
  p2pState: () => 'idle',
  members: () => [],
  controllerOptions: undefined,
  disposeMedia: vi.fn(),
}));

vi.mock('./call-media', async () => {
  const { onCleanup } = await import('solid-js');
  return {
    createCallMedia: vi.fn(() => {
      onCleanup(mocks.disposeMedia);
      return {};
    }),
  };
});

vi.mock('./call-handshake-controller.js', () => ({
  CallHandshakeController: vi.fn(function (options) {
    mocks.controllerOptions = options;
    return {
      init: mocks.init,
      cleanup: mocks.cleanup,
      showIncomingCallFromNotification: mocks.showIncomingCallFromNotification,
      exitActiveRoom: vi.fn(),
      cancelOutgoing: vi.fn(),
      acceptIncoming: mocks.acceptIncoming,
      declineIncoming: vi.fn(),
    };
  }),
}));
vi.mock('../../shared/p2p-context.js', () => ({
  useP2PContext: () => ({
    state: (...args) => mocks.p2pState(...args),
    members: () => mocks.members(),
  }),
}));
vi.mock('@realtime', () => ({
  createRoomSignaling: vi.fn(),
  onRoomMembershipLost: vi.fn(() => () => {}),
}));
vi.mock('@auth', () => ({
  getAuthProviderProfileSeed: vi.fn(() => null),
  getAuthState: vi.fn(() => ({ isLoggedIn: false })),
  getLoggedInUserToken: vi.fn(() => null),
  useAuth: () => ({
    user: (...args) => mocks.user(...args),
    isAuthInitialized: () => mocks.authInitialized?.() ?? false,
    isLoggedIn: () => Boolean(mocks.user()),
    isLoggingIn: () => false,
  }),
}));
vi.mock('@shared/events/index.js', () => ({
  publish: (...args) => mocks.publish(...args),
  subscribe: mocks.subscribe,
}));

describe('CallHandshakeProvider', () => {
  it('guards browser reload only during a call and preserves it when reload is cancelled', () => {
    const [state, setState] = createSignal('idle');
    mocks.p2pState = state;
    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    mocks.controllerOptions.onStateChange({
      direction: 'incoming',
      call: { roomId: 'room-1' },
    });
    expect(unload()).toBe(false);
    setState('joined');
    expect(document.documentElement.hasAttribute('data-call-active')).toBe(
      true,
    );
    mocks.cleanup.mockClear();
    expect(unload()).toBe(true);
    expect(mocks.cleanup).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));
    expect(mocks.cleanup).toHaveBeenCalledOnce();
    setState('idle');
    expect(unload()).toBe(false);
    expect(document.documentElement.hasAttribute('data-call-active')).toBe(
      false,
    );
  });
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.subscriptions.clear();
    mocks.subscribe.mockImplementation((name, handler) => {
      mocks.subscriptions.set(name, handler);
      return vi.fn();
    });
    mocks.publish.mockImplementation((name, payload) => {
      mocks.subscriptions.get(name)?.(payload);
    });
    mocks.user = () => null;
    mocks.p2pState = () => 'idle';
    mocks.controllerOptions = undefined;
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => cleanup());

  it('keeps call media across call view remounts and releases it when the call ends', () => {
    const [state, setState] = createSignal('joining');
    const [viewShown, setViewShown] = createSignal(true);
    mocks.p2pState = state;
    const seen = [];
    function CallView() {
      seen.push(useCallHandshake().media());
      return null;
    }
    render(() => (
      <CallHandshakeProvider>
        <Show when={viewShown()}>
          <CallView />
        </Show>
      </CallHandshakeProvider>
    ));
    expect(seen).toEqual([undefined]);

    setState('joined');
    setViewShown(false);
    setViewShown(true);
    setState('error');
    setViewShown(false);
    setViewShown(true);
    expect(createCallMedia).toHaveBeenCalledOnce();
    expect(seen[1]).toBeDefined();
    expect(seen[2]).toBe(seen[1]);
    expect(mocks.disposeMedia).not.toHaveBeenCalled();

    setState('idle');
    expect(mocks.disposeMedia).toHaveBeenCalledOnce();
  });

  it('releases call media when the provider unmounts mid-call', () => {
    mocks.p2pState = () => 'joined';
    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);
    expect(createCallMedia).toHaveBeenCalledOnce();
    cleanup();
    expect(mocks.disposeMedia).toHaveBeenCalledOnce();
  });

  it('holds app reloads from an incoming invite through call teardown', async () => {
    const allowed = vi.fn();

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);
    mocks.controllerOptions?.onStateChange({
      direction: 'incoming',
      call: { roomId: 'room-1' },
    });

    void whenAppReloadAllowed().then(allowed);
    await Promise.resolve();
    expect(allowed).not.toHaveBeenCalled();

    mocks.controllerOptions?.onStateChange(null);
    await vi.waitFor(() => expect(allowed).toHaveBeenCalledOnce());
  });

  it('holds app reloads while a P2P call is active', async () => {
    const [p2pState, setP2pState] = createSignal('connected');
    mocks.p2pState = p2pState;
    const allowed = vi.fn();

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);
    void whenAppReloadAllowed().then(allowed);
    await Promise.resolve();
    expect(allowed).not.toHaveBeenCalled();

    setP2pState('idle');
    await vi.waitFor(() => expect(allowed).toHaveBeenCalledOnce());
  });

  it('disables calling contacts the active call cannot add', () => {
    const [members, setMembers] = createSignal(['me:1', 'b:1']);
    mocks.p2pState = () => 'joined';
    mocks.members = members;
    let handshake;
    render(() => (
      <CallHandshakeProvider>
        {(() => {
          handshake = useCallHandshake();
          return null;
        })()}
      </CallHandshakeProvider>
    ));

    expect(handshake.isCallDisabled('b')).toBe(true);
    expect(handshake.isCallDisabled('c')).toBe(false);

    mocks.controllerOptions.onStateChange({
      direction: 'outgoing',
      call: { calleeId: 'c', joinRoomId: 'room' },
    });
    expect(handshake.isCallDisabled('d')).toBe(true);
    mocks.controllerOptions.onStateChange(null);

    setMembers(['me:1', 'b:1', 'c:1', 'd:1']);
    expect(handshake.isCallDisabled('e')).toBe(true);

    mocks.p2pState = () => 'idle';
    mocks.members = () => [];
  });

  it('attaches the incoming-call listener when auth becomes authenticated after mount', async () => {
    const [user, setUser] = createSignal(null);
    mocks.user = user;

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);

    // Logged out at mount: no listener attached.
    expect(mocks.init).not.toHaveBeenCalled();

    // Login completes after mount -> listener (re)attaches.
    setUser({ uid: 'u1' });
    expect(mocks.init).toHaveBeenCalledTimes(1);
  });

  it('does not re-attach or clean up when reactive state read inside the controller changes', async () => {
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    // init()/cleanup() read reactive p2p room state in the real controller.
    // Simulate that read; the effect must stay keyed on the uid only, so a
    // p2p state change (e.g. joining a room) must NOT re-run init and tear
    // the call down.
    const [p2pState, setP2pState] = createSignal('idle');
    mocks.init.mockImplementation(() => {
      p2pState();
    });

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);
    expect(mocks.init).toHaveBeenCalledTimes(1);
    expect(mocks.cleanup).not.toHaveBeenCalled();

    setP2pState('connected');
    expect(mocks.init).toHaveBeenCalledTimes(1);
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });

  it('uses the app bus incoming-call notification event after auth is ready', async () => {
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);

    const handler = mocks.subscriptions.get('evt:call:notification:opened');
    handler?.({
      callInviteId: 'call-invite-1',
      roomId: 'room-1',
      callerId: 'caller-1',
      callerName: 'Caller',
      accept: true,
    });

    expect(mocks.showIncomingCallFromNotification).toHaveBeenCalledWith({
      callInviteId: 'call-invite-1',
      roomId: 'room-1',
      callerId: 'caller-1',
      callerName: 'Caller',
      audioOnly: false,
      startedAt: undefined,
    });
  });

  it('logs missing correlation data without surfacing the notification', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);

    const handler = mocks.subscriptions.get('evt:call:notification:opened');
    handler?.({
      roomId: 'room-1',
      callerId: 'caller-1',
    });

    expect(mocks.showIncomingCallFromNotification).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[call] ignored invalid incoming-call notification',
      { source: 'event', missing: ['callInviteId'] },
    );
  });

  it('keeps a missing notification URL timestamp undefined', async () => {
    window.history.replaceState(
      null,
      '',
      '/?call=1&conversationId=room-1&callInviteId=call-invite-1&callerId=caller-1',
    );
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);

    expect(mocks.showIncomingCallFromNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        callInviteId: 'call-invite-1',
        roomId: 'room-1',
        callerId: 'caller-1',
        startedAt: undefined,
      }),
    );
    expect(mocks.acceptIncoming).not.toHaveBeenCalled();
  });

  it('auto-accepts a cold-start ?accept=1 launch after init without flashing the incoming dialog', () => {
    window.history.replaceState(
      null,
      '',
      '/?call=1&conversationId=room-1&callInviteId=call-invite-1&callerId=caller-1&callerName=Caller&accept=1',
    );
    const [user, setUser] = createSignal(null);
    mocks.user = user;

    const callOrder = [];
    const seenIncomingCalls = [];
    mocks.init.mockImplementation(() => {
      callOrder.push('init');
    });
    mocks.showIncomingCallFromNotification.mockImplementation((details) => {
      callOrder.push('show');
      mocks.controllerOptions.onStateChange({
        direction: 'incoming',
        call: { ...details },
      });
    });
    mocks.acceptIncoming.mockImplementation(() => {
      callOrder.push('accept');
      mocks.controllerOptions.onStateChange({
        direction: 'accepting',
        call: { callInviteId: 'call-invite-1', roomId: 'room-1' },
      });
    });

    let answeringOnLoad;
    function IncomingObserver() {
      const handshake = useCallHandshake();
      answeringOnLoad = handshake.answeringOnLoad;
      createEffect(() => {
        const incoming = handshake.incomingCall();
        if (incoming) seenIncomingCalls.push(incoming);
      });
      return null;
    }

    render(() => (
      <CallHandshakeProvider>
        <IncomingObserver />
      </CallHandshakeProvider>
    ));

    // accept=1 is stripped from the URL on mount so a reload won't re-accept.
    expect(
      new URLSearchParams(window.location.search).get('accept'),
    ).toBeNull();
    expect(mocks.acceptIncoming).not.toHaveBeenCalled();
    expect(answeringOnLoad()).toBe(true);

    setUser({ uid: 'u1' });

    expect(callOrder).toEqual(['init', 'show', 'accept']);
    expect(seenIncomingCalls).toEqual([]);
    // Still joining: the app keeps its loading spinner instead of its UI.
    expect(answeringOnLoad()).toBe(true);

    // The acceptance failed: show the normal UI.
    mocks.controllerOptions.onStateChange(null);
    expect(answeringOnLoad()).toBe(false);
  });

  // Installed Ringer apps build this exact link; see src/push/ringer-links.test.ts.
  // The link has no call mode, so it answers the live invite, not its own copy.
  it('answers the live invite from the Ringer answer link', () => {
    window.history.replaceState(
      null,
      '',
      '/?call=1&conversationId=room-1&callInviteId=invite-1&joinRoomId=join-1&callerId=kid-uid&callerName=Kid%20Name&timestamp=1700000000000&accept=1&ringer=1',
    );
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);

    expect(mocks.showIncomingCallFromNotification).not.toHaveBeenCalled();
    expect(mocks.acceptIncoming).not.toHaveBeenCalled();

    mocks.controllerOptions.onStateChange({
      direction: 'incoming',
      call: { callInviteId: 'invite-1', roomId: 'room-1', audioOnly: true },
    });
    expect(mocks.acceptIncoming).toHaveBeenCalledTimes(1);
  });

  it('answers the live invite when the Ringer opens the running app', () => {
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    render(() => <CallHandshakeProvider>{null}</CallHandshakeProvider>);

    mocks.subscriptions.get('evt:call:notification:opened')?.({
      callInviteId: 'invite-1',
      roomId: 'room-1',
      callerId: 'kid-uid',
      accept: true,
      fromRinger: true,
    });
    expect(mocks.showIncomingCallFromNotification).not.toHaveBeenCalled();
    expect(mocks.acceptIncoming).not.toHaveBeenCalled();

    mocks.controllerOptions.onStateChange({
      direction: 'incoming',
      call: { callInviteId: 'invite-1', roomId: 'room-1', audioOnly: true },
    });
    expect(mocks.acceptIncoming).toHaveBeenCalledTimes(1);
  });

  it('stops waiting to answer when the app loads signed out', () => {
    window.history.replaceState(
      null,
      '',
      '/?call=1&conversationId=room-1&callInviteId=call-invite-1&callerId=caller-1&accept=1',
    );
    mocks.user = () => null;
    const [authInitialized, setAuthInitialized] = createSignal(false);
    mocks.authInitialized = authInitialized;

    let answeringOnLoad;
    function Observer() {
      answeringOnLoad = useCallHandshake().answeringOnLoad;
      return null;
    }
    render(() => (
      <CallHandshakeProvider>
        <Observer />
      </CallHandshakeProvider>
    ));

    expect(answeringOnLoad()).toBe(true);
    setAuthInitialized(true);
    expect(answeringOnLoad()).toBe(false);
    mocks.authInitialized = undefined;
  });

  it('auto-accepts evt:call:notification:opened with accept=true without flashing the incoming dialog', () => {
    const [user] = createSignal({ uid: 'u1' });
    mocks.user = user;

    const seenIncomingCalls = [];
    mocks.showIncomingCallFromNotification.mockImplementation((details) => {
      mocks.controllerOptions.onStateChange({
        direction: 'incoming',
        call: { ...details },
      });
    });
    mocks.acceptIncoming.mockImplementation(() => {
      mocks.controllerOptions.onStateChange({
        direction: 'accepting',
        call: { callInviteId: 'call-invite-2', roomId: 'room-2' },
      });
    });

    function IncomingObserver() {
      const handshake = useCallHandshake();
      createEffect(() => {
        const incoming = handshake.incomingCall();
        if (incoming) seenIncomingCalls.push(incoming);
      });
      return null;
    }

    render(() => (
      <CallHandshakeProvider>
        <IncomingObserver />
      </CallHandshakeProvider>
    ));

    const handler = mocks.subscriptions.get('evt:call:notification:opened');
    handler?.({
      callInviteId: 'call-invite-2',
      roomId: 'room-2',
      callerId: 'caller-2',
      callerName: 'Caller',
      accept: true,
    });

    expect(mocks.acceptIncoming).toHaveBeenCalledTimes(1);
    expect(seenIncomingCalls).toEqual([]);
  });
});
