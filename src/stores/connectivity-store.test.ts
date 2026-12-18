import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

describe('connectivity-store', () => {
  const originalOnLine = Object.getOwnPropertyDescriptor(
    Navigator.prototype,
    'onLine',
  );

  function setNavigatorOnLine(value: boolean) {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => value,
    });
  }

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    setNavigatorOnLine(true);
  });

  afterEach(() => {
    if (originalOnLine) {
      Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine);
    }
    vi.restoreAllMocks();
  });

  it('starts offline when navigator.onLine is false', async () => {
    setNavigatorOnLine(false);
    const { connectivityStatus, isOffline } =
      await import('./connectivity-store');

    expect(connectivityStatus()).toBe('offline');
    expect(isOffline()).toBe(true);
  });

  it('tracks API unreachable failures and clears on recovery without alerting on 5xx', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { connectivityStatus, isOffline } =
      await import('./connectivity-store');
    const { reportApiOutage, reportApiReachable, reportApiUnreachable } =
      await import('../infra/api-auth-failure.js');

    expect(connectivityStatus()).toBe('online');
    expect(isOffline()).toBe(false);

    // 5xx outage sets unreachable without popping a blocking window.alert.
    reportApiOutage('data:GET /conversations', 503);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(connectivityStatus()).toBe('unreachable');

    // Any < 500 API response clears unreachable immediately.
    reportApiReachable();
    expect(connectivityStatus()).toBe('online');

    // TimeoutError sets unreachable; unrelated errors are ignored.
    reportApiUnreachable('data:GET /contacts', new Error('plain error'));
    expect(connectivityStatus()).toBe('online');

    const timeoutErr = Object.assign(new Error('signal timed out'), {
      name: 'TimeoutError',
    });
    reportApiUnreachable('data:GET /contacts', timeoutErr);
    expect(connectivityStatus()).toBe('unreachable');

    reportApiReachable();
    expect(connectivityStatus()).toBe('online');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('prioritizes offline over unreachable and clears both on browser online event', async () => {
    const { connectivityStatus } = await import('./connectivity-store');
    const { reportApiUnreachable } =
      await import('../infra/api-auth-failure.js');

    reportApiUnreachable(
      'data:GET /messages',
      new TypeError('Failed to fetch'),
    );
    expect(connectivityStatus()).toBe('unreachable');

    window.dispatchEvent(new Event('offline'));
    expect(connectivityStatus()).toBe('offline');

    window.dispatchEvent(new Event('online'));
    expect(connectivityStatus()).toBe('online');
  });
});
