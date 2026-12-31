import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => {
  const repo = {
    list: vi.fn(),
    patch: vi.fn(),
  };

  return {
    auth: {
      userId: 'user-1',
      token: 'token',
    },
    repo,
  };
});

vi.mock('../auth/index.js', () => ({
  getLoggedInUserId: () => mocks.auth.userId,
  getLoggedInUserToken: () => mocks.auth.token,
}));

vi.mock('../infra/hangvidu-api-url', () => ({
  getHangViduApiBaseUrl: () => 'https://example.test',
}));

vi.mock('../storage/contacts/index.js', () => ({
  createContactsD1Repository: () => mocks.repo,
  createContactsLocalStorageRepository: () => mocks.repo,
}));

function contact(contactId, conversationId) {
  return {
    contactId,
    conversationId,
    displayName: contactId,
    username: contactId,
    savedAt: 1,
    lastInteractionAt: 1,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('contacts-store', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.auth.userId = 'user-1';
  });

  it('labels a contact by their display name, then username', async () => {
    const { getContactLabel } = await import('./contacts-store.js');
    const saved = {
      ...contact('contact-1', null),
      displayName: 'Display name',
      username: 'handle',
    };

    expect(getContactLabel(saved)).toBe('Display name');
    expect(getContactLabel({ ...saved, displayName: '' })).toBe('handle');
  });

  it('does not pin an invalidated hydrate promise across account changes', async () => {
    const staleHydrate = deferred();
    mocks.repo.list
      .mockReturnValueOnce(staleHydrate.promise)
      .mockResolvedValueOnce([contact('contact-1', 'conv-1')])
      .mockResolvedValueOnce([contact('contact-2', 'conv-2')]);

    const store = await import('./contacts-store.js');
    const hydrate = store.hydrateContacts();

    await Promise.resolve();
    await store.reloadContacts();
    mocks.auth.userId = 'user-2';
    staleHydrate.resolve([contact('stale-contact', 'stale-conv')]);
    await hydrate;
    await store.hydrateContacts();

    expect(mocks.repo.list).toHaveBeenCalledTimes(3);
  });
});
