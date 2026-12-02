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
  createNativeRingerPairingCode: vi.fn(),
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
  buildNativeRingerPairUrl: (code: string) =>
    `hangviduringer://pair?code=${encodeURIComponent(code)}`,
  createNativeRingerPairingCode: mocks.createNativeRingerPairingCode,
}));

vi.mock('@components/toast', () => ({
  showToast: mocks.showToast,
}));

vi.mock('@shared/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import { NativeRingerPairingDialog } from './NativeRingerPairingDialog';

describe('NativeRingerPairingDialog', () => {
  beforeEach(() => {
    mocks.createNativeRingerPairingCode.mockReset();
    mocks.showToast.mockReset();
    setAuthInitialized(true);
    setLoggedIn(false);
    setLoggingIn(false);
    setLoggingOut(false);
    setUser(null);
    window.history.replaceState(null, '', '/');
  });

  afterEach(cleanup);

  it('stays completely inert when ?pairRinger=1 is absent', () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(null, '', '/?foo=bar');

    render(() => <NativeRingerPairingDialog />);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.createNativeRingerPairingCode).not.toHaveBeenCalled();
    expect(mocks.showToast).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?foo=bar');
  });

  it('strips ?pairRinger=1, fetches a pairing code, and renders a native deep link', async () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(null, '', '/?pairRinger=1&keep=yes');
    mocks.createNativeRingerPairingCode.mockResolvedValue({
      code: 'pair-code-123',
      expiresAt: Date.now() + 60_000,
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(() => <NativeRingerPairingDialog />);

    expect(window.location.search).toBe('?keep=yes');
    expect(await screen.findByRole('dialog')).toBeTruthy();

    const link = await screen.findByRole('link', {
      name: 'ringer.pairing.open_app',
    });
    expect(link.getAttribute('href')).toBe(
      'hangviduringer://pair?code=pair-code-123',
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'ringer.pairing.copy_code' }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('pair-code-123'),
    );
    expect(mocks.showToast).toHaveBeenCalledWith('ringer.pairing.copied', {
      tone: 'success',
    });
  });

  it('prompts sign-in while signed out and opens automatically once signed in', async () => {
    window.history.replaceState(null, '', '/?pairRinger=1');
    mocks.createNativeRingerPairingCode.mockResolvedValue({
      code: 'after-login-code',
      expiresAt: Date.now() + 60_000,
    });

    render(() => <NativeRingerPairingDialog />);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.createNativeRingerPairingCode).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.showToast).toHaveBeenCalledWith(
        'ringer.pairing.sign_in_prompt',
        { duration: 8000 },
      ),
    );

    setUser({ uid: 'user-2' });
    setLoggedIn(true);

    const link = await screen.findByRole('link', {
      name: 'ringer.pairing.open_app',
    });
    expect(link.getAttribute('href')).toBe(
      'hangviduringer://pair?code=after-login-code',
    );
  });

  it('shows an error state and retries when pairing code generation fails', async () => {
    setLoggedIn(true);
    setUser({ uid: 'user-1' });
    window.history.replaceState(null, '', '/?pairRinger=1');
    mocks.createNativeRingerPairingCode
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({
        code: 'retry-code',
        expiresAt: Date.now() + 60_000,
      });

    render(() => <NativeRingerPairingDialog />);

    expect(await screen.findByText('ringer.pairing.error')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'ringer.pairing.retry' }),
    );

    const link = await screen.findByRole('link', {
      name: 'ringer.pairing.open_app',
    });
    expect(link.getAttribute('href')).toBe(
      'hangviduringer://pair?code=retry-code',
    );
  });
});
