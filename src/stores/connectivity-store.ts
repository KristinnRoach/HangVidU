// Single owner of browser online/offline state plus recent API reachability.
// Exposes read-only reactive views; API clients report outcomes via
// `evt:api:connectivity:*` facts published from src/infra/api-auth-failure.js.

import { createSignal } from 'solid-js';
import { subscribe } from '@shared/events/index.js';

export type ConnectivityStatus = 'online' | 'offline' | 'unreachable';

function readNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

const [browserOffline, setBrowserOffline] = createSignal(
  readNavigatorOffline(),
);
const [apiUnreachable, setApiUnreachable] = createSignal(false);

/** Current app connectivity status ('online' | 'offline' | 'unreachable'). */
export function connectivityStatus(): ConnectivityStatus {
  if (browserOffline()) return 'offline';
  if (apiUnreachable()) return 'unreachable';
  return 'online';
}

/** True only when the browser explicitly reports itself offline. */
export function isOffline(): boolean {
  return connectivityStatus() === 'offline';
}

let initialized = false;
function initConnectivityListeners(): void {
  if (initialized) return;
  initialized = true;

  if (typeof window !== 'undefined') {
    window.addEventListener('offline', () => {
      setBrowserOffline(true);
    });
    window.addEventListener('online', () => {
      setBrowserOffline(false);
      // Wake-signal subscribers immediately retry failed startup/list loads;
      // if the server is still unreachable those retries re-set the state.
      setApiUnreachable(false);
    });
  }

  subscribe('evt:api:connectivity:failed', () => {
    setApiUnreachable(true);
  });
  subscribe('evt:api:connectivity:recovered', () => {
    setApiUnreachable(false);
  });
}

initConnectivityListeners();
