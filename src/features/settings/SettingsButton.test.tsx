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

import { getLocale, setLocale } from '@shared/i18n';
import {
  updateOwnProfile,
  type LoggedInUserProfile,
} from '@stores/user-profile-store';

const [isLoggedIn, setIsLoggedIn] = createSignal(false);
const [isLoggingOut, setIsLoggingOut] = createSignal(false);
const [user, setUser] = createSignal<{ uid: string } | null>(null);
const [profile, setProfile] = createSignal<LoggedInUserProfile | null>(null);

vi.mock('@auth', () => ({
  useAuth: () => ({
    isLoggedIn,
    isLoggingOut,
    user,
  }),
  validateUsername: (value: string) =>
    /^[a-z0-9_]{3,20}$/.test(value) ? null : 'username_invalid',
}));

vi.mock('@stores/user-profile-store', () => ({
  getLoggedInUserProfile: () => profile(),
  updateOwnProfile: vi.fn(),
  setDiscoverable: vi.fn(),
  setShareReadReceipts: vi.fn(),
}));

vi.mock('./sections/CallsSection', () => ({ CallsSection: () => null }));
vi.mock('./sections/NotificationsSection', () => ({
  NotificationsSection: () => null,
}));

import { SettingsButton } from './SettingsButton';

describe('SettingsButton', () => {
  beforeEach(() => {
    setLocale('en');
    localStorage.clear();
    setIsLoggedIn(false);
    setIsLoggingOut(false);
    setUser(null);
    setProfile(null);
  });
  afterEach(cleanup);

  it('changes and persists the language from the settings dialog and hides Account for guests', async () => {
    render(() => <SettingsButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));

    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    expect(screen.queryByRole('region', { name: 'Account' })).toBeNull();
    const languageRow = screen.getByRole('button', { name: /Language/ });
    expect(dialog.contains(languageRow)).toBe(true);

    fireEvent.click(languageRow);
    const group = screen.getByRole('group', { name: 'Language' });
    expect(dialog.contains(group)).toBe(true);
    expect(screen.getByRole('radio', { name: 'English' })).toHaveProperty(
      'checked',
      true,
    );

    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Íslenska' }));

    expect(getLocale()).toBe('is');
    expect(localStorage.getItem('locale')).toBe('is');
    await screen.findByRole('dialog', { name: 'Stillingar' });
    expect(screen.getByRole('radio', { name: 'Íslenska' })).toHaveProperty(
      'checked',
      true,
    );
    expect(screen.getByRole('status').textContent).toBe('Vistað');

    fireEvent.click(screen.getByRole('button', { name: 'Til baka' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: /Tungumál/ }),
      ),
    );

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Stillingar' }),
      ),
    );
  });

  async function openProfile() {
    setIsLoggedIn(true);
    setUser({ uid: 'u1' });
    setProfile({
      uid: 'u1',
      displayName: 'Alice',
      photoURL: null,
      username: 'alice_1',
      email: 'alice@example.com',
      discoverable: true,
      shareReadReceipts: true,
      usernameEditable: true,
    });

    render(() => <SettingsButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));

    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    expect(screen.getByRole('region', { name: 'Account' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'This device' })).toBeTruthy();
    expect(
      screen.getByRole('checkbox', { name: 'Let others find me' }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Alice/ }));
    expect(screen.getByRole('region', { name: 'Profile' })).toBeTruthy();
    expect(
      (screen.getByLabelText('Display name') as HTMLInputElement).value,
    ).toBe('Alice');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Back' }),
      ),
    );
  }

  it('keeps unsaved changes until the user confirms Back or dismissal', async () => {
    await openProfile();
    const name = screen.getByLabelText('Display name');
    fireEvent.input(name, { target: { value: 'New name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    const prompt = await screen.findByRole('dialog', {
      name: 'Discard profile changes?',
    });
    await waitFor(() =>
      expect(prompt.contains(document.activeElement)).toBe(true),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(name).toHaveProperty('value', 'New name');

    fireEvent.keyDown(name, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Settings' }),
      ),
    );
  });

  it('returns to the saved profile after discarding from Back', async () => {
    await openProfile();
    fireEvent.input(screen.getByLabelText('Username'), {
      target: { value: 'new_username' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    const row = await screen.findByRole('button', { name: /Alice/ });
    await waitFor(() => expect(document.activeElement).toBe(row));
    fireEvent.click(row);
    expect(screen.getByLabelText('Username')).toHaveProperty(
      'value',
      'alice_1',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('button', { name: /Alice/ })).toBeTruthy();
  });

  it('keeps Profile open during a save and shows failures before leaving', async () => {
    await openProfile();
    let failSave!: (error: Error) => void;
    vi.mocked(updateOwnProfile).mockReturnValueOnce(
      new Promise((_, reject) => {
        failSave = reject;
      }),
    );
    fireEvent.input(screen.getByLabelText('Display name'), {
      target: { value: 'New name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('region', { name: 'Profile' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      failSave(new Error('Save failed'));
      expect(await screen.findByRole('alert')).toHaveProperty(
        'textContent',
        "Couldn't save changes. Try again.",
      );
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(
        await screen.findByRole('button', { name: 'Discard' }),
      ).toBeTruthy();
    } finally {
      log.mockRestore();
    }
  });

  it('clears the draft and confirmation on logout', async () => {
    await openProfile();
    fireEvent.input(screen.getByLabelText('Display name'), {
      target: { value: 'Draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await screen.findByRole('button', { name: 'Discard' });

    // Logging out while in Profile exits the signed-in sub-view cleanly.
    setIsLoggedIn(false);
    setUser(null);
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Profile' })).toBeNull(),
    );
    expect(screen.getByRole('button', { name: /Language/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
