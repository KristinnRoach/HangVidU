import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  wakeCallbacks: new Set(),
  authState: {
    isLoggedIn: true,
    user: {
      uid: 'user-1',
      email: 'crystalquicksand@gmail.com',
    },
  },
  providerSeed: {
    uid: 'user-1',
    displayName: 'Kristinn Roach',
    username: null,
    email: 'crystalquicksand@gmail.com',
    photoURL: 'https://example.test/google-photo.jpg',
  },
  getUserProfile: vi.fn(),
  saveUserProfile: vi.fn(() => Promise.resolve()),
  register: vi.fn(() => Promise.resolve()),
  lookupByEmail: vi.fn(),
  findByEmails: vi.fn(),
  searchByHandle: vi.fn(),
  workerRequest: vi.fn(),
  listeners: new Map(),
}));

vi.mock('../auth/index.js', () => ({
  getAuthState: () => mocks.authState,
  getAuthProviderProfileSeed: () => mocks.providerSeed,
  getLoggedInUserToken: vi.fn(async () => 'token'),
}));

vi.mock('../shared/events/index.js', () => ({
  subscribe: vi.fn((event, handler) => {
    mocks.listeners.set(event, handler);
    return () => mocks.listeners.delete(event);
  }),
}));

vi.mock('@realtime', () => ({
  subscribeToWakeSignals: vi.fn((cb) => {
    mocks.wakeCallbacks.add(cb);
    return () => mocks.wakeCallbacks.delete(cb);
  }),
}));

vi.mock('../infra/firebase-rtdb.js', () => ({
  rtdb: {},
}));

vi.mock('firebase/database', () => ({
  ref: vi.fn((_, path) => path),
  set: vi.fn(() => Promise.resolve()),
}));

vi.mock('../infra/hangvidu-api-url', () => ({
  getHangViduApiBaseUrl: () => 'https://api.test',
}));

vi.mock('@lib/utils/email-hash.js', () => ({
  hashEmail: (email) => `hash:${email}`,
}));

vi.mock('../storage/user/index.js', () => ({
  createUserProfileD1Adapter: vi.fn(() => ({})),
  createUserProfileRepository: vi.fn(() => ({
    getUserProfile: mocks.getUserProfile,
    saveUserProfile: mocks.saveUserProfile,
  })),
  createUserDiscovery: vi.fn(() => ({
    register: mocks.register,
    lookupByEmail: mocks.lookupByEmail,
    findByEmails: mocks.findByEmails,
    searchByHandle: mocks.searchByHandle,
  })),
}));

vi.mock('../storage/worker-request.js', () => ({
  createWorkerRequest: vi.fn(() => mocks.workerRequest),
}));

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('user-profile-store', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.listeners.clear();
    mocks.wakeCallbacks.clear();
    mocks.authState.isLoggedIn = true;
    mocks.authState.user = {
      uid: 'user-1',
      email: 'crystalquicksand@gmail.com',
    };
    mocks.providerSeed = {
      uid: 'user-1',
      displayName: 'Kristinn Roach',
      username: null,
      email: 'crystalquicksand@gmail.com',
      photoURL: 'https://example.test/google-photo.jpg',
    };
    mocks.saveUserProfile.mockResolvedValue(undefined);
    mocks.register.mockResolvedValue(undefined);
    mocks.workerRequest.mockResolvedValue({
      profile: { username: 'crystal_quicksand' },
    });
  });

  it('preserves the server outcome when a contact request is already satisfied', async () => {
    const response = { ok: true, alreadyContacts: true };
    mocks.workerRequest.mockResolvedValue(response);
    const { sendContactRequest } = await import('./user-profile-store.js');
    await expect(sendContactRequest('friend')).resolves.toEqual(response);
  });

  it('uses an existing D1 profile instead of provider profile fields', async () => {
    mocks.workerRequest.mockResolvedValue({
      profile: {
        displayName: 'Crystal Quicksand',
        photoURL: null,
        username: 'crystal_quicksand',
        discoverable: false,
      },
    });

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');

    getLoggedInUserProfile();
    await flushAsync();

    expect(mocks.saveUserProfile).not.toHaveBeenCalled();
    // Per-field seed-only: omit already-stored displayName/username so directory
    // refresh neither resends legacy names nor clobbers concurrent edits, while
    // filling missing photoURL from the provider.
    expect(mocks.register).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: null,
        photoURL: 'https://example.test/google-photo.jpg',
      }),
      { username: null },
    );
    expect(getLoggedInUserProfile()).toEqual({
      uid: 'user-1',
      displayName: 'Crystal Quicksand',
      photoURL: null,
      username: 'crystal_quicksand',
      email: 'crystalquicksand@gmail.com',
      discoverable: false,
      shareReadReceipts: true, // missing from the response: an older Worker
      usernameEditable: true,
    });
  });

  it('seeds provider profile fields only when D1 has no profile data', async () => {
    mocks.workerRequest
      .mockResolvedValueOnce({
        profile: {
          displayName: null,
          photoURL: null,
          username: null,
          discoverable: true,
        },
      })
      .mockResolvedValueOnce({
        profile: { username: 'crystal_quicksand' },
      })
      .mockResolvedValueOnce({
        profile: {
          displayName: 'Kristinn Roach',
          photoURL: 'https://example.test/google-photo.jpg',
          username: 'crystal_quicksand',
          discoverable: true,
        },
      });

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');

    getLoggedInUserProfile();
    await flushAsync();

    expect(mocks.saveUserProfile).toHaveBeenCalledWith({
      uid: 'user-1',
      email: 'crystalquicksand@gmail.com',
      displayName: 'Kristinn Roach',
      photoURL: 'https://example.test/google-photo.jpg',
    });
    expect(mocks.workerRequest).toHaveBeenCalledWith(
      'PUT',
      '/users/me/profile',
      expect.objectContaining({ username: 'kristinn_roach' }),
    );
    expect(getLoggedInUserProfile()?.username).toBe('crystal_quicksand');
  });

  it('aborts hydration without writing fallback defaults when profile read fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.workerRequest.mockRejectedValue(new Error('signal timed out'));

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');

    getLoggedInUserProfile();
    await flushAsync();
    await flushAsync();

    expect(mocks.saveUserProfile).not.toHaveBeenCalled();
    expect(mocks.workerRequest).toHaveBeenCalledTimes(1);
    expect(mocks.workerRequest).toHaveBeenCalledWith(
      'GET',
      '/users/me/profile',
    );
    expect(mocks.register).not.toHaveBeenCalled();
    expect(getLoggedInUserProfile()).toBeNull();
    await flushAsync();
    errorSpy.mockRestore();
  });

  it('deduplicates concurrent profile hydration loads for the same user', async () => {
    const existingProfile = {
      displayName: 'Crystal Quicksand',
      photoURL: 'https://example.test/photo.jpg',
      username: 'crystal_quicksand',
      discoverable: true,
    };
    let resolveProfile;
    mocks.workerRequest
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveProfile = resolve;
        }),
      )
      .mockResolvedValue({ profile: existingProfile });

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');

    // Module setup + two UI reads while in flight should issue only one read.
    getLoggedInUserProfile();
    getLoggedInUserProfile();
    expect(mocks.workerRequest).toHaveBeenCalledTimes(1);

    resolveProfile({ profile: existingProfile });
    await vi.waitFor(() => {
      expect(getLoggedInUserProfile()?.username).toBe('crystal_quicksand');
    });

    expect(mocks.register).toHaveBeenCalledTimes(1);
  });

  it('retries a failed profile load on wake and unsubscribes on logout', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const existingProfile = {
      displayName: 'Crystal Quicksand',
      photoURL: 'https://example.test/photo.jpg',
      username: 'crystal_quicksand',
      discoverable: true,
    };
    mocks.workerRequest
      .mockRejectedValueOnce(new Error('signal timed out'))
      .mockResolvedValue({ profile: existingProfile });

    try {
      const { getLoggedInUserProfile } =
        await import('./user-profile-store.js');

      await vi.waitFor(() => {
        expect(mocks.workerRequest).toHaveBeenCalledTimes(1);
      });
      await flushAsync();
      expect(mocks.wakeCallbacks.size).toBe(1);
      expect(mocks.workerRequest).toHaveBeenCalledTimes(1);

      for (const cb of mocks.wakeCallbacks) cb();
      await vi.waitFor(() => {
        expect(mocks.workerRequest).toHaveBeenCalledTimes(2);
      });
      await vi.waitFor(() => {
        expect(getLoggedInUserProfile()?.username).toBe('crystal_quicksand');
      });

      const callsAfterRecovery = mocks.workerRequest.mock.calls.length;
      // Later wakes are no-ops once the profile is loaded.
      for (const cb of mocks.wakeCallbacks) cb();
      await flushAsync();
      expect(mocks.workerRequest).toHaveBeenCalledTimes(callsAfterRecovery);

      mocks.listeners.get('evt:auth:state:changed')?.({
        state: { isLoggedIn: false, user: null },
      });
      expect(mocks.wakeCallbacks.size).toBe(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('updates a reactive reader that first ran while signed out', async () => {
    const user = mocks.authState.user;
    mocks.authState.isLoggedIn = false;
    mocks.authState.user = null;
    mocks.workerRequest.mockResolvedValue({
      profile: { displayName: 'Alice', username: 'alice_1' },
    });

    // Imported after resetModules so it is the store's Solid instance.
    const { createMemo, createRoot } = await import('solid-js');
    const { getLoggedInUserProfile } = await import('./user-profile-store.js');
    const { name, dispose } = createRoot((dispose) => ({
      name: createMemo(() => getLoggedInUserProfile()?.displayName ?? null),
      dispose,
    }));
    expect(name()).toBeNull();

    mocks.authState.isLoggedIn = true;
    mocks.authState.user = user;
    mocks.listeners.get('evt:auth:state:changed')?.({
      state: { isLoggedIn: true, user },
    });
    await flushAsync();

    expect(name()).toBe('Alice');
    dispose();
  });

  it('invalidates and reloads the cached profile on a direct account switch', async () => {
    mocks.workerRequest.mockResolvedValue({
      profile: {
        displayName: 'Alice',
        photoURL: null,
        username: 'alice_1',
        discoverable: true,
      },
    });

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');
    await flushAsync();
    expect(getLoggedInUserProfile()?.uid).toBe('user-1');

    // Switch UID directly while isLoggedIn stays true.
    mocks.authState.user = { uid: 'user-2', email: 'bob@example.com' };
    mocks.providerSeed = {
      uid: 'user-2',
      displayName: 'Bob',
      username: null,
      email: 'bob@example.com',
      photoURL: null,
    };
    mocks.workerRequest.mockResolvedValue({
      profile: {
        displayName: 'Bob',
        photoURL: null,
        username: 'bob_2',
        discoverable: false,
      },
    });

    // Even before the auth event fires, getter never exposes the old UID.
    expect(getLoggedInUserProfile()).toBeNull();
    mocks.listeners.get('evt:auth:state:changed')?.({
      state: { isLoggedIn: true, user: mocks.authState.user },
    });
    await flushAsync();

    expect(getLoggedInUserProfile()).toMatchObject({
      uid: 'user-2',
      displayName: 'Bob',
      username: 'bob_2',
      discoverable: false,
    });
  });

  it('preserves a concurrent discoverable toggle when a slower profile save finishes', async () => {
    mocks.workerRequest.mockResolvedValue({
      profile: {
        displayName: 'Kristinn',
        photoURL: null,
        username: 'kristinn',
        discoverable: true,
      },
    });

    const { getLoggedInUserProfile, updateOwnProfile, setDiscoverable } =
      await import('./user-profile-store.js');
    await flushAsync();

    let resolveProfileSave;
    mocks.workerRequest
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProfileSave = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true });

    const profileSave = updateOwnProfile({ displayName: 'Kristinn R' });
    await setDiscoverable(false);
    expect(getLoggedInUserProfile()?.discoverable).toBe(false);

    resolveProfileSave({
      profile: {
        displayName: 'Kristinn R',
        photoURL: null,
        username: 'kristinn',
        discoverable: true,
      },
    });
    await profileSave;

    expect(getLoggedInUserProfile()).toMatchObject({
      displayName: 'Kristinn R',
      discoverable: false,
    });
  });

  it('saves the read receipt setting and ignores a stale value from a later profile save', async () => {
    const profile = { displayName: 'Kristinn', username: 'kristinn' };
    mocks.workerRequest.mockResolvedValue({
      profile: { ...profile, shareReadReceipts: true },
    });
    const { getLoggedInUserProfile, updateOwnProfile, setShareReadReceipts } =
      await import('./user-profile-store.js');
    await flushAsync();

    await setShareReadReceipts(false);
    expect(mocks.workerRequest).toHaveBeenLastCalledWith(
      'PUT',
      '/users/me/share-read-receipts',
      { shareReadReceipts: false },
    );
    expect(getLoggedInUserProfile()?.shareReadReceipts).toBe(false);

    // The mocked response still carries the value from before the toggle.
    await updateOwnProfile({ displayName: 'Kristinn' });
    expect(getLoggedInUserProfile()?.shareReadReceipts).toBe(false);
  });

  it('marks username read-only for password accounts and rejects username updates', async () => {
    mocks.authState.user = { uid: 'pw-1', email: null };
    mocks.providerSeed = {
      uid: 'pw-1',
      displayName: 'Alice',
      username: 'alice_pw',
      email: null,
      photoURL: null,
    };
    mocks.workerRequest.mockResolvedValue({
      profile: {
        displayName: 'Alice',
        photoURL: null,
        username: 'alice_pw',
        discoverable: true,
      },
    });

    const { getLoggedInUserProfile, updateOwnProfile } =
      await import('./user-profile-store.js');
    getLoggedInUserProfile();
    await flushAsync();

    expect(getLoggedInUserProfile()?.usernameEditable).toBe(false);
    await expect(updateOwnProfile({ username: 'other_name' })).rejects.toThrow(
      'username_not_editable',
    );
  });

  it('seeds a password account signup username into an empty D1 profile instead of deriving from displayName', async () => {
    mocks.authState.user = { uid: 'pw-new', email: null };
    mocks.providerSeed = {
      uid: 'pw-new',
      displayName: 'Alice Smith',
      username: 'alice_pw',
      email: null,
      photoURL: null,
    };
    mocks.workerRequest
      .mockResolvedValueOnce({
        profile: {
          displayName: null,
          photoURL: null,
          username: null,
          discoverable: true,
        },
      })
      .mockResolvedValueOnce({
        profile: { username: 'alice_pw' },
      })
      .mockResolvedValueOnce({
        profile: {
          displayName: 'Alice Smith',
          photoURL: null,
          username: 'alice_pw',
          discoverable: true,
        },
      });

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');
    await flushAsync();

    expect(mocks.workerRequest).toHaveBeenCalledWith(
      'PUT',
      '/users/me/profile',
      { username: 'alice_pw' },
    );
    expect(getLoggedInUserProfile()).toMatchObject({
      uid: 'pw-new',
      displayName: 'Alice Smith',
      username: 'alice_pw',
      usernameEditable: false,
    });
  });

  it('falls back to a generated handle when a password signup username is taken in D1', async () => {
    mocks.authState.user = { uid: 'pw-new', email: null };
    mocks.providerSeed = {
      uid: 'pw-new',
      displayName: 'Alice Smith',
      username: 'alice',
      email: null,
      photoURL: null,
    };
    mocks.workerRequest
      .mockResolvedValueOnce({
        profile: { displayName: null, photoURL: null, username: null },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('handle_taken'), { status: 409 }),
      )
      .mockResolvedValueOnce({ profile: { username: 'alice_smith' } })
      .mockResolvedValueOnce({
        profile: {
          displayName: 'Alice Smith',
          photoURL: null,
          username: 'alice_smith',
        },
      });

    const { getLoggedInUserProfile, hasLoggedInUserProfileLoadFailed } =
      await import('./user-profile-store.js');
    await flushAsync();

    expect(mocks.workerRequest).toHaveBeenCalledWith(
      'PUT',
      '/users/me/profile',
      { username: 'alice_smith' },
    );
    expect(hasLoggedInUserProfileLoadFailed()).toBe(false);
    expect(getLoggedInUserProfile()?.username).toBe('alice_smith');
  });

  it('updates own profile and discoverable state, ignoring stale responses after logout', async () => {
    mocks.workerRequest.mockResolvedValueOnce({
      profile: {
        displayName: 'Kristinn',
        photoURL: null,
        username: 'kristinn',
        discoverable: true,
      },
    });
    mocks.workerRequest.mockResolvedValueOnce({
      profile: {
        displayName: 'Kristinn',
        photoURL: null,
        username: 'kristinn',
        discoverable: true,
      },
    });

    const { getLoggedInUserProfile, updateOwnProfile, setDiscoverable } =
      await import('./user-profile-store.js');
    getLoggedInUserProfile();
    await flushAsync();

    mocks.workerRequest.mockResolvedValueOnce({
      profile: {
        displayName: 'Kristinn R',
        photoURL: null,
        username: 'kristinn_r',
        discoverable: true,
      },
    });
    await updateOwnProfile({
      displayName: '  Kristinn R  ',
      username: ' Kristinn_R ',
    });
    expect(mocks.workerRequest).toHaveBeenLastCalledWith(
      'PUT',
      '/users/me/profile',
      { displayName: 'Kristinn R', username: 'kristinn_r' },
    );
    expect(getLoggedInUserProfile()).toMatchObject({
      displayName: 'Kristinn R',
      username: 'kristinn_r',
    });

    mocks.workerRequest.mockResolvedValueOnce({ ok: true });
    await setDiscoverable(false);
    expect(mocks.workerRequest).toHaveBeenLastCalledWith(
      'PUT',
      '/users/me/discoverable',
      { discoverable: false },
    );
    expect(getLoggedInUserProfile()?.discoverable).toBe(false);

    let resolveLateWrite;
    mocks.workerRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateWrite = resolve;
        }),
    );
    const pending = updateOwnProfile({ displayName: 'Late Write' });
    mocks.authState.user = { uid: 'user-2', email: 'other@example.com' };
    resolveLateWrite({
      profile: {
        displayName: 'Late Write',
        photoURL: null,
        username: 'kristinn_r',
        discoverable: false,
      },
    });
    await expect(pending).resolves.toBeNull();
    // Stale user-1 write neither leaks onto user-2 nor overwrites user-1's cache.
    expect(getLoggedInUserProfile()).toBeNull();
    mocks.authState.user = {
      uid: 'user-1',
      email: 'crystalquicksand@gmail.com',
    };
    expect(getLoggedInUserProfile()?.displayName).toBe('Kristinn R');
  });

  it('shares one in-flight load so overlapping reads claim a handle once', async () => {
    mocks.workerRequest.mockImplementation(async (method) =>
      method === 'GET'
        ? { profile: { displayName: null, photoURL: null, username: null } }
        : { profile: { username: 'kristinn_roach' } },
    );

    // Importing starts the startup load; this read is a concurrent cache miss.
    const { getLoggedInUserProfile } = await import('./user-profile-store.js');
    getLoggedInUserProfile();
    await flushAsync();

    const handleClaims = mocks.workerRequest.mock.calls.filter(
      ([method, path, body]) =>
        method === 'PUT' && path === '/users/me/profile' && body?.username,
    );
    expect(handleClaims).toHaveLength(1);
  });

  it('stops handle claim retries once the account changes', async () => {
    let rejectFirstClaim;
    mocks.workerRequest
      .mockResolvedValueOnce({
        profile: { displayName: null, photoURL: null, username: null },
      })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirstClaim = reject;
          }),
      );

    await import('./user-profile-store.js');
    await flushAsync();

    mocks.authState.user = { uid: 'user-2', email: 'bob@example.com' };
    rejectFirstClaim(Object.assign(new Error('conflict'), { status: 409 }));
    await flushAsync();

    const handleClaims = mocks.workerRequest.mock.calls.filter(
      ([method, path, body]) =>
        method === 'PUT' && path === '/users/me/profile' && body?.username,
    );
    expect(handleClaims).toHaveLength(1);
  });

  it('drops a hydration from an earlier login after an A -> B -> A switch', async () => {
    let resolveFirstRead;
    mocks.workerRequest
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRead = resolve;
          }),
      )
      .mockResolvedValue({
        profile: { displayName: 'Saved', photoURL: null, username: 'saved' },
      });

    const { getLoggedInUserProfile } = await import('./user-profile-store.js');
    const userA = { ...mocks.authState.user };
    const switchTo = (user) => {
      mocks.authState.user = user;
      mocks.listeners.get('evt:auth:state:changed')?.({
        state: { isLoggedIn: true, user },
      });
    };
    switchTo({ uid: 'user-2', email: 'bob@example.com' });
    switchTo(userA);
    await flushAsync();
    expect(getLoggedInUserProfile()?.username).toBe('saved');

    // The first A hydration read an empty profile before the switches.
    resolveFirstRead({
      profile: { displayName: null, photoURL: null, username: null },
    });
    await flushAsync();

    const handleClaims = mocks.workerRequest.mock.calls.filter(
      ([method, path, body]) =>
        method === 'PUT' && path === '/users/me/profile' && body?.username,
    );
    expect(handleClaims).toHaveLength(0);
    expect(mocks.saveUserProfile).not.toHaveBeenCalled();
    expect(getLoggedInUserProfile()?.username).toBe('saved');
  });

  it('reports a failed load and reloads only on retry', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.workerRequest.mockRejectedValueOnce(new Error('network down'));

    const {
      getLoggedInUserProfile,
      hasLoggedInUserProfileLoadFailed,
      retryLoggedInUserProfileLoad,
    } = await import('./user-profile-store.js');
    await flushAsync();

    expect(hasLoggedInUserProfileLoadFailed()).toBe(true);
    expect(getLoggedInUserProfile()).toBeNull();
    expect(mocks.workerRequest).toHaveBeenCalledTimes(1);

    mocks.workerRequest.mockResolvedValue({
      profile: {
        displayName: 'Kristinn',
        photoURL: null,
        username: 'kristinn',
      },
    });
    retryLoggedInUserProfileLoad();
    expect(hasLoggedInUserProfileLoadFailed()).toBe(false);
    await flushAsync();

    expect(getLoggedInUserProfile()?.username).toBe('kristinn');
    expect(hasLoggedInUserProfileLoadFailed()).toBe(false);
    errorSpy.mockRestore();
  });
});
