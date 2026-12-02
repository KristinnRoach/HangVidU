// Self-contained pairing flow for the optional Android HangVidU Ringer app.
// Stays completely inert unless opened with ?pairRinger=1. To remove this
// integration cleanly, delete this folder, its export in
// src/features/notifications/index.js, <NativeRingerPairingDialog /> in
// src/App.tsx, and src/push/native-ringer-pairing.ts.

import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { CheckCircle2, Copy, ExternalLink } from 'lucide-solid';

import { useAuth } from '@auth';
import Button from '@components/Button';
import Dialog from '@components/dialogs/Dialog';
import { Spinner } from '@components/Spinner';
import { showToast } from '@components/toast';
import {
  NATIVE_RINGER_PAIR_PARAM,
  buildNativeRingerPairUrl,
  createNativeRingerPairingCode,
  getNativeRingerPairingStatus,
} from '@push';
import { useI18n } from '@shared/i18n';

type PairingState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; code: string; pairUrl: string; expiresAt: number }
  | { status: 'connected'; deviceModel: string | null }
  | { status: 'expired' }
  | { status: 'error' };

function consumePairingRequestFromLocation(): boolean {
  if (typeof window === 'undefined') return false;

  const url = new URL(window.location.href);
  if (url.searchParams.get(NATIVE_RINGER_PAIR_PARAM) !== '1') {
    return false;
  }

  url.searchParams.delete(NATIVE_RINGER_PAIR_PARAM);
  const nextPath = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, '', nextPath);
  return true;
}

export function NativeRingerPairingDialog() {
  const { t } = useI18n();
  const { user, isAuthInitialized, isLoggedIn, isLoggingIn, isLoggingOut } =
    useAuth();

  const [pending, setPending] = createSignal(false);
  const [state, setState] = createSignal<PairingState>({ status: 'idle' });

  let signInPromptShown = false;
  let handoffStarted = false;
  let statusCheckInFlight = false;
  let requestSeq = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  function clearExpiryTimer() {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function closeDialog() {
    requestSeq += 1;
    handoffStarted = false;
    statusCheckInFlight = false;
    clearExpiryTimer();
    setPending(false);
    setState({ status: 'idle' });
  }

  const activeUid = createMemo(() =>
    pending() && isLoggedIn() && !isLoggingOut() ? (user()?.uid ?? null) : null,
  );
  const isDialogOpen = createMemo(() => activeUid() !== null);
  const readyState = createMemo(() => {
    const current = state();
    return current.status === 'ready' ? current : null;
  });
  const connectedState = createMemo(() => {
    const current = state();
    return current.status === 'connected' ? current : null;
  });
  const connectedMessage = createMemo(() => {
    const connected = connectedState();
    if (!connected) return null;
    return connected.deviceModel
      ? t('ringer.pairing.connected_device', { device: connected.deviceModel })
      : t('ringer.pairing.connected');
  });

  async function requestPairingCode(expectedUid: string) {
    const seq = ++requestSeq;
    handoffStarted = false;
    statusCheckInFlight = false;
    clearExpiryTimer();
    setState({ status: 'loading' });

    try {
      const { code, expiresAt } = await createNativeRingerPairingCode();
      if (seq !== requestSeq || activeUid() !== expectedUid) {
        return;
      }

      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) {
        setState({ status: 'expired' });
        return;
      }

      setState({
        status: 'ready',
        code,
        pairUrl: buildNativeRingerPairUrl(code),
        expiresAt,
      });

      expiryTimer = setTimeout(() => {
        if (seq !== requestSeq || activeUid() !== expectedUid) return;
        setState({ status: 'expired' });
      }, remainingMs);
    } catch (error) {
      console.error(
        '[NativeRingerPairing] Failed to create pairing code:',
        error,
      );
      if (seq !== requestSeq || activeUid() !== expectedUid) {
        return;
      }
      setState({ status: 'error' });
    }
  }

  async function checkPairingStatus(
    code: string,
    expectedUid: string,
    expectedSeq: number,
  ) {
    if (statusCheckInFlight) return;
    statusCheckInFlight = true;
    try {
      const result = await getNativeRingerPairingStatus(code);
      if (expectedSeq !== requestSeq || activeUid() !== expectedUid) {
        return;
      }
      if (result.status === 'completed') {
        clearExpiryTimer();
        setState({ status: 'connected', deviceModel: result.deviceModel });
      } else if (result.status === 'expired') {
        clearExpiryTimer();
        setState({ status: 'expired' });
      }
    } catch {
      // Quietly keep the ready UI on transient network errors.
    } finally {
      statusCheckInFlight = false;
    }
  }

  onMount(() => {
    if (consumePairingRequestFromLocation()) {
      setPending(true);
    }
  });

  onCleanup(() => {
    requestSeq += 1;
    clearExpiryTimer();
  });

  createEffect(() => {
    if (!pending() || !isAuthInitialized()) return;

    if (!isLoggedIn() && !isLoggingIn() && !signInPromptShown) {
      signInPromptShown = true;
      showToast(t('ringer.pairing.sign_in_prompt'), { duration: 8000 });
    }
  });

  createEffect(() => {
    const uid = activeUid();
    if (!uid) {
      requestSeq += 1;
      handoffStarted = false;
      statusCheckInFlight = false;
      clearExpiryTimer();
      setState({ status: 'idle' });
      return;
    }

    void requestPairingCode(uid);
  });

  createEffect(() => {
    const ready = readyState();
    const uid = activeUid();
    if (!ready || !uid || typeof window === 'undefined') return;

    const seq = requestSeq;
    const ac = new AbortController();
    const checkOnReturn = () => {
      if (!handoffStarted || document.visibilityState !== 'visible') return;
      void checkPairingStatus(ready.code, uid, seq);
    };

    document.addEventListener('visibilitychange', checkOnReturn, {
      signal: ac.signal,
    });
    window.addEventListener('focus', checkOnReturn, { signal: ac.signal });
    onCleanup(() => ac.abort());
  });

  async function copyCode(code: string) {
    handoffStarted = true;
    try {
      await navigator.clipboard.writeText(code);
      showToast(t('ringer.pairing.copied'), { tone: 'success' });
    } catch {
      showToast(t('ringer.pairing.copy_failed'), { tone: 'error' });
    }
  }

  function handleRetry() {
    const uid = activeUid();
    if (!uid) return;
    void requestPairingCode(uid);
  }

  return (
    <Show when={isDialogOpen()}>
      <Dialog
        open={isDialogOpen()}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
        title={t('ringer.pairing.title')}
        description={
          connectedState() ? undefined : t('ringer.pairing.description')
        }
        footer={
          <Show
            when={connectedState()}
            fallback={
              <Button variant='ghost' onClick={closeDialog}>
                {t('shared.close')}
              </Button>
            }
          >
            <Button variant='primary' onClick={closeDialog}>
              {t('ringer.pairing.done')}
            </Button>
          </Show>
        }
      >
        <Show when={state().status === 'loading'}>
          <div class='flex items-center gap-3 py-2 text-sm text-text-secondary'>
            <Spinner size='1.25rem' label={t('ringer.pairing.preparing')} />
            <span>{t('ringer.pairing.preparing')}</span>
          </div>
        </Show>

        <Show when={readyState()}>
          {(ready) => (
            <div class='flex flex-col gap-3'>
              {/* Native <a> preserves synchronous user activation so Chrome and
                  installed PWAs allow launching the hangviduringer:// deep link. */}
              <a
                href={ready().pairUrl}
                onClick={() => {
                  handoffStarted = true;
                }}
                class='inline-flex items-center justify-center gap-2 rounded-md bg-primary px-4 py-2.5 text-center text-sm font-medium text-white no-underline transition-colors motion-reduce:transition-none hover:bg-primary-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'
              >
                <ExternalLink size={16} aria-hidden='true' />
                {t('ringer.pairing.open_app')}
              </a>
              <p class='m-0 text-xs text-text-secondary'>
                {t('ringer.pairing.fallback_hint')}
              </p>
              <div class='flex justify-start'>
                <Button
                  variant='secondary'
                  onClick={() => void copyCode(ready().code)}
                >
                  <Copy size={14} aria-hidden='true' />
                  {t('ringer.pairing.copy_code')}
                </Button>
              </div>
            </div>
          )}
        </Show>

        <Show when={connectedMessage()}>
          {(message) => (
            <div class='flex items-center gap-2.5 py-1 text-sm font-medium text-text-primary'>
              <CheckCircle2
                size={20}
                class='shrink-0 text-success'
                aria-hidden='true'
              />
              <span>{message()}</span>
            </div>
          )}
        </Show>

        <Show when={state().status === 'expired'}>
          <div class='flex flex-col gap-3'>
            <p class='m-0 text-sm text-text-secondary'>
              {t('ringer.pairing.expired')}
            </p>
            <div>
              <Button variant='primary' onClick={handleRetry}>
                {t('ringer.pairing.new_link')}
              </Button>
            </div>
          </div>
        </Show>

        <Show when={state().status === 'error'}>
          <div class='flex flex-col gap-3'>
            <p class='m-0 text-sm text-danger'>{t('ringer.pairing.error')}</p>
            <div>
              <Button variant='primary' onClick={handleRetry}>
                {t('ringer.pairing.retry')}
              </Button>
            </div>
          </div>
        </Show>
      </Dialog>
    </Show>
  );
}
