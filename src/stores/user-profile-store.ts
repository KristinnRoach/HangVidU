// Wiring layer for user profiles and lookup indexes. `stores` is the only layer
// allowed to import both storage and auth, so the bearer-token provider is
// injected here and the D1-backed repo/discovery singletons are built lazily.

import { ref, set } from 'firebase/database';
import { createSignal } from 'solid-js';
import { convertToEnglishLetters } from '../../shared/utils/transliteration.js';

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
  email?: string | null;
  photoURL?: string | null;
};

export type UserProfile = {
  displayName?: string | null;
  photoURL?: string | null;
  username?: string | null;
  discoverable?: boolean;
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
let subscribedToAuth = false;
let unsubscribeProfileWake: (() => void) | undefined;
let inflightProfileLoad: {
  uid: string;
  promise: Promise<LoggedInUserProfile | null>;
} | null = null;

function logProfileLoadFailure(error: unknown) {
  console.error(
    '[user-profile-store] Failed to load logged-in profile:',
    error,
  );
}

export function getLoggedInUserProfile(): LoggedInUserProfile | null {
  const cached = loggedInUserProfile();
  if (!cached) {
    void loadLoggedInUserProfile().catch(logProfileLoadFailure);
  }
  return cached;
}

// Single-flight per uid so concurrent callers (TopBar read + login event)
// share one hydration pass instead of firing duplicate reads and PUT writes.
async function loadLoggedInUserProfile(): Promise<LoggedInUserProfile | null> {
  const user = getAuthState().user as AuthUser | null;
  if (!user?.uid) {
    inflightProfileLoad = null;
    setLoggedInUserProfile(null);
    return null;
  }
  if (inflightProfileLoad?.uid === user.uid) {
    return inflightProfileLoad.promise;
  }
  const promise = hydrateLoggedInUserProfile(user).finally(() => {
    if (inflightProfileLoad?.promise === promise) {
      inflightProfileLoad = null;
    }
  });
  inflightProfileLoad = { uid: user.uid, promise };
  return promise;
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
): Promise<LoggedInUserProfile | null> {
  const seed = getAuthProviderProfileSeed() ?? {
    uid: user.uid,
    displayName: null,
    username: null,
    email: user.email,
    photoURL: null,
  };
  let profile = await fetchOwnProfile();
  // The writes below hit /users/me/* using the *current* auth token, so a user
  // switch during any await would PUT this (old) user's seed onto the new user.
  // Re-check the session after each async boundary and bail if it moved on.
  if (!isCurrentAuthUser(user)) return null;

  // D1 is the source of truth: the provider seed fills a field only when D1
  // has none, and never overwrites an existing value. Backend uses
  // COALESCE(?, col) — the *sent* value wins — so resolve to existing-or-seed
  // here and pass it to every write below.
  const writeSeed = {
    ...seed,
    displayName: profile?.displayName ?? seed.displayName,
    photoURL: profile?.photoURL ?? seed.photoURL,
  };

  if (!profile?.displayName && !profile?.photoURL) {
    await savePublicUserProfile(writeSeed);
  }
  if (!isCurrentAuthUser(user)) return null;

  const { handle } = await ensureHandle(writeSeed, profile?.username);
  if (!isCurrentAuthUser(user)) return null;
  if (user.email) {
    await syncLoggedInUserEmailLookup(writeSeed, { username: handle });
  }

  profile = await fetchOwnProfile();
  const next: LoggedInUserProfile = {
    uid: user.uid,
    displayName: profile?.displayName ?? null,
    photoURL: profile?.photoURL ?? null,
    username: profile?.username ?? handle ?? null,
    email: user.email,
    discoverable: profile?.discoverable ?? true,
    // Password accounts authenticate with a synthetic email derived from their
    // signup username, so editing their D1 username would diverge from sign-in.
    usernameEditable: !seed.username,
  };
  // Don't clobber a newer profile (or null) with this stale session's data.
  if (!isCurrentAuthUser(user)) return null;
  setLoggedInUserProfile(next);
  return next;
}

function startProfileWakeRetry() {
  if (unsubscribeProfileWake) return;
  unsubscribeProfileWake = subscribeToWakeSignals(() => {
    if (loggedInUserProfile() || !getAuthState().isLoggedIn) return;
    void loadLoggedInUserProfile().catch(logProfileLoadFailure);
  });
}

function stopProfileWakeRetry() {
  unsubscribeProfileWake?.();
  unsubscribeProfileWake = undefined;
}

function setupLoggedInUserProfileSync() {
  if (subscribedToAuth) return;
  subscribedToAuth = true;

  subscribe('evt:auth:session:logged-in', () => {
    // Don't leave the previous user's profile visible while the new one loads
    // (sender/caller/display names read this). Clear only on an actual user
    // switch, so a same-user token re-emit doesn't flash the guest fallback.
    const uid = (getAuthState().user as AuthUser | null)?.uid;
    const cached = loggedInUserProfile();
    if (cached && cached.uid !== uid) setLoggedInUserProfile(null);
    startProfileWakeRetry();
    void loadLoggedInUserProfile().catch(logProfileLoadFailure);
  });
  subscribe('evt:auth:session:logged-out', () => {
    stopProfileWakeRetry();
    inflightProfileLoad = null;
    setLoggedInUserProfile(null);
  });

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
    discoverable: saved?.discoverable ?? base?.discoverable ?? true,
    usernameEditable,
  };
  setLoggedInUserProfile(next);
  return next;
}

export async function setDiscoverable(discoverable: boolean): Promise<boolean> {
  const user = getAuthState().user as AuthUser | null;
  if (!user?.uid) throw new Error('user required');

  await getRequest()('PUT', '/users/me/discoverable', { discoverable });
  if (isCurrentAuthUser(user)) {
    setLoggedInUserProfile((prev) =>
      prev && prev.uid === user.uid ? { ...prev, discoverable } : prev,
    );
  }
  return discoverable;
}

async function claimUsername(user: UserLike, username: string) {
  if (!user?.uid) throw new Error('user required');
  const body: {
    displayName: string | null;
    photoURL: string | null;
    username: string;
    emailHash?: string;
  } = {
    displayName: user.displayName || null,
    photoURL: user.photoURL || null,
    username,
  };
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

async function ensureHandle(user: UserLike, existingUsername?: string | null) {
  if (!user?.uid) return { handle: null, assigned: false };
  if (existingUsername) return { handle: existingUsername, assigned: false };

  for (let attempt = 0; attempt < 5; attempt++) {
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
  opts: { username?: string | null } = {},
) {
  // Keep D1's email-hash/handle lookup fields current for this account.
  if (user.email) {
    await getDiscovery().register({ ...user, email: user.email }, opts);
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
