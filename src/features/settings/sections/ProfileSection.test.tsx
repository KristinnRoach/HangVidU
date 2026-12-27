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

import { setLocale } from '@shared/i18n';
import type {
  LoggedInUserProfile,
  OwnProfilePatch,
} from '@stores/user-profile-store';

const [profile, setProfile] = createSignal<LoggedInUserProfile | null>(null);
const [loadFailed, setLoadFailed] = createSignal(false);
const mocks = vi.hoisted(() => ({
  updateOwnProfile: vi.fn(),
  setDiscoverable: vi.fn(),
  setShareReadReceipts: vi.fn(),
  retryLoad: vi.fn(),
}));

vi.mock('@auth', () => ({
  validateUsername: (value: string) => {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return 'username_required';
    return /^[a-z0-9_]{3,20}$/.test(trimmed) ? null : 'username_invalid';
  },
}));

vi.mock('@stores/user-profile-store', () => ({
  getLoggedInUserProfile: () => profile(),
  hasLoggedInUserProfileLoadFailed: () => loadFailed(),
  retryLoggedInUserProfileLoad: () => mocks.retryLoad(),
  updateOwnProfile: (patch: OwnProfilePatch) => mocks.updateOwnProfile(patch),
  setDiscoverable: (value: boolean) => mocks.setDiscoverable(value),
  setShareReadReceipts: (value: boolean) => mocks.setShareReadReceipts(value),
}));

import { AccountOverview, ProfileSection } from './ProfileSection';

function seedProfile(overrides: Partial<LoggedInUserProfile> = {}) {
  setProfile({
    uid: 'user-1',
    displayName: 'Alice',
    photoURL: null,
    username: 'alice_1',
    email: 'alice@example.com',
    discoverable: true,
    shareReadReceipts: true,
    usernameEditable: true,
    ...overrides,
  });
}

describe('ProfileSection', () => {
  beforeEach(() => {
    setLocale('en');
    vi.clearAllMocks();
    setProfile(null);
    setLoadFailed(false);
  });
  afterEach(cleanup);

  it('shows a localized spinner while loading and a retry after a failed load', () => {
    setLocale('is');
    render(() => <ProfileSection />);
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe(
      'Hleður',
    );

    setLocale('en');
    setLoadFailed(true);
    expect(screen.getByRole('alert').textContent).toBe(
      "Couldn't load your profile.",
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.retryLoad).toHaveBeenCalledTimes(1);
  });

  it('saves valid display name and username changes and shows status feedback', async () => {
    seedProfile();
    let finishSave!: () => void;
    mocks.updateOwnProfile.mockImplementation(
      (patch: OwnProfilePatch) =>
        new Promise<LoggedInUserProfile>((resolve) => {
          finishSave = () => {
            const next: LoggedInUserProfile = {
              ...profile()!,
              ...(patch.displayName !== undefined
                ? { displayName: patch.displayName }
                : {}),
              ...(patch.username !== undefined
                ? { username: patch.username }
                : {}),
            };
            setProfile(next);
            resolve(next);
          };
        }),
    );

    render(() => <ProfileSection />);

    const saveButton = screen.getByRole('button', { name: 'Save' });
    expect(saveButton).toHaveProperty('disabled', true);

    fireEvent.input(screen.getByLabelText('Display name'), {
      target: { value: 'Alice Smith' },
    });
    fireEvent.input(screen.getByLabelText('Username'), {
      target: { value: 'Alice_Smith' },
    });

    expect(saveButton).toHaveProperty('disabled', false);
    fireEvent.click(saveButton);

    expect(screen.getByRole('status').getAttribute('aria-label')).toBe(
      'Saving...',
    );

    finishSave();
    await waitFor(() =>
      expect(mocks.updateOwnProfile).toHaveBeenCalledWith({
        displayName: 'Alice Smith',
        username: 'alice_smith',
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Profile saved.'),
    );
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe(
      'alice_smith',
    );
    expect(saveButton).toHaveProperty('disabled', true);
  });

  it('validates empty display name and invalid username before calling the store', async () => {
    seedProfile();
    render(() => <ProfileSection />);

    fireEvent.input(screen.getByLabelText('Display name'), {
      target: { value: '   ' },
    });
    fireEvent.input(screen.getByLabelText('Username'), {
      target: { value: 'no spaces!' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Enter a display name.')).toBeTruthy();
    expect(
      screen.getByText(
        'Username must be 3-20 characters using a-z, 0-9, or underscore.',
      ),
    ).toBeTruthy();
    expect(mocks.updateOwnProfile).not.toHaveBeenCalled();
  });

  it('surfaces a 409 username collision inline', async () => {
    seedProfile();
    mocks.updateOwnProfile.mockRejectedValue(
      Object.assign(new Error('conflict'), { status: 409 }),
    );
    render(() => <ProfileSection />);

    fireEvent.input(screen.getByLabelText('Username'), {
      target: { value: 'taken_name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText('That username is already taken.'),
    ).toBeTruthy();
  });

  it('keeps username read-only with an explanation for password accounts', async () => {
    seedProfile({ usernameEditable: false, email: null });
    mocks.updateOwnProfile.mockImplementation(
      async (patch: OwnProfilePatch) => {
        const next = { ...profile()!, ...patch };
        setProfile(next);
        return next;
      },
    );
    render(() => <ProfileSection />);

    const usernameInput = screen.getByLabelText('Username') as HTMLInputElement;
    expect(usernameInput.readOnly).toBe(true);
    expect(
      screen.getByText(
        "Can't be changed for accounts that sign in with a username and password.",
      ),
    ).toBeTruthy();

    fireEvent.input(screen.getByLabelText('Display name'), {
      target: { value: 'Alice PW' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(mocks.updateOwnProfile).toHaveBeenCalledWith({
        displayName: 'Alice PW',
      }),
    );
  });

  it('saves discoverable immediately on toggle, re-translates status on locale change, and reverts if saving fails', async () => {
    seedProfile({ discoverable: true });
    let finishSave!: () => void;
    mocks.setDiscoverable.mockImplementationOnce(
      (next: boolean) =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            setProfile({ ...profile()!, discoverable: next });
            resolve();
          };
        }),
    );

    const onEditProfile = vi.fn();
    render(() => <AccountOverview onEditProfile={onEditProfile} />);
    fireEvent.click(screen.getByRole('button', { name: /Alice/ }));
    expect(onEditProfile).toHaveBeenCalledTimes(1);

    const checkbox = screen.getByRole('checkbox', {
      name: 'Let others find me',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe(
      'Saving...',
    );

    finishSave();
    await waitFor(() =>
      expect(mocks.setDiscoverable).toHaveBeenCalledWith(false),
    );
    expect(checkbox.checked).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Discovery setting saved.',
      ),
    );

    setLocale('is');
    expect(screen.getByRole('status').textContent).toBe(
      'Leitarstilling vistuð.',
    );
    setLocale('en');

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.setDiscoverable.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(checkbox);

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      "Couldn't save changes. Try again.",
    );
    setLocale('is');
    expect(screen.getByRole('alert').textContent).toBe(
      'Ekki tókst að vista breytingar. Reyndu aftur.',
    );
    expect(checkbox.checked).toBe(false);
    errorSpy.mockRestore();
  });

  it('saves read receipt sharing on toggle and reverts if saving fails', async () => {
    seedProfile();
    mocks.setShareReadReceipts.mockImplementationOnce(async (next: boolean) => {
      setProfile({ ...profile()!, shareReadReceipts: next });
    });

    render(() => <AccountOverview onEditProfile={() => {}} />);
    const checkbox = screen.getByRole('checkbox', {
      name: 'Share read receipts',
      description:
        "Lets others see if I've read their messages. When off, I can't see if they've read mine.",
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Read receipt setting saved.',
      ),
    );
    expect(mocks.setShareReadReceipts).toHaveBeenCalledWith(false);
    expect(mocks.setDiscoverable).not.toHaveBeenCalled();
    expect(checkbox.checked).toBe(false);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.setShareReadReceipts.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(checkbox);

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      "Couldn't save changes. Try again.",
    );
    expect(checkbox.checked).toBe(false);
    errorSpy.mockRestore();
  });
});
