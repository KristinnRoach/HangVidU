import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

describe('connectivity-store', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('starts offline when navigator.onLine is false', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { connectivityLoadErrorKey, connectivityStatus, isOffline } =
      await import('./connectivity-store');

    expect(connectivityStatus()).toBe('offline');
    expect(isOffline()).toBe(true);
    expect(connectivityLoadErrorKey('fallback.key')).toBe(
      'connectivity.load_error_offline',
    );
  });

  it('tracks API unreachable failures and clears on recovery without alerting on 5xx', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { connectivityLoadErrorKey, connectivityStatus, isOffline } =
      await import('./connectivity-store');
    const { reportApiOutage, reportApiReachable, reportApiUnreachable } =
      await import('../infra/api-auth-failure.js');

    expect(connectivityStatus()).toBe('online');
    expect(isOffline()).toBe(false);
    expect(connectivityLoadErrorKey('fallback.key')).toBe('fallback.key');

    // 5xx outage sets unreachable without popping a blocking window.alert.
    reportApiOutage('data:GET /conversations', 503);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(connectivityStatus()).toBe('unreachable');
    expect(connectivityLoadErrorKey('fallback.key')).toBe(
      'connectivity.load_error_unreachable',
    );

    // Any < 500 API response clears unreachable immediately.
    reportApiReachable();
    expect(connectivityStatus()).toBe('online');

    // TimeoutError sets unreachable; unrelated errors are ignored.
    reportApiUnreachable(new Error('plain error'));
    expect(connectivityStatus()).toBe('online');

    const timeoutErr = Object.assign(new Error('signal timed out'), {
      name: 'TimeoutError',
    });
    reportApiUnreachable(timeoutErr);
    expect(connectivityStatus()).toBe('unreachable');
  });

  it('prioritizes offline over unreachable and clears both on browser online event', async () => {
    const { connectivityStatus } = await import('./connectivity-store');
    const { reportApiUnreachable } =
      await import('../infra/api-auth-failure.js');

    reportApiUnreachable(new TypeError('Failed to fetch'));
    expect(connectivityStatus()).toBe('unreachable');

    window.dispatchEvent(new Event('offline'));
    expect(connectivityStatus()).toBe('offline');

    window.dispatchEvent(new Event('online'));
    expect(connectivityStatus()).toBe('online');
  });
});
