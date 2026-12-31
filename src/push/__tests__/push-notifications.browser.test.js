import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

vi.mock('../../shared/events/index.js', () => ({
  dispatchCommand: vi.fn(),
  subscribe: vi.fn(() => () => {}),
}));

vi.mock('../cloud-functions.js', () => ({
  callCloudFunction: vi.fn(async (functionName, body) => {
    const response = await fetch(`https://example.com/${functionName ?? ''}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(
        payload?.message ||
          payload?.error ||
          `Function ${functionName} failed with status ${response.status}`,
      );
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return { status: response.status, payload };
  }),
}));

vi.mock('../../auth/auth-setup.js', () => ({
  auth: {},
  initAuth: vi.fn(),
  getLoggedInUserToken: vi.fn().mockResolvedValue('test-id-token'),
  logAuthError: vi.fn(),
}));

import { hasNativeRinger } from '@shared/native-ringer-device';

import { PushNotifications } from '../push-notifications.js';

describe('PushNotifications', () => {
  let controller;
  let registration;
  let subscription;
  let originalNotification;
  let originalFetch;
  let originalServiceWorker;
  let originalPushManager;

  beforeEach(() => {
    originalNotification = globalThis.Notification;
    originalFetch = globalThis.fetch;
    originalServiceWorker = navigator.serviceWorker;
    originalPushManager = globalThis.PushManager;

    subscription = {
      endpoint: 'https://example.com/push/subscription',
      unsubscribe: vi.fn().mockResolvedValue(true),
      toJSON: vi.fn().mockReturnValue({
        endpoint: 'https://example.com/push/subscription',
        keys: {
          p256dh: 'p256dh-key',
          auth: 'auth-key',
        },
      }),
    };

    registration = {
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(subscription),
        subscribe: vi.fn().mockResolvedValue(subscription),
      },
      getNotifications: vi.fn().mockResolvedValue([]),
    };

    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    });

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(registration),
        getRegistration: vi.fn().mockResolvedValue(registration),
      },
    });
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: {
        query: vi.fn().mockResolvedValue({ state: 'prompt' }),
      },
    });

    vi.stubGlobal('PushManager', function PushManager() {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      }),
    );

    controller = new PushNotifications();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();

    if (originalNotification) {
      globalThis.Notification = originalNotification;
    }
    if (originalFetch) {
      globalThis.fetch = originalFetch;
    }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: originalServiceWorker,
    });
    if (originalPushManager) {
      globalThis.PushManager = originalPushManager;
    }
  });

  it('initializes when notifications are supported', async () => {
    await expect(controller.initialize()).resolves.toBe(true);
    expect(controller.getPermissionState()).toBe('granted');
  });

  it.each([
    [{ isBrave: () => Promise.resolve(true) }, 'Brave'],
    [undefined, 'Chromium'],
  ])('detects Brave before the Chromium brand', (brave, expected) => {
    const originalNavigator = navigator;
    vi.stubGlobal('navigator', {
      brave,
      userAgentData: { brands: [{ brand: 'Chromium' }] },
    });
    try {
      expect(controller.detectBrowser()).toBe(expected);
    } finally {
      vi.stubGlobal('navigator', originalNavigator);
    }
  });

  it('rejects message notifications without sender and conversation ids', async () => {
    await expect(
      controller.sendMessageNotification({ recipientIds: ['user-a'] }),
    ).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('enables notifications by registering the current subscription', async () => {
    await controller.initialize();
    const result = await controller.enable();

    expect(result).toBe(true);
    expect(registration.pushManager.getSubscription).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/registerPushSubscription'),
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(controller.isNotificationEnabled()).toBe(true);
  });

  for (const [nativeRinger, expected] of [
    [false, false],
    [true, true],
  ]) {
    it(`${expected ? 'keeps' : 'clears'} the Ringer flag when registration reports nativeRinger: ${nativeRinger}`, async () => {
      localStorage.setItem('hangvidu:native-ringer-device', '1');
      fetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ success: true, nativeRinger }),
      });
      await controller.initialize();
      await controller.enable();

      expect(hasNativeRinger()).toBe(expected);
      localStorage.clear();
    });
  }

  it('requests permission and enables notifications when granted', async () => {
    globalThis.Notification.permission = 'default';
    globalThis.Notification.requestPermission = vi
      .fn()
      .mockResolvedValue('granted');

    const result = await controller.requestPermission();

    expect(result.state).toBe('granted');
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/registerPushSubscription'),
      expect.any(Object),
    );
  });

  it('returns an error when permission request never resolves', async () => {
    globalThis.Notification.permission = 'default';
    globalThis.Notification.requestPermission = vi.fn(
      () => new Promise(() => {}),
    );

    vi.useFakeTimers();
    const resultPromise = controller.requestPermission();
    await vi.advanceTimersByTimeAsync(8000);
    const result = await resultPromise;
    vi.useRealTimers();

    expect(result).toEqual(
      expect.objectContaining({
        state: 'error',
        reason: 'permission-timeout',
      }),
    );
    expect(fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/registerPushSubscription'),
      expect.anything(),
    );
  });

  it('treats a timed out permission request as denied when the browser ends up denying it', async () => {
    globalThis.Notification.permission = 'default';
    globalThis.Notification.requestPermission = vi.fn(
      () =>
        new Promise(() => {
          setTimeout(() => {
            globalThis.Notification.permission = 'denied';
          }, 1000);
        }),
    );

    vi.useFakeTimers();
    const resultPromise = controller.requestPermission();
    await vi.advanceTimersByTimeAsync(8000);
    const result = await resultPromise;
    vi.useRealTimers();

    expect(result).toEqual(
      expect.objectContaining({
        state: 'denied',
        reason: 'silent-block',
      }),
    );
  });

  it('skips the permission request when the Permissions API already reports denied', async () => {
    navigator.permissions.query.mockResolvedValueOnce({ state: 'denied' });
    globalThis.Notification.permission = 'default';
    globalThis.Notification.requestPermission = vi.fn();

    const result = await controller.requestPermission();

    expect(result).toEqual(
      expect.objectContaining({
        state: 'denied',
        reason: 'already-denied',
      }),
    );
    expect(globalThis.Notification.requestPermission).not.toHaveBeenCalled();
  });

  it('sends incoming call notifications through the backend call endpoint', async () => {
    await controller.initialize();

    const result = await controller.sendIncomingCall({
      targetUserId: 'target-user',
      roomId: 'room-1',
      callerId: 'caller-1',
      callerName: 'Caller Name',
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        status: 200,
        targetUserId: 'target-user',
        roomId: 'room-1',
      }),
    );
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/sendCallNotification'),
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"targetUserId":"target-user"'),
      }),
    );
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"type":"incoming_call"'),
      }),
    );
  });

  it('treats missing call push subscriptions as quiet non-delivery', async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        delivered: false,
        reason: 'no-subscriptions',
      }),
    });
    await controller.initialize();

    const result = await controller.sendIncomingCall({
      targetUserId: 'target-user',
      roomId: 'room-no-push',
      callerId: 'caller-1',
      callerName: 'Caller Name',
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        status: 200,
        reason: 'no-subscriptions',
        targetUserId: 'target-user',
        roomId: 'room-no-push',
      }),
    );
  });

  it('sends missed call notifications with explicit missed_call type', async () => {
    await controller.initialize();

    const result = await controller.sendMissedCall({
      targetUserId: 'target-user',
      roomId: 'room-2',
      callerId: 'caller-1',
      callerName: 'Caller Name',
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        status: 200,
        targetUserId: 'target-user',
        roomId: 'room-2',
      }),
    );
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"type":"missed_call"'),
      }),
    );
  });

  it('treats missing missed-call push subscriptions as quiet non-delivery', async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: false,
        delivered: false,
        reason: 'no-valid-subscriptions',
      }),
    });
    await controller.initialize();

    const result = await controller.sendMissedCall({
      targetUserId: 'target-user',
      roomId: 'room-no-missed-push',
      callerId: 'caller-1',
      callerName: 'Caller Name',
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        status: 200,
        reason: 'no-valid-subscriptions',
        targetUserId: 'target-user',
        roomId: 'room-no-missed-push',
      }),
    );
  });

  it('gives every push about one call the same notification id', async () => {
    await controller.initialize();
    const call = {
      callInviteId: 'invite-1',
      roomId: 'room-shared',
      callerId: 'caller-1',
      callerName: 'Caller Name',
    };

    await controller.sendIncomingCall({ targetUserId: 'callee', ...call });
    await controller.sendMissedCall({ targetUserId: 'callee', ...call });
    await controller.sendCallHandled({
      call: { calleeId: 'callee', ...call },
      response: 'accepted',
    });
    await controller.sendIncomingCall({
      targetUserId: 'callee',
      ...call,
      callInviteId: 'invite-2',
    });

    const requests = fetch.mock.calls.map(([, { body }]) => JSON.parse(body));
    expect(
      requests.map(({ callData }) => [callData.type, callData.notificationId]),
    ).toEqual([
      ['incoming_call', 'invite-1'],
      ['missed_call', 'invite-1'],
      ['call_answered', 'invite-1'],
      ['incoming_call', 'invite-2'],
    ]);
    // The browser that answered must not be told about its own action, even
    // when enable() hasn't stored its subscription yet.
    expect(requests[2].excludeEndpoint).toBe(subscription.endpoint);
  });

  it('rejects legacy call notification types', async () => {
    await controller.initialize();

    const result = await controller.sendIncomingCall({
      targetUserId: 'target-user',
      roomId: 'room-legacy',
      callerId: 'caller-1',
      callerName: 'Caller Name',
      type: 'call',
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        error: 'Unsupported call notification type: call',
        targetUserId: 'target-user',
        roomId: 'room-legacy',
      }),
    );
  });

  it('dismisses call notifications by service worker tag', async () => {
    const close = vi.fn();
    registration.getNotifications.mockResolvedValue([
      {
        close,
        data: { type: 'incoming_call', roomId: 'room-42' },
      },
      {
        close: vi.fn(),
        data: { type: 'incoming_call', roomId: 'room-other' },
      },
    ]);

    await controller.dismissCallNotifications('room-42');

    expect(registration.getNotifications).toHaveBeenCalledWith();
    expect(close).toHaveBeenCalled();
  });

  it('dismisses every delivered notification', async () => {
    const notifications = [{ close: vi.fn() }, { close: vi.fn() }];
    registration.getNotifications.mockResolvedValue(notifications);

    await controller.dismissAllNotifications();

    expect(registration.getNotifications).toHaveBeenCalledWith();
    expect(notifications[0].close).toHaveBeenCalledOnce();
    expect(notifications[1].close).toHaveBeenCalledOnce();
  });

  it('treats a missing service worker registration as nothing to dismiss', async () => {
    navigator.serviceWorker.getRegistration.mockResolvedValue(null);

    await expect(controller.dismissAllNotifications()).resolves.toBeUndefined();

    expect(registration.getNotifications).not.toHaveBeenCalled();
  });

  it('fails fast when no active service worker registration exists', async () => {
    navigator.serviceWorker.getRegistration.mockResolvedValue(null);

    await expect(
      controller.dismissCallNotifications('room-42'),
    ).rejects.toThrow('No active service worker registration');
  });

  it('disables notifications by removing the subscription and unsubscribing', async () => {
    await controller.initialize();
    controller.permissionState = 'granted';
    controller.isEnabled = true;
    controller.subscription = subscription;

    const result = await controller.disable();

    expect(result).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/removePushSubscription'),
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(subscription.unsubscribe).toHaveBeenCalled();
  });

  it('disables local notification state even when backend cleanup fails', async () => {
    fetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'backend cleanup failed' }),
    });

    await controller.initialize();
    controller.permissionState = 'granted';
    controller.isEnabled = true;
    controller.subscription = subscription;

    const callback = vi.fn();
    controller.onPermissionChange(callback);

    const result = await controller.disable();

    expect(result).toBe(true);
    expect(controller.isNotificationEnabled()).toBe(false);
    expect(callback).toHaveBeenCalledWith('disabled');
  });

  it('stays off across later logins until the user turns it back on', async () => {
    await controller.initialize();
    await controller.enable();

    await expect(controller.optOut()).resolves.toBe(true);
    expect(controller.isNotificationEnabled()).toBe(false);

    const nextLogin = new PushNotifications();
    await nextLogin.initialize();
    fetch.mockClear();
    await expect(nextLogin.ensureEnabledIfGranted()).resolves.toEqual({
      state: 'opted-out',
    });
    // Service worker subscription changes call enable() directly.
    await expect(nextLogin.enable()).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    await expect(nextLogin.requestPermission()).resolves.toMatchObject({
      state: 'granted',
    });
    expect(nextLogin.isNotificationEnabled()).toBe(true);
  });

  it('re-enables on the next login after a logout', async () => {
    await controller.initialize();
    await controller.enable();
    await controller.disable();

    await expect(controller.ensureEnabledIfGranted()).resolves.toEqual({
      state: 'enabled',
    });
  });

  it('stays on when opting out removes neither subscription', async () => {
    await controller.initialize();
    await controller.enable();
    subscription.unsubscribe.mockRejectedValue(new Error('unsubscribe failed'));
    fetch.mockRejectedValue(new Error('offline'));

    await expect(controller.optOut()).resolves.toBe(false);

    expect(controller.isNotificationEnabled()).toBe(true);
  });
});
