import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { render, cleanup } from '@solidjs/testing-library';

const mocks = vi.hoisted(() => ({
  byId: {},
  seeded: true,
  seedError: null,
  connectivity: 'online',
  activity: new Map(),
  watchUserPresence: vi.fn(() => () => {}),
  dispatchCommand: vi.fn(),
  openConversation: vi.fn(),
  refreshConversationListState: vi.fn(),
}));

vi.mock('@stores/connectivity-store', () => ({
  connectivityStatus: () => mocks.connectivity,
}));

vi.mock('../stores/contacts-store.js', () => ({
  getContactsStore: () => ({
    get byId() {
      return mocks.byId;
    },
  }),
  getContactById: (contactId) => mocks.byId[contactId] ?? null,
  getContactLabel: (contact) =>
    contact.nickname || contact.displayName || contact.username || null,
}));

// Partial mock: keep the real conversationLabel/conversationPeers derivations.
vi.mock(
  '../stores/conversation/conversation-list-state',
  async (importOriginal) => ({
    ...(await importOriginal()),
    conversationListState: () => mocks.activity,
    conversationListSeeded: () => mocks.seeded,
    conversationListSeedError: () => mocks.seedError,
    refreshConversationListState: mocks.refreshConversationListState,
    getLastReadAt: () => 0,
  }),
);

vi.mock('../auth/index.js', () => ({
  getLoggedInUserId: () => 'me',
  getLoggedInUserToken: () => null,
}));

vi.mock('../stores/conversation/conversation-store', () => ({
  openConversation: mocks.openConversation,
  selection: () => null,
}));

// Stub the call feature's public surface (the barrel), not its internals.
// StartCallButton needs CallHandshakeProvider context we don't render here.
vi.mock('../features/call/index.js', () => ({
  StartCallButton: () => {
    const el = document.createElement('button');
    el.className = 'contact-call-btn';
    return el;
  },
}));

vi.mock('../features/presence/index.js', () => ({
  PresenceIndicator: () => document.createElement('span'),
  watchUserPresence: mocks.watchUserPresence,
}));

vi.mock('../shared/events/index.js', () => ({
  dispatchCommand: mocks.dispatchCommand,
  subscribe: vi.fn(() => () => {}),
}));

vi.mock('../shared/i18n', () => ({
  t: vi.fn((key) => key),
  useI18n: () => ({
    t: (key) => key,
    locale: () => 'en',
  }),
  onLocaleChange: vi.fn(() => () => {}),
}));

function contact(contactId, nickname) {
  return {
    contactId,
    nickname,
    displayName: null,
    username: null,
    conversationId: null,
    savedAt: 0,
    lastInteractionAt: 0,
  };
}

describe('ConversationsList', { timeout: 60000 }, () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.byId = {
      'contact-1': contact('contact-1', 'Alice'),
      'contact-2': contact('contact-2', 'Bob'),
    };
    mocks.seeded = true;
    mocks.seedError = null;
    mocks.connectivity = 'online';
    mocks.activity = new Map([
      [
        'conversation-1',
        {
          conversationId: 'conversation-1',
          kind: 'direct',
          title: null,
          members: [{ user_id: 'me' }, { user_id: 'contact-1' }],
          latestSentAt: 100,
          latestSenderId: 'me',
        },
      ],
      [
        'conversation-2',
        {
          conversationId: 'conversation-2',
          kind: 'direct',
          title: null,
          members: [{ user_id: 'me' }, { user_id: 'contact-2' }],
          latestSentAt: 50,
          latestSenderId: 'contact-2',
        },
      ],
    ]);
  });

  it('renders a row per conversation from hydrated state', async () => {
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    const { container, unmount } = render(() => <ConversationsList />);

    const rows = container.querySelectorAll('.conversation-entry');
    expect(rows.length).toBe(2);
    expect(container.textContent).toContain('Alice');
    expect(container.textContent).toContain('Bob');

    unmount();
  });

  it('renders loading state before hydrated empty state', async () => {
    mocks.byId = {};
    mocks.seeded = false;
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    const { container, unmount } = render(() => <ConversationsList />);

    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.textContent).not.toContain('contact.none');

    unmount();
  });

  it('renders an error alert with retry when initial seed fails', async () => {
    mocks.byId = {};
    mocks.seeded = false;
    mocks.seedError = new Error('signal timed out');
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    const { container, unmount } = render(() => <ConversationsList />);

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('conversations.load_error');
    expect(container.querySelector('[role="status"]')).toBeNull();

    const retryBtn = alert?.querySelector('button');
    retryBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(mocks.refreshConversationListState).toHaveBeenCalledOnce();

    unmount();
  });

  it('uses offline and unreachable copy for initial seed errors', async () => {
    mocks.byId = {};
    mocks.seeded = false;
    mocks.seedError = new Error('signal timed out');
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    mocks.connectivity = 'offline';
    const offlineRender = render(() => <ConversationsList />);
    expect(
      offlineRender.container.querySelector('[role="alert"]')?.textContent,
    ).toContain('connectivity.load_error_offline');
    offlineRender.unmount();

    mocks.connectivity = 'unreachable';
    const unreachableRender = render(() => <ConversationsList />);
    expect(
      unreachableRender.container.querySelector('[role="alert"]')?.textContent,
    ).toContain('connectivity.load_error_unreachable');
    unreachableRender.unmount();
  });

  it('opens the direct conversation on row click', async () => {
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    const { container, unmount } = render(() => <ConversationsList />);

    const firstContactName = container.querySelector('.contact-name');
    firstContactName?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mocks.openConversation).toHaveBeenCalledWith('conversation-1', {
      displayUI: true,
    });

    unmount();
  });

  it('sorts active conversations first and marks unread rows', async () => {
    mocks.activity = new Map([
      [
        'conversation-1',
        {
          conversationId: 'conversation-1',
          kind: 'direct',
          title: null,
          members: [{ user_id: 'me' }, { user_id: 'contact-1' }],
          latestSentAt: 100,
          latestSenderId: 'me',
        },
      ],
      [
        'conversation-2',
        {
          conversationId: 'conversation-2',
          kind: 'direct',
          title: null,
          members: [{ user_id: 'me' }, { user_id: 'contact-2' }],
          latestSentAt: 200,
          latestSenderId: 'contact-2',
        },
      ],
    ]);
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    const { container, unmount } = render(() => <ConversationsList />);
    const rows = [...container.querySelectorAll('.conversation-entry')];

    expect(
      rows.map((row) => row.querySelector('.contact-name')?.textContent),
    ).toEqual(['Bob', 'Alice']);
    expect(rows[0].querySelector('.unread-badge')).not.toBeNull();
    expect(rows[1].querySelector('.unread-badge')).toBeNull();

    unmount();
  });

  it('renders an unread group row without self, call, or presence controls', async () => {
    mocks.activity = new Map([
      [
        'group-1',
        {
          conversationId: 'group-1',
          kind: 'group',
          title: null,
          members: [
            { user_id: 'me', display_name: 'Me' },
            { user_id: 'contact-1', display_name: 'Alice' },
            { user_id: 'contact-2', display_name: 'Bob' },
          ],
          latestSentAt: 300,
          latestSenderId: 'contact-2',
        },
      ],
    ]);
    const { default: ConversationsList } =
      await import('./ConversationsList.tsx');

    const { container, unmount } = render(() => <ConversationsList />);
    const row = container.querySelector('.conversation-entry');

    expect(row?.textContent).toContain('Alice, Bob');
    expect(row?.textContent).not.toContain('Me');
    expect(row?.querySelector('.unread-badge')).not.toBeNull();
    expect(row?.querySelector('.contact-call-btn')).toBeNull();
    expect(row?.querySelector('.presence-indicator')).toBeNull();

    unmount();
  });
});
