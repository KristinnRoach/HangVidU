import { createSignal } from 'solid-js';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { cleanup, render } from '@solidjs/testing-library';
import type { ConnectivityStatus } from '@stores/connectivity-store';

const [statusSignal, setStatusSignal] =
  createSignal<ConnectivityStatus>('online');

vi.mock('@stores/connectivity-store', () => ({
  connectivityStatus: () => statusSignal(),
}));

vi.mock('@shared/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: () => 'en',
  }),
}));

describe('ConnectivityBanner', () => {
  beforeEach(() => {
    cleanup();
    setStatusSignal('online');
  });

  it('stays hidden while online and shows status copy when offline or unreachable', async () => {
    const { default: ConnectivityBanner } =
      await import('./ConnectivityBanner');

    const { container, unmount } = render(() => <ConnectivityBanner />);

    expect(container.querySelector('[role="status"]')).toBeNull();

    setStatusSignal('offline');
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'connectivity.offline',
    );

    setStatusSignal('unreachable');
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'connectivity.unreachable',
    );

    setStatusSignal('online');
    expect(container.querySelector('[role="status"]')).toBeNull();

    unmount();
  });
});
