import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  wakeCallbacks: new Set<() => void>(),
  mailboxCallback: null as null | ((envelope: { t: string }) => void),
  mailboxUnsubscribe: vi.fn(),
  dispatchCommand: vi.fn(),
  listIncomingContactRequests: vi.fn(),
  reloadContacts: vi.fn(() => Promise.resolve()),
}));

vi.mock('@auth', () => ({
  getLoggedInUserId: () => 'user-1',
  getLoggedInUserToken: vi.fn(async () => 'token'),
}));

vi.mock('@components/toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('../../../infra/hangvidu-api-url.js', () => ({
  getHangViduApiBaseUrl: () => 'https://api.test',
}));

vi.mock('@realtime', () => ({
  subscribeToUserMailbox: vi.fn(
    (_options: unknown, cb: (envelope: { t: string }) => void) => {
      mocks.mailboxCallback = cb;
      return mocks.mailboxUnsubscribe;
    },
  ),
  subscribeToWakeSignals: vi.fn((cb: () => void) => {
    mocks.wakeCallbacks.add(cb);
    return () => mocks.wakeCallbacks.delete(cb);
  }),
}));

vi.mock('@shared/events/index.js', () => ({
  dispatchCommand: mocks.dispatchCommand,
}));

vi.mock('@shared/i18n/index.js', () => ({
  t: (key: string) => key,
}));

vi.mock('../../../stores/contacts-store.js', () => ({
  reloadContacts: mocks.reloadContacts,
}));

vi.mock('../../../stores/user-profile-store.js', () => ({
  acceptContactRequest: vi.fn(),
  declineContactRequest: vi.fn(),
  listIncomingContactRequests: mocks.listIncomingContactRequests,
}));

describe('setupInviteListener', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.wakeCallbacks.clear();
    mocks.mailboxCallback = null;
    mocks.reloadContacts.mockResolvedValue(undefined);
  });

  it('retries failed initial invite sync on wake and stops retrying after recovery', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.listIncomingContactRequests
      .mockRejectedValueOnce(new Error('signal timed out'))
      .mockResolvedValueOnce([{ fromId: 'alice', fromName: 'Alice' }]);

    try {
      const { setupInviteListener } =
        await import('../invites/invite-listener.js');
      const cleanup = setupInviteListener();

      await vi.waitFor(() => {
        expect(mocks.listIncomingContactRequests).toHaveBeenCalledTimes(1);
      });
      expect(mocks.dispatchCommand).not.toHaveBeenCalled();

      // Online / foreground wake retries the failed initial sync.
      for (const cb of mocks.wakeCallbacks) cb();

      await vi.waitFor(() => {
        expect(mocks.dispatchCommand).toHaveBeenCalledWith(
          'cmd:app-notifications:invite:add',
          expect.objectContaining({
            notificationId: 'invite-alice',
            fromUserId: 'alice',
          }),
        );
      });
      expect(mocks.listIncomingContactRequests).toHaveBeenCalledTimes(2);

      // Subsequent wakes do not re-fetch once initial sync succeeded.
      for (const cb of mocks.wakeCallbacks) cb();
      await Promise.resolve();
      expect(mocks.listIncomingContactRequests).toHaveBeenCalledTimes(2);

      cleanup();
      expect(mocks.wakeCallbacks.size).toBe(0);
      expect(mocks.mailboxUnsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores an in-flight initial sync that resolves after cleanup', async () => {
    let resolveRequests!: (value: Array<Record<string, string>>) => void;
    mocks.listIncomingContactRequests.mockReturnValue(
      new Promise((resolve) => {
        resolveRequests = resolve;
      }),
    );

    const { setupInviteListener } =
      await import('../invites/invite-listener.js');
    const cleanup = setupInviteListener();

    cleanup();
    resolveRequests([{ fromId: 'alice', fromName: 'Alice' }]);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.dispatchCommand).not.toHaveBeenCalledWith(
      'cmd:app-notifications:invite:add',
      expect.anything(),
    );
  });

  it('queues one follow-up sync for an invite that arrives mid-sync', async () => {
    let resolveFirst!: (value: Array<Record<string, string>>) => void;
    mocks.listIncomingContactRequests
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValue([]);

    const { setupInviteListener } =
      await import('../invites/invite-listener.js');
    const cleanup = setupInviteListener();

    mocks.mailboxCallback?.({ t: 'contact_request' });
    mocks.mailboxCallback?.({ t: 'contact_request' });
    expect(mocks.listIncomingContactRequests).toHaveBeenCalledTimes(1);

    resolveFirst([]);
    await vi.waitFor(() => {
      expect(mocks.listIncomingContactRequests).toHaveBeenCalledTimes(2);
    });
    await Promise.resolve();
    expect(mocks.listIncomingContactRequests).toHaveBeenCalledTimes(2);

    cleanup();
  });
});
