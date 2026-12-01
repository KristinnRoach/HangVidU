import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  authHandlers: new Map(),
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
}));

vi.mock('../auth/index.js', () => ({
  getAuthState: () => mocks.authState,
  getAuthProviderProfileSeed: () => mocks.providerSeed,
  getLoggedInUserToken: vi.fn(async () => 'token'),
}));

vi.mock('../shared/events/index.js', () => ({
  subscribe: vi.fn((eventName, handler) => {
    mocks.authHandlers.set(eventName, handler);
    return () => mocks.authHandlers.delete(eventName);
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
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('user-profile-store', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.authHandlers.clear();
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
    // Per-field seed-only: the write preserves the existing D1 displayName
    // (not the provider's 'Kristinn Roach'), but fills photoURL from the
    // provider since D1 had none.
    expect(mocks.register).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Crystal Quicksand',
        photoURL: 'https://example.test/google-photo.jpg',
      }),
      expect.anything(),
    );
    expect(getLoggedInUserProfile()).toEqual({
      uid: 'user-1',
      displayName: 'Crystal Quicksand',
      photoURL: null,
      username: 'crystal_quicksand',
      email: 'crystalquicksand@gmail.com',
      discoverable: false,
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

    expect(mocks.saveUserProfile).toHaveBeenCalledWith(mocks.providerSeed);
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

      mocks.authHandlers.get('evt:auth:session:logged-out')?.();
      expect(mocks.wakeCallbacks.size).toBe(0);
    } finally {
      errorSpy.mockRestore();
    }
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
    expect(getLoggedInUserProfile()?.displayName).toBe('Kristinn R');
  });
});
