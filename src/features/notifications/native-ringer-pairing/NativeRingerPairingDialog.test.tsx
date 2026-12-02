import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  getNativeRingerPairingSession: vi.fn(),
  approveNativeRingerPairing: vi.fn(),
  markNativeRingerDevice: vi.fn(),
  showToast: vi.fn(),
}));

const [authInitialized, setAuthInitialized] = createSignal(true);
const [loggedIn, setLoggedIn] = createSignal(false);
const [loggingIn, setLoggingIn] = createSignal(false);
const [loggingOut, setLoggingOut] = createSignal(false);
const [user, setUser] = createSignal<{ uid: string } | null>(null);

vi.mock('@auth', () => ({
  useAuth: () => ({
    user,
    isAuthInitialized: authInitialized,
    isLoggedIn: loggedIn,
    isLoggingIn: loggingIn,
    isLoggingOut: loggingOut,
  }),
}));

vi.mock('@push', () => ({
  NATIVE_RINGER_PAIR_PARAM: 'pairRinger',
  NATIVE_RINGER_SESSION_PATTERN: /^[A-Za-z0-9_-]{32,128}$/,
  getNativeRingerPairingSession: mocks.getNativeRingerPairingSession,
  approveNativeRingerPairing: mocks.approveNativeRingerPairing,
  markNativeRingerDevice: mocks.markNativeRingerDevice,
}));

vi.mock('@components/toast', () => ({
  showToast: mocks.showToast,
}));

vi.mock('@shared/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

import { NativeRingerPairingDialog } from './NativeRingerPairingDialog';

const validSessionId = 's'.repeat(43);

describe('NativeRingerPairingDialog', () => {
  beforeEach(() => {
    mocks.getNativeRingerPairingSession.mockReset();
    mocks.approveNativeRingerPairing.mockReset();
    mocks.markNativeRingerDevice.mockReset();
    mocks.showToast.mockReset();
    setAuthInitialized(true);
    setLoggedIn(false);
    setLoggingIn(false);
    setLoggingOut(false);
    setUser(null);
    window.history.replaceState(null, '', '/');
  });

  afterEach(cleanup);

  it('stays completely inert when ?pairRinger=<sessionId> is absent or invalid', () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(null, '', '/?pairRinger=short&foo=bar');

    render(() => <NativeRingerPairingDialog />);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.getNativeRingerPairingSession).not.toHaveBeenCalled();
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?pairRinger=short&foo=bar');
  });

  it('loads the pairing session, approves in one tap, and shows Connected + Done', async () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(
      null,
      '',
      `/?pairRinger=${validSessionId}&keep=yes`,
    );
    mocks.getNativeRingerPairingSession.mockResolvedValue({
      status: 'pending',
      deviceModel: 'Pixel 7',
    });
    mocks.approveNativeRingerPairing.mockResolvedValue({
      deviceModel: 'Pixel 7',
    });

    render(() => <NativeRingerPairingDialog />);

    expect(window.location.search).toBe('?keep=yes');
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(
      await screen.findByText(
        'ringer.pairing.description_device:{"device":"Pixel 7"}',
      ),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'ringer.pairing.connect' }),
    );

    expect(mocks.approveNativeRingerPairing).toHaveBeenCalledWith(
      validSessionId,
    );
    expect(
      await screen.findByText(
        'ringer.pairing.connected_device:{"device":"Pixel 7"}',
      ),
    ).toBeTruthy();
    expect(mocks.markNativeRingerDevice).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole('button', { name: 'ringer.pairing.done' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('prompts sign-in while signed out and loads the session once signed in', async () => {
    window.history.replaceState(null, '', `/?pairRinger=${validSessionId}`);
    mocks.getNativeRingerPairingSession.mockResolvedValue({
      status: 'pending',
      deviceModel: null,
    });

    render(() => <NativeRingerPairingDialog />);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.getNativeRingerPairingSession).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.showToast).toHaveBeenCalledWith(
        'ringer.pairing.sign_in_prompt',
        { duration: 8000 },
      ),
    );

    setUser({ uid: 'user-2' });
    setLoggedIn(true);

    expect(
      await screen.findByRole('button', { name: 'ringer.pairing.connect' }),
    ).toBeTruthy();
  });

  it('shows expired state when the session is expired', async () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(null, '', `/?pairRinger=${validSessionId}`);
    mocks.getNativeRingerPairingSession.mockResolvedValue({
      status: 'expired',
      deviceModel: null,
    });

    render(() => <NativeRingerPairingDialog />);

    expect(await screen.findByText('ringer.pairing.expired')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'ringer.pairing.connect' }),
    ).toBeNull();
  });

  it('retries approval cleanly after a transient error', async () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(null, '', `/?pairRinger=${validSessionId}`);
    mocks.getNativeRingerPairingSession.mockResolvedValue({
      status: 'pending',
      deviceModel: 'Pixel 7',
    });
    mocks.approveNativeRingerPairing
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ deviceModel: 'Pixel 7' });

    render(() => <NativeRingerPairingDialog />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'ringer.pairing.connect' }),
    );
    expect(await screen.findByText('ringer.pairing.error')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'ringer.pairing.retry' }),
    );

    expect(
      await screen.findByText(
        'ringer.pairing.connected_device:{"device":"Pixel 7"}',
      ),
    ).toBeTruthy();
  });
});
