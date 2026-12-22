import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { setLocale } from '@shared/i18n';

const push = vi.hoisted(() => ({
  isNotificationSupported: vi.fn(),
  isNotificationEnabled: vi.fn(),
  getPermissionState: vi.fn(),
  detectBrowser: vi.fn(() => 'Firefox'),
  onPermissionChange: vi.fn((_callback: () => void) => () => {}),
  requestPermission: vi.fn(),
  optOut: vi.fn(),
}));

vi.mock('@push', () => ({ getPushNotifications: () => push }));
vi.mock('../in-app-notification-manager.js', () => ({
  inAppNotificationManager: { remove: vi.fn() },
}));

import { PushNotificationsSetting } from '../components/PushNotificationsSetting';
import { inAppNotificationManager } from '../in-app-notification-manager.js';

const checkbox = () => screen.getByRole<HTMLInputElement>('checkbox');

describe('PushNotificationsSetting', () => {
  beforeEach(() => {
    setLocale('en');
    vi.clearAllMocks();
    push.isNotificationSupported.mockReturnValue(true);
    push.isNotificationEnabled.mockReturnValue(false);
    push.getPermissionState.mockReturnValue('default');
  });
  afterEach(cleanup);

  it('turns notifications on and removes the enable prompt', async () => {
    push.requestPermission.mockImplementation(async () => {
      push.isNotificationEnabled.mockReturnValue(true);
      return { state: 'granted' };
    });
    render(() => <PushNotificationsSetting />);
    expect(checkbox().checked).toBe(false);

    fireEvent.click(checkbox());

    await vi.waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(true);
    expect(inAppNotificationManager.remove).toHaveBeenCalledWith(
      'enable-notifications',
    );
  });

  it('explains why turning on failed and stays off', async () => {
    push.requestPermission.mockResolvedValue({
      state: 'error',
      reason: 'permission-timeout',
    });
    render(() => <PushNotificationsSetting />);

    fireEvent.click(checkbox());

    expect((await screen.findByRole('alert')).textContent).toContain(
      'did not complete',
    );
    expect(checkbox().checked).toBe(false);
  });

  it('stays on with an error when turning off fails', async () => {
    push.isNotificationEnabled.mockReturnValue(true);
    push.optOut.mockResolvedValue(false);
    render(() => <PushNotificationsSetting />);

    fireEvent.click(checkbox());

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't save changes. Try again.",
    );
    expect(checkbox().checked).toBe(true);
  });

  it('shows how to unblock notifications the browser has blocked', () => {
    push.getPermissionState.mockReturnValue('denied');
    render(() => <PushNotificationsSetting />);

    expect(screen.getByRole('alert').textContent).toContain('lock icon');
  });

  it('updates when this device finishes registering', async () => {
    render(() => <PushNotificationsSetting />);
    push.isNotificationEnabled.mockReturnValue(true);

    push.onPermissionChange.mock.calls[0]![0]();

    expect(checkbox().checked).toBe(true);
  });

  it('replaces the checkbox with guidance where push is unsupported', () => {
    push.isNotificationSupported.mockReturnValue(false);
    render(() => <PushNotificationsSetting />);

    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(/aren't available here/)).toBeTruthy();
  });
});
