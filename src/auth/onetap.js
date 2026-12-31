import { setSafariExternalOpenArmed } from './shared/safari-auth-fallback.js';
import { normalizeAuthErrorCode } from './shared/auth-error-codes.js';
import { getIsLoggedIn, setState } from './auth-state.js';
import {
  createGoogleCredential,
  signInWithGoogleCredential,
} from './adapters/firebase-auth-adapter.js';
import {
  cancelGoogleOneTap,
  initializeGoogleOneTap,
  isGoogleOneTapLoaded,
  loadGoogleIdentityScript,
  promptGoogleOneTap,
} from '@shared/utils/google/google-identity-adapter.js';
import { devDebug } from '@shared/utils/dev/dev-utils.js';
import { getLocale, t } from '@shared/i18n/index.js';

const GOOGLE_CLIENT_ID = import.meta.env.VITE_APP_GOOGLE_CLIENT_ID;
let oneTapInitialized = false;
let initOneTapPromise = null;

function initializeOneTapClient() {
  initializeGoogleOneTap({
    client_id: GOOGLE_CLIENT_ID,
    ux_mode: 'popup',
    context: 'signin',
    itp_support: true,
    cancel_on_tap_outside: false,
    auto_select: true,
    use_fedcm_for_prompt: true,
    callback: handleOneTapCredential,
  });
}

async function loadAndInitializeOneTap(locale) {
  await loadGoogleIdentityScript(locale);
  initializeOneTapClient();
}

export async function initOneTap() {
  if (oneTapInitialized) return;
  if (initOneTapPromise) return initOneTapPromise;

  initOneTapPromise = (async () => {
    if (!GOOGLE_CLIENT_ID) {
      console.error(
        '[ONE TAP] Cannot initialize: VITE_APP_GOOGLE_CLIENT_ID is not configured',
      );
      return;
    }

    try {
      await loadAndInitializeOneTap(getLocale());
    } catch (e) {
      devDebug('[ONE TAP] Failed to initialize GIS:', e);
      return;
    }

    oneTapInitialized = true;
  })().finally(() => {
    initOneTapPromise = null;
  });

  return initOneTapPromise;
}

export function showOneTapSignin() {
  if (getIsLoggedIn()) {
    return;
  }

  if (!isGoogleOneTapLoaded()) {
    devDebug('[ONE TAP] Google library not loaded yet');
    return;
  }

  // Uncomment this line to wipe cookie in dev if needed for testing
  // if (import.meta.env.DEV) document.cookie = 'g_state=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;';

  promptGoogleOneTap();
}

async function handleOneTapCredential(response) {
  try {
    setState({ status: 'loading' });

    const credential = createGoogleCredential(response.credential);
    await signInWithGoogleCredential(credential);

    setSafariExternalOpenArmed(false);
  } catch (error) {
    const errorMessage = error?.message || String(error);

    setState({ status: 'unauthenticated', isLoggedIn: false, user: null });
    setSafariExternalOpenArmed(false);

    if (normalizeAuthErrorCode(error) === 'account-exists') {
      alert(t('auth.account_exists'));
    } else {
      alert(t('auth.onetap_failed', { error: errorMessage }));
    }
  }
}

export function cancelOneTap() {
  cancelGoogleOneTap();
}
