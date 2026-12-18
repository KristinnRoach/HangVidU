import { subscribeToWakeSignals } from '@realtime';
import { subscribe } from '@shared/events/index.js';
import { createSingleFlightSetup } from '@shared/utils/create-single-flight-setup.js';
import {
  captureReferral,
  processReferral,
} from './referrals/referral-handler.js';
import { setupInviteListener } from './invites/invite-listener.js';
import { hydrateContacts, resetContacts } from '../../stores/contacts-store.js';

export { AddContactButton } from './components/AddContactButton.js';
export { hasPendingReferral } from './referrals/referral-handler.js';

let inviteCleanup: () => void = () => {};
let wakeCleanup: () => void = () => {};
let authSessionVersion = 0;

function runInviteCleanup() {
  try {
    inviteCleanup();
  } catch (error) {
    console.warn('[contacts] invite cleanup failed:', error);
  }
  inviteCleanup = () => {};
}

function stopWakeRetry() {
  try {
    wakeCleanup();
  } catch (error) {
    console.warn('[contacts] wake cleanup failed:', error);
  }
  wakeCleanup = () => {};
}

async function handleLoggedIn() {
  const sessionVersion = ++authSessionVersion;
  runInviteCleanup();
  stopWakeRetry();

  try {
    // Start the invite listener immediately: it has no ordering dependency on
    // contacts hydration or referral processing, so a slow or timed-out startup
    // fetch does not block incoming invites.
    const maybeInviteCleanup = setupInviteListener();
    if (typeof maybeInviteCleanup === 'function') {
      inviteCleanup = maybeInviteCleanup;
    }

    // Retry a failed contacts load on online/foreground wake. hydrateContacts()
    // is single-flight and short-circuits once hydrated for the current user.
    wakeCleanup = subscribeToWakeSignals(() => {
      if (sessionVersion !== authSessionVersion) return;
      void hydrateContacts().catch((e) =>
        console.warn('[contacts] hydrate on wake failed:', e),
      );
    });

    await processReferral().catch((e) =>
      console.warn('[contacts] processReferral failed:', e),
    );
    if (sessionVersion !== authSessionVersion) return;

    await hydrateContacts().catch((e) =>
      console.warn('[contacts] hydrate on login failed:', e),
    );
  } catch (error) {
    console.warn('[contacts] logged-in handler failed:', error);
  }
}

function handleLoggedOut() {
  try {
    authSessionVersion += 1;
    runInviteCleanup();
    stopWakeRetry();
    resetContacts();
  } catch (error) {
    console.warn('[contacts] logout teardown failed:', error);
  }
}

function stopContacts() {
  authSessionVersion += 1;
  runInviteCleanup();
  stopWakeRetry();
}

async function hydrateOnReady(payload?: { state?: { isLoggedIn?: boolean } }) {
  // Logged-in sessions immediately receive evt:auth:session:logged-in, which
  // runs hydrateContacts() once. Skip here so a startup timeout doesn't burn
  // two consecutive 8s attempts.
  if (payload?.state?.isLoggedIn) return;
  try {
    await hydrateContacts();
  } catch (error) {
    console.warn('[contacts] hydrate on ready failed:', error);
  }
}

async function startContacts() {
  // Anonymous boot: capture referral from URL → localStorage, hydrate guest
  // contacts. (processReferral applies the captured referral once logged in.)
  try {
    await captureReferral();
  } catch (error) {
    console.warn('[contacts] captureReferral failed:', error);
  }
  try {
    await hydrateContacts();
  } catch (error) {
    console.warn('[contacts] initial hydrate failed:', error);
  }
}

/**
 * Setup contract:
 * - idempotent: returns existing cleanup when already ready
 * - single-flight: concurrent callers share one init promise
 * - teardown: cleanup aborts auth subscriptions + runs the latest invite
 *   cleanup, then resets readiness
 *
 * Owns the contacts reactions to auth lifecycle (hydrate, referrals, invites)
 * plus the anonymous-boot referral capture + initial hydrate.
 */
export const setup = createSingleFlightSetup({
  label: '[contacts]',
  register: (signal) => {
    subscribe('evt:auth:session:ready', hydrateOnReady, { signal });

    subscribe('evt:auth:session:logged-in', handleLoggedIn, { signal });

    subscribe('evt:auth:session:logged-out', handleLoggedOut, { signal });
  },
  start: startContacts,
  stop: stopContacts,
});
