import { createSignal } from 'solid-js';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { cleanup, render } from '@solidjs/testing-library';
import type { LoggedInUserProfile } from '../stores/user-profile-store';

const [profileSignal, setProfileSignal] =
  createSignal<LoggedInUserProfile | null>(null);

vi.mock('@auth', () => ({
  AuthControls: () => document.createElement('div'),
  useAuth: () => ({
    user: () => ({ uid: 'user-1', email: null }),
  }),
}));

vi.mock('@features/contacts', () => ({
  AddContactButton: () => document.createElement('button'),
}));

vi.mock('@features/notifications', () => ({
  NotificationsToggle: () => document.createElement('button'),
}));

vi.mock('@features/settings', () => ({
  SettingsButton: () => document.createElement('button'),
}));

vi.mock('@features/call', () => ({
  StartCallButton: () => document.createElement('button'),
}));

vi.mock('@shared/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => (key === 'auth.guest_user' ? 'Guest' : key),
    locale: () => 'en',
  }),
}));

vi.mock('@shared/p2p-context.js', () => ({
  useP2PContext: () => ({
    room: () => null,
  }),
}));

vi.mock('../components/AppLogo', () => ({
  default: () => document.createElement('div'),
}));

vi.mock('../components/InstallButton', () => ({
  default: () => document.createElement('div'),
}));

vi.mock('../stores/user-profile-store.js', () => ({
  getLoggedInUserProfile: () => profileSignal(),
}));

vi.mock('../stores/conversation/conversation-list-state', () => ({
  conversationLabel: () => null,
  conversationListState: () => new Map(),
  conversationPeers: () => [],
}));

describe('TopBar', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    setProfileSignal(null);
  });

  it('shows a neutral placeholder instead of Guest while logged-in profile is unloaded', async () => {
    const { default: TopBar } = await import('./TopBar');

    const { container, unmount } = render(() => (
      <TopBar
        activeView='contacts'
        setActiveView={() => {}}
        isInCall={false}
        showAuthenticatedUi={true}
        visible={true}
      />
    ));

    expect(
      container.querySelector('[data-testid="identity-placeholder"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Guest');

    // Once profile loads, placeholder swaps to the user's IdentityBadge.
    setProfileSignal({
      uid: 'user-1',
      displayName: 'Alice',
      photoURL: null,
      username: 'alice',
      email: null,
      discoverable: true,
      shareReadReceipts: true,
      usernameEditable: true,
    });

    expect(
      container.querySelector('[data-testid="identity-placeholder"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Alice');

    unmount();
  });

  it('shows no identity placeholder when logged out', async () => {
    const { default: TopBar } = await import('./TopBar');

    const { container, unmount } = render(() => (
      <TopBar
        activeView='home'
        setActiveView={() => {}}
        isInCall={false}
        showAuthenticatedUi={false}
        visible={true}
      />
    ));

    expect(
      container.querySelector('[data-testid="identity-placeholder"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Guest');

    unmount();
  });
});
