import { publish } from '@shared/events/index.js';

const AUTH_FAILURE_ALERT =
  'HangVidU could not verify your session. Refresh the page or sign out and back in.';

let hasAlerted = false;

function isUnreachableError(error) {
  if (error instanceof TypeError) return true;
  const name = error && typeof error === 'object' ? error.name : undefined;
  return name === 'TimeoutError' || name === 'AbortError';
}

export function reportApiAuthFailure(scope, status, detail) {
  const message = `[${scope}] auth request failed with ${status}${detail ? `: ${detail}` : ''}`;
  console.error(message);

  if (hasAlerted || typeof window === 'undefined') return;
  hasAlerted = true;
  window.alert(AUTH_FAILURE_ALERT);
}

export function reportApiOutage(scope, status, detail) {
  const message = `[${scope}] server error ${status}${detail ? `: ${detail}` : ''}`;
  console.error(message);
  publish('evt:api:connectivity:failed', { reason: 'outage', status });
}

export function reportApiUnreachable(scope, error) {
  if (!isUnreachableError(error)) return;
  publish('evt:api:connectivity:failed', { reason: 'unreachable', scope });
}

export function reportApiReachable() {
  publish('evt:api:connectivity:recovered', {});
}
