// Marks this browser as running on a phone that has the optional Android
// HangVidU Ringer app. The Ringer owns call alerting there, so the web app
// skips its own incoming-call dialog and ringtone, and the backend skips call
// Web Push to this browser's subscription while the Ringer has a live token.
//
// Set when pairing is approved in this browser, or when the Ringer opens
// HangVidU with ?ringer=1 (answer and missed-call links), which also covers
// phones paired before this flag existed. Chrome and installed PWAs on Android
// share storage per origin, so either surface sees the flag. Cleared when push
// registration reports that the signed-in user has no Ringer (unpaired,
// uninstalled, or another account signed in).

const STORAGE_KEY = 'hangvidu:native-ringer-device';
export const NATIVE_RINGER_URL_PARAM = 'ringer';

export function hasNativeRinger(): boolean {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Returns true only when the flag was newly set. */
export function markNativeRinger(): boolean {
  if (hasNativeRinger()) return false;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, '1');
    return hasNativeRinger();
  } catch {
    return false;
  }
}

export function clearNativeRinger(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Storage unavailable: nothing to clear.
  }
}

/**
 * Consumes the Ringer's `?ringer=1` marker from the current URL: sets the flag
 * and strips the marker so a reload or share doesn't carry it.
 * Returns true only when the flag was newly set.
 */
export function consumeNativeRingerUrlMarker(): boolean {
  if (typeof window === 'undefined') return false;
  const url = new URL(window.location.href);
  if (url.searchParams.get(NATIVE_RINGER_URL_PARAM) !== '1') return false;
  url.searchParams.delete(NATIVE_RINGER_URL_PARAM);
  window.history.replaceState(
    window.history.state,
    '',
    `${url.pathname}${url.search}${url.hash}`,
  );
  return markNativeRinger();
}
