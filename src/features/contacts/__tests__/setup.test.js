import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => {
  const handlers = new Map();
  const register = (eventName, handler, options = {}) => {
    handlers.set(eventName, handler);
    const unsubscribe = () => handlers.delete(eventName);
    if (options.signal) {
      if (options.signal.aborted) unsubscribe();
      else
        options.signal.addEventListener('abort', unsubscribe, { once: true });
    }
    return unsubscribe;
  };
  return {
    handlers,
    wakeCallbacks: new Set(),
    subscribe: vi.fn(register),
    subscribeToWakeSignals: vi.fn((cb) => {
      mocks.wakeCallbacks.add(cb);
      return () => mocks.wakeCallbacks.delete(cb);
    }),
    captureReferral: vi.fn(() => Promise.resolve()),
    processReferral: vi.fn(() => Promise.resolve()),
    setupInviteListener: vi.fn(() => undefined),
    hydrateContacts: vi.fn(() => Promise.resolve()),
    resetContacts: vi.fn(),
  };
});

vi.mock('../../../shared/events/index.js', () => ({
  subscribe: mocks.subscribe,
}));
vi.mock('@realtime', () => ({
  subscribeToWakeSignals: mocks.subscribeToWakeSignals,
}));
vi.mock('../referrals/referral-handler.js', () => ({
  captureReferral: mocks.captureReferral,
  processReferral: mocks.processReferral,
  hasPendingReferral: () => false,
}));
vi.mock('../invites/invite-listener.js', () => ({
  setupInviteListener: mocks.setupInviteListener,
}));
vi.mock('../../../stores/contacts-store.js', () => ({
  hydrateContacts: mocks.hydrateContacts,
  resetContacts: mocks.resetContacts,
}));
vi.mock('../components/AddContactButton.js', () => ({
  AddContactButton: () => null,
}));

describe('contacts setup', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.handlers.clear();
    mocks.wakeCallbacks.clear();
    mocks.captureReferral.mockResolvedValue();
    mocks.hydrateContacts.mockResolvedValue();
    mocks.setupInviteListener.mockReturnValue(undefined);
  });

  it('captures referral and hydrates on boot', async () => {
    const { setup } = await import('../index');
    await setup();
    expect(mocks.captureReferral).toHaveBeenCalled();
    expect(mocks.hydrateContacts).toHaveBeenCalled();
  });

  it('keeps setup recoverable when anonymous boot work fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.captureReferral.mockRejectedValue(new Error('capture failed'));
    mocks.hydrateContacts.mockRejectedValue(new Error('hydrate failed'));

    try {
      const { setup } = await import('../index');
      const teardown = await setup();

      expect(typeof teardown).toBe('function');
      expect(mocks.captureReferral).toHaveBeenCalled();
      expect(mocks.hydrateContacts).toHaveBeenCalled();
      expect(mocks.handlers.has('evt:auth:session:logged-in')).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('hydrates contacts when auth becomes ready as guest', async () => {
    const { setup } = await import('../index');
    await setup();
    mocks.hydrateContacts.mockClear();

    await mocks.handlers.get('evt:auth:session:ready')({
      state: { isLoggedIn: false },
    });

    expect(mocks.hydrateContacts).toHaveBeenCalledTimes(1);
  });

  it('skips ready hydration when logged in because login handler hydrates once', async () => {
    const { setup } = await import('../index');
    await setup();
    mocks.hydrateContacts.mockClear();

    await mocks.handlers.get('evt:auth:session:ready')({
      state: { isLoggedIn: true },
    });

    expect(mocks.hydrateContacts).not.toHaveBeenCalled();
  });

  it('starts invite listener immediately without waiting for contacts hydration', async () => {
    let resolveHydrate;
    const { setup } = await import('../index');
    await setup();
    mocks.hydrateContacts.mockClear();
    mocks.hydrateContacts.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHydrate = resolve;
        }),
    );

    const login = mocks.handlers.get('evt:auth:session:logged-in')();
    expect(mocks.setupInviteListener).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(mocks.hydrateContacts).toHaveBeenCalledTimes(1);
    });
    resolveHydrate();
    await login;
    expect(mocks.processReferral).toHaveBeenCalled();
  });

  it('retries contacts hydration on wake after login and unsubscribes on logout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { setup } = await import('../index');
      await setup();
      mocks.hydrateContacts.mockClear();
      mocks.hydrateContacts
        .mockRejectedValueOnce(new Error('signal timed out'))
        .mockResolvedValueOnce();

      await mocks.handlers.get('evt:auth:session:logged-in')();
      expect(mocks.hydrateContacts).toHaveBeenCalledTimes(1);
      expect(mocks.wakeCallbacks.size).toBe(1);

      for (const cb of mocks.wakeCallbacks) cb();
      expect(mocks.hydrateContacts).toHaveBeenCalledTimes(2);

      await mocks.handlers.get('evt:auth:session:logged-out')();
      expect(mocks.wakeCallbacks.size).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('tears down the invite listener and resets contacts on logout', async () => {
    const inviteCleanup = vi.fn();
    mocks.setupInviteListener.mockReturnValue(inviteCleanup);
    const { setup } = await import('../index');
    await setup();

    await mocks.handlers.get('evt:auth:session:logged-in')();
    await mocks.handlers.get('evt:auth:session:logged-out')();

    expect(inviteCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.resetContacts).toHaveBeenCalled();
  });

  it('replaces the invite listener cleanup on each login', async () => {
    const firstCleanup = vi.fn();
    const secondCleanup = vi.fn();
    mocks.setupInviteListener
      .mockReturnValueOnce(firstCleanup)
      .mockReturnValueOnce(secondCleanup);
    const { setup } = await import('../index');
    await setup();

    await mocks.handlers.get('evt:auth:session:logged-in')();
    await mocks.handlers.get('evt:auth:session:logged-in')();

    // Second login tears down the first scope's listener, not the new one.
    expect(firstCleanup).toHaveBeenCalledTimes(1);
    expect(secondCleanup).not.toHaveBeenCalled();
  });

  it('cleans up invite listener and skips stale hydrate on logout', async () => {
    let finishReferral;
    const inviteCleanup = vi.fn();
    mocks.setupInviteListener.mockReturnValue(inviteCleanup);
    mocks.processReferral.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishReferral = resolve;
        }),
    );
    const { setup } = await import('../index');
    await setup();
    mocks.hydrateContacts.mockClear();

    const login = mocks.handlers.get('evt:auth:session:logged-in')();
    await Promise.resolve();
    await mocks.handlers.get('evt:auth:session:logged-out')();
    finishReferral();
    await login;

    expect(inviteCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.hydrateContacts).not.toHaveBeenCalled();
    expect(mocks.wakeCallbacks.size).toBe(0);
  });

  it('cleans up invite listener and skips stale hydrate on teardown', async () => {
    let finishReferral;
    const inviteCleanup = vi.fn();
    mocks.setupInviteListener.mockReturnValue(inviteCleanup);
    mocks.processReferral.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishReferral = resolve;
        }),
    );
    const { setup } = await import('../index');
    const teardown = await setup();
    mocks.hydrateContacts.mockClear();

    const login = mocks.handlers.get('evt:auth:session:logged-in')();
    await Promise.resolve();
    teardown();
    finishReferral();
    await login;

    expect(inviteCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.hydrateContacts).not.toHaveBeenCalled();
    expect(mocks.wakeCallbacks.size).toBe(0);
  });

  it('aborts subscriptions on teardown', async () => {
    const { setup } = await import('../index');
    const teardown = await setup();

    expect(mocks.handlers.has('evt:auth:session:logged-in')).toBe(true);
    teardown();
    expect(mocks.handlers.has('evt:auth:session:logged-in')).toBe(false);
  });
});
