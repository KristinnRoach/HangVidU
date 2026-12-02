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
import { Copy, ExternalLink } from 'lucide-solid';

import { useAuth } from '@auth';
import Button from '@components/Button';
import Dialog from '@components/dialogs/Dialog';
import { Spinner } from '@components/Spinner';
import { showToast } from '@components/toast';
import {
  NATIVE_RINGER_PAIR_PARAM,
  buildNativeRingerPairUrl,
  createNativeRingerPairingCode,
} from '@push';
import { useI18n } from '@shared/i18n';

type PairingState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; code: string; pairUrl: string; expiresAt: number }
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

  async function requestPairingCode(expectedUid: string) {
    const seq = ++requestSeq;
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
      clearExpiryTimer();
      setState({ status: 'idle' });
      return;
    }

    void requestPairingCode(uid);
  });

  async function copyCode(code: string) {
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
        description={t('ringer.pairing.description')}
        footer={
          <Button variant='ghost' onClick={closeDialog}>
            {t('shared.close')}
          </Button>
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
