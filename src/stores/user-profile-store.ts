// Wiring layer for user profiles and lookup indexes. `stores` is the only layer
// allowed to import both storage and auth, so the bearer-token provider is
// injected here and the D1-backed repo/discovery singletons are built lazily.

import { ref, set } from 'firebase/database';
import { createSignal } from 'solid-js';
import { convertToEnglishLetters } from '../../shared/utils/transliteration.js';
import { DISPLAY_NAME_MAX_LENGTH } from '../../shared/constants';

import {
  getAuthProviderProfileSeed,
  getAuthState,
  getLoggedInUserToken,
} from '@auth';
import { rtdb } from '@infra/firebase-rtdb.js';
import { getHangViduApiBaseUrl } from '@infra/hangvidu-api-url.js';
import { hashEmail } from '@lib/utils/email-hash.js';
import { subscribeToWakeSignals } from '@realtime';
import { subscribe } from '@shared/events/index.js';
import {
  createUserProfileRepository,
  createUserProfileD1Adapter,
  createUserDiscovery,
} from '@storage/user';
import { createWorkerRequest } from '@storage/worker-request.js';

type AuthUser = {
  uid: string;
  email: string | null;
};

type AuthProviderProfileSeed = AuthUser & {
  displayName: string | null;
  username: string | null;
  photoURL: string | null;
};

type UserLike = {
  uid?: string;
  displayName?: string | null;
  username?: string | null;
  email?: string | null;
  photoURL?: string | null;
};

export type UserProfile = {
  displayName?: string | null;
  photoURL?: string | null;
  username?: string | null;
  discoverable?: boolean;
  shareReadReceipts?: boolean;
};

export type UserSearchResult = {
  uid: string;
  displayName: string;
  photoURL?: string | null;
  username?: string | null;
};

export type LoggedInUserProfile = {
  uid: string;
  displayName: string | null;
  photoURL: string | null;
  username: string | null;
  email: string | null;
  discoverable: boolean;
  shareReadReceipts: boolean;
  usernameEditable: boolean;
};

export type OwnProfilePatch = {
  displayName?: string;
  username?: string;
};

type ProfileRepo = {
  getUserProfile(userId: string): Promise<UserProfile | null>;
  saveUserProfile(user: UserLike): Promise<void>;
};
type Discovery = {
  register(
    user: {
      uid: string;
      email: string;
      displayName?: string | null;
      photoURL?: string | null;
    },
    opts?: { username?: string | null },
  ): Promise<void>;
  lookupByEmail(
    email: string,
  ): Promise<
    | { status: 'found'; user: UserSearchResult }
    | { status: 'not_found'; user: null }
    | { status: 'lookup_error'; user: null; error: unknown }
  >;
  findByEmails(emails: string[]): Promise<unknown>;
  searchByHandle(handle: string): Promise<UserSearchResult[]>;
};
type WorkerRequest = ReturnType<typeof createWorkerRequest>;

let profileRepo: ProfileRepo | null = null;
function getProfileRepo() {
  if (profileRepo) return profileRepo;
  profileRepo = createUserProfileRepository(
    // JS/TS boundary: the repository's JSDoc types the adapter's save() as
    // (user: unknown), but the D1 adapter takes a concrete shape — structurally
    // a superset, so the cast just bridges the untyped factory's loose param.
    createUserProfileD1Adapter({
      baseUrl: getHangViduApiBaseUrl(),
      getToken: getLoggedInUserToken,
    }) as never,
  ) as ProfileRepo;
  return profileRepo;
}

let discovery: Discovery | null = null;
function getDiscovery() {
  return (discovery ??= createUserDiscovery({
    baseUrl: getHangViduApiBaseUrl(),
    getToken: getLoggedInUserToken,
  }) as Discovery);
}

let request: WorkerRequest | null = null;
function getRequest() {
  return (request ??= createWorkerRequest({
    baseUrl: getHangViduApiBaseUrl(),
    getToken: getLoggedInUserToken,
  }));
}

const [loggedInUserProfile, setLoggedInUserProfile] =
  createSignal<LoggedInUserProfile | null>(null);
const [profileLoadFailedUid, setProfileLoadFailedUid] = createSignal<
  string | null
>(null);
let profileLoad: {
  uid: string;
  promise: Promise<LoggedInUserProfile | null>;
} | null = null;
let subscribedToAuth = false;
let unsubscribeProfileWake: (() => void) | undefined;

function logProfileLoadFailure(error: unknown) {
  console.error(
    '[user-profile-store] Failed to load logged-in profile:',
    error,
  );
}

function currentAuthUid() {
  return (getAuthState().user as AuthUser | null)?.uid ?? null;
}

export function getLoggedInUserProfile(): LoggedInUserProfile | null {
  // Read before the uid check so callers that run while signed out still update.
  const cached = loggedInUserProfile();
  const uid = currentAuthUid();
  if (!uid) return null;
  if (cached && cached.uid === uid) return cached;
  // After a failure, wait for an explicit retry instead of reloading on every read.
  if (profileLoadFailedUid() !== uid) {
    void loadLoggedInUserProfile().catch(logProfileLoadFailure);
  }
  return null;
}

export function hasLoggedInUserProfileLoadFailed(): boolean {
  const uid = currentAuthUid();
  return !!uid && profileLoadFailedUid() === uid;
}

export function retryLoggedInUserProfileLoad(): void {
  setProfileLoadFailedUid(null);
  void loadLoggedInUserProfile().catch(logProfileLoadFailure);
}

// One hydration per login at a time: each hydration claims a handle from its
// own earlier read, so an overlapping slower one could overwrite a username the
// user saved after the faster one finished. A hydration stays current only
// while it owns `profileLoad`; an account change releases the slot, so an
// A -> B -> A switch can't revive the first A hydration.
function loadLoggedInUserProfile(): Promise<LoggedInUserProfile | null> {
  const user = getAuthState().user as AuthUser | null;
  if (!user?.uid) {
    profileLoad = null;
    setLoggedInUserProfile(null);
    return Promise.resolve(null);
  }
  if (profileLoad?.uid === user.uid) return profileLoad.promise;

  const load = { uid: user.uid } as NonNullable<typeof profileLoad>;
  const isCurrent = () => profileLoad === load && isCurrentAuthUser(user);
  profileLoad = load;
  load.promise = hydrateLoggedInUserProfile(user, isCurrent)
    .then((loaded) => {
      if (loaded) setProfileLoadFailedUid(null);
      return loaded;
    })
    .catch((error: unknown) => {
      if (isCurrent()) setProfileLoadFailedUid(user.uid);
      throw error;
    })
    .finally(() => {
      if (profileLoad === load) profileLoad = null;
    });
  return load.promise;
}

function isCurrentAuthUser(user: AuthUser) {
  return (getAuthState().user as AuthUser | null)?.uid === user.uid;
}

async function fetchOwnProfile(): Promise<UserProfile | null> {
  const { profile } = await getRequest()('GET', '/users/me/profile');
  return (profile as UserProfile | null) ?? null;
}

async function hydrateLoggedInUserProfile(
  user: AuthUser,
  isCurrent: () => boolean,
): Promise<LoggedInUserProfile | null> {
  const seed = getAuthProviderProfileSeed() ?? {
    uid: user.uid,
    displayName: null,
    username: null,
    email: user.email,
    photoURL: null,
  };
  const seededDisplayName =
    seed.displayName?.trim().slice(0, DISPLAY_NAME_MAX_LENGTH) || null;
  let profile = await fetchOwnProfile();
  // The writes below hit /users/me/* using the *current* auth token, so a user
  // switch during any await would PUT this (old) user's seed onto the new user.
  // Re-check the session after each async boundary and bail if it moved on.
  if (!isCurrent()) return null;

  // D1 is the source of truth: only send provider seed fields when D1 lacks
  // them. Omitting already-stored fields avoids resending legacy >80-char
  // names via PUT /users/me/profile's COALESCE.
  const writeSeed = {
    ...seed,
    displayName: profile?.displayName ?? seededDisplayName,
    photoURL: profile?.photoURL ?? seed.photoURL,
  };
  const missingProfileSeed = {
    uid: user.uid,
    email: user.email,
    displayName: profile?.displayName ? null : seededDisplayName,
    photoURL: profile?.photoURL ? null : seed.photoURL,
  };

  if (!profile?.displayName && !profile?.photoURL) {
    await savePublicUserProfile(missingProfileSeed);
  }
  if (!isCurrent()) return null;

  const { handle } = await ensureHandle(
    writeSeed,
    profile?.username,
    isCurrent,
  );
  if (!isCurrent()) return null;
  if (user.email) {
    await syncLoggedInUserEmailLookup(writeSeed, missingProfileSeed, {
      username: handle,
    });
  }
  if (!isCurrent()) return null;

  profile = await fetchOwnProfile();
  const next: LoggedInUserProfile = {
    uid: user.uid,
    displayName: profile?.displayName ?? null,
    photoURL: profile?.photoURL ?? null,
    username: profile?.username ?? handle ?? null,
    email: user.email,
    discoverable: profile?.discoverable ?? true,
    // Missing on responses from a Worker that predates the setting.
    shareReadReceipts: profile?.shareReadReceipts ?? true,
    // Password accounts authenticate with a synthetic email derived from their
    // signup username, so editing their D1 username would diverge from sign-in.
    usernameEditable: !seed.username,
  };
  // Don't clobber a newer profile (or null) with this stale session's data.
  if (!isCurrent()) return null;
  setLoggedInUserProfile(next);
  return next;
}

function startProfileWakeRetry() {
  if (unsubscribeProfileWake) return;
  unsubscribeProfileWake = subscribeToWakeSignals(() => {
    const uid = currentAuthUid();
    if (!uid || !getAuthState().isLoggedIn) return;
    const cached = loggedInUserProfile();
    if (cached && cached.uid === uid) return;
    retryLoggedInUserProfileLoad();
  });
}

function stopProfileWakeRetry() {
  unsubscribeProfileWake?.();
  unsubscribeProfileWake = undefined;
}

function setupLoggedInUserProfileSync() {
  if (subscribedToAuth) return;
  subscribedToAuth = true;

  // Subscribe to canonical state changes so login, logout, and direct UID
  // switches while isLoggedIn stays true all invalidate and reload cleanly.
  subscribe(
    'evt:auth:state:changed',
    (payload?: {
      state?: { isLoggedIn?: boolean; user?: AuthUser | null };
    }) => {
      const auth = payload?.state ?? getAuthState();
      const uid = auth?.isLoggedIn ? (auth.user?.uid ?? null) : null;
      if (profileLoad && profileLoad.uid !== uid) profileLoad = null;
      if (!uid) {
        stopProfileWakeRetry();
        profileLoad = null;
        setLoggedInUserProfile(null);
        return;
      }
      startProfileWakeRetry();
      const cached = loggedInUserProfile();
      if (cached && cached.uid !== uid) {
        setLoggedInUserProfile(null);
      }
      if (!cached || cached.uid !== uid) {
        void loadLoggedInUserProfile().catch(logProfileLoadFailure);
      }
    },
  );

  if (getAuthState().isLoggedIn) {
    startProfileWakeRetry();
    void loadLoggedInUserProfile().catch(logProfileLoadFailure);
  }
}

setupLoggedInUserProfileSync();

export function getUserProfileById(userId: string) {
  return getProfileRepo().getUserProfile(userId);
}

export function savePublicUserProfile(user: UserLike) {
  return getProfileRepo().saveUserProfile(user);
}

export async function updateOwnProfile(
  patch: OwnProfilePatch,
): Promise<LoggedInUserProfile | null> {
  const user = getAuthState().user as AuthUser | null;
  if (!user?.uid) throw new Error('user required');

  const current = loggedInUserProfile();
  const usernameEditable =
    current?.uid === user.uid
      ? current.usernameEditable
      : !getAuthProviderProfileSeed()?.username;

  const body: { displayName?: string; username?: string } = {};
  if (patch.displayName !== undefined) {
    body.displayName = patch.displayName.trim();
  }
  if (patch.username !== undefined) {
    if (!usernameEditable) {
      throw new Error('username_not_editable');
    }
    body.username = patch.username.trim().toLowerCase();
  }

  const { profile } = await getRequest()('PUT', '/users/me/profile', body);
  if (!isCurrentAuthUser(user)) return null;

  const saved = (profile as UserProfile | null) ?? null;
  const base =
    loggedInUserProfile()?.uid === user.uid ? loggedInUserProfile() : null;
  const next: LoggedInUserProfile = {
    uid: user.uid,
    displayName:
      saved?.displayName ?? body.displayName ?? base?.displayName ?? null,
    photoURL: saved?.photoURL ?? base?.photoURL ?? null,
    username: saved?.username ?? body.username ?? base?.username ?? null,
    email: user.email,
    // PUT /users/me/profile never changes these settings; keep the latest cached
    // values so a slower profile save can't undo a concurrent toggle.
    discoverable: base?.discoverable ?? saved?.discoverable ?? true,
    shareReadReceipts:
      base?.shareReadReceipts ?? saved?.shareReadReceipts ?? true,
    usernameEditable,
  };
  setLoggedInUserProfile(next);
  return next;
}

async function saveProfileSetting(
  path: string,
  setting: { discoverable: boolean } | { shareReadReceipts: boolean },
): Promise<void> {
  const user = getAuthState().user as AuthUser | null;
  if (!user?.uid) throw new Error('user required');

  await getRequest()('PUT', path, setting);
  if (isCurrentAuthUser(user)) {
    setLoggedInUserProfile((prev) =>
      prev && prev.uid === user.uid ? { ...prev, ...setting } : prev,
    );
  }
}

export function setDiscoverable(discoverable: boolean): Promise<void> {
  return saveProfileSetting('/users/me/discoverable', { discoverable });
}

export function setShareReadReceipts(
  shareReadReceipts: boolean,
): Promise<void> {
  return saveProfileSetting('/users/me/share-read-receipts', {
    shareReadReceipts,
  });
}

async function claimUsername(user: UserLike, username: string) {
  if (!user?.uid) throw new Error('user required');
  const body: { username: string; emailHash?: string } = { username };
  if (user.email) body.emailHash = hashEmail(user.email);
  const { profile } = await getRequest()('PUT', '/users/me/profile', body);
  return profile ?? null;
}

/**
 * Derive a default handle from the user's display name / email / uid, normalized
 * to the handle charset (lowercase, 3–20 of [a-z0-9_]). `suffix` is appended for
 * collision retries. Shared by the login auto-assign and the worker's search
 * normalization (romanizes first: Davíð → david).
 */
function suggestHandle(user: UserLike, suffix = '') {
  const source =
    user?.displayName || user?.email?.split('@')[0] || user?.uid || '';
  const base = convertToEnglishLetters(source)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, Math.max(3, 20 - String(suffix).length));
  return `${(base || 'user').padEnd(3, '_')}${suffix}`.slice(0, 20);
}

/**
 * Guarantee the account has a handle (the "username always required" invariant).
 * No-op when one already exists (password accounts, returning users). Otherwise
 * derive a default and claim it, retrying with a random suffix on a soft
 * collision (409). Returns the resulting handle, or null if none could be set.
 */
// Unbiased 10..99, via rejection sampling so we don't skew handle suffixes
// (and to satisfy CodeQL's biased-crypto-random rule).
function randomSuffix(): number {
  const limit = Math.floor(0xffffffff / 90) * 90;
  const buf = new Uint32Array(1);
  let x = 0;
  do {
    globalThis.crypto.getRandomValues(buf);
    const value = buf[0];
    if (value === undefined) continue;
    x = value;
  } while (x >= limit);
  return 10 + (x % 90);
}

async function ensureHandle(
  user: UserLike,
  existingUsername: string | null | undefined,
  isCurrent: () => boolean,
) {
  if (!user?.uid) return { handle: null, assigned: false };
  if (existingUsername) return { handle: existingUsername, assigned: false };

  // Claims PUT with the current session's token, so stop once the login
  // changes; otherwise a retry would write this user's handle onto the next.
  // Password accounts prefer their signup username. Signup only checks the
  // Firebase synthetic-email namespace, so D1 may already hold it for another
  // account; on 409 fall back to a generated handle.
  if (user.username) {
    if (!isCurrent()) return { handle: null, assigned: false };
    try {
      const saved = await claimUsername(user, user.username);
      return { handle: saved?.username ?? user.username, assigned: true };
    } catch (error) {
      if ((error as { status?: number })?.status !== 409) throw error;
    }
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    if (!isCurrent()) return { handle: null, assigned: false };
    const suffix = attempt === 0 ? '' : String(randomSuffix());
    try {
      const saved = await claimUsername(user, suggestHandle(user, suffix));
      return { handle: saved?.username ?? null, assigned: true };
    } catch (error) {
      if ((error as { status?: number })?.status !== 409) throw error;
    }
  }
  return { handle: null, assigned: false };
}

async function syncLoggedInUserEmailLookup(
  user: AuthProviderProfileSeed,
  missingD1Seed: {
    uid: string;
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
  },
  opts: { username?: string | null } = {},
) {
  // Keep D1's email-hash/missing-seed fields current without re-sending already
  // stored displayName/username values.
  if (missingD1Seed.email) {
    await getDiscovery().register(
      { ...missingD1Seed, email: missingD1Seed.email },
      { username: null },
    );
  }

  // Legacy RTDB usersByEmail: NOT migratable yet. signInWithUsernameOrEmail resolves
  // email→handle by reading this node BEFORE the user is authenticated, so it
  // can't use the token-gated D1 lookup. Keep writing it until password email
  // login moves off the pre-auth read. ponytail: dual-write, drop the RTDB half
  // once a public (token-less) handle-resolve endpoint exists.
  if (user?.uid && user?.email) {
    const entry: {
      uid: string;
      displayName: string;
      photoURL: string | null;
      registeredAt: number;
      username?: string;
    } = {
      uid: user.uid,
      displayName: user.displayName || 'Anonymous',
      photoURL: user.photoURL || null,
      registeredAt: Date.now(),
    };
    if (opts?.username) entry.username = opts.username;
    await set(ref(rtdb, `usersByEmail/${hashEmail(user.email)}`), entry);
  }
}

export function lookupRegisteredUserByEmail(email: string) {
  return getDiscovery().lookupByEmail(email);
}

export function findRegisteredUsersByEmails(emails: string[]) {
  return getDiscovery().findByEmails(emails);
}

/** Handle search for the add-contact profile search box. */
export function searchUsersByHandle(handle: string) {
  return getDiscovery().searchByHandle(handle);
}

export async function sendContactRequest(toId: string) {
  return getRequest()('POST', '/contact-requests', { toId });
}

export async function listIncomingContactRequests() {
  const { requests } = await getRequest()('GET', '/contact-requests');
  return Array.isArray(requests) ? requests : [];
}

export async function listOutgoingContactRequests() {
  const { requests } = await getRequest()(
    'GET',
    '/contact-requests?direction=outgoing',
  );
  return Array.isArray(requests) ? requests : [];
}

export async function acceptContactRequest(fromId: string) {
  return getRequest()(
    'POST',
    `/contact-requests/${encodeURIComponent(fromId)}/accept`,
  );
}

export async function declineContactRequest(fromId: string) {
  return getRequest()(
    'POST',
    `/contact-requests/${encodeURIComponent(fromId)}/decline`,
  );
}

export async function connectReferral(referrerId: string) {
  return getRequest()('POST', '/referrals/connect', { referrerId });
}
