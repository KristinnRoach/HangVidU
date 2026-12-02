// Self-contained 1-way pairing flow for the optional Android HangVidU Ringer
// app. Stays completely inert unless opened with ?pairRinger=<sessionId>.
// To remove cleanly, delete this folder, its export in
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
import { CheckCircle2 } from 'lucide-solid';

import { useAuth } from '@auth';
import Button from '@components/Button';
import Dialog from '@components/dialogs/Dialog';
import { Spinner } from '@components/Spinner';
import { showToast } from '@components/toast';
import {
  NATIVE_RINGER_PAIR_PARAM,
  NATIVE_RINGER_SESSION_PATTERN,
  approveNativeRingerPairing,
  getNativeRingerPairingSession,
  markNativeRingerDevice,
} from '@push';
import { useI18n } from '@shared/i18n';

type PairingState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; deviceModel: string | null }
  | { status: 'approving'; deviceModel: string | null }
  | { status: 'connected'; deviceModel: string | null }
  | { status: 'expired' }
  | { status: 'error'; step: 'load' | 'approve'; deviceModel: string | null };

function consumePairingSessionFromLocation(): string | null {
  if (typeof window === 'undefined') return null;

  const url = new URL(window.location.href);
  const rawSession = url.searchParams.get(NATIVE_RINGER_PAIR_PARAM)?.trim();
  if (!rawSession || !NATIVE_RINGER_SESSION_PATTERN.test(rawSession)) {
    return null;
  }

  url.searchParams.delete(NATIVE_RINGER_PAIR_PARAM);
  const nextPath = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, '', nextPath);
  return rawSession;
}

export function NativeRingerPairingDialog() {
  const { t } = useI18n();
  const { user, isAuthInitialized, isLoggedIn, isLoggingIn, isLoggingOut } =
    useAuth();

  const [sessionId, setSessionId] = createSignal<string | null>(null);
  const [state, setState] = createSignal<PairingState>({ status: 'idle' });

  let signInPromptShown = false;
  let requestSeq = 0;

  function closeDialog() {
    requestSeq += 1;
    setSessionId(null);
    setState({ status: 'idle' });
  }

  const activeSession = createMemo(() => {
    const id = sessionId();
    const uid = user()?.uid ?? null;
    if (!id || !uid || !isLoggedIn() || isLoggingOut()) return null;
    return { id, uid };
  });
  const isDialogOpen = createMemo(() => activeSession() !== null);

  const dialogDescription = createMemo(() => {
    const current = state();
    if (
      current.status === 'connected' ||
      current.status === 'expired' ||
      current.status === 'loading'
    ) {
      return undefined;
    }
    const model =
      current.status === 'ready' ||
      current.status === 'approving' ||
      current.status === 'error'
        ? current.deviceModel
        : null;
    return model
      ? t('ringer.pairing.description_device', { device: model })
      : t('ringer.pairing.description');
  });

  const connectedMessage = createMemo(() => {
    const current = state();
    if (current.status !== 'connected') return null;
    return current.deviceModel
      ? t('ringer.pairing.connected_device', { device: current.deviceModel })
      : t('ringer.pairing.connected');
  });

  async function loadSession(id: string, expectedUid: string) {
    const seq = ++requestSeq;
    setState({ status: 'loading' });

    try {
      const session = await getNativeRingerPairingSession(id);
      const active = activeSession();
      if (
        seq !== requestSeq ||
        active?.id !== id ||
        active?.uid !== expectedUid
      ) {
        return;
      }

      if (session.status === 'expired') {
        setState({ status: 'expired' });
        return;
      }

      setState({ status: 'ready', deviceModel: session.deviceModel });
    } catch (error) {
      console.error(
        '[NativeRingerPairing] Failed to load pairing session:',
        error,
      );
      const active = activeSession();
      if (
        seq !== requestSeq ||
        active?.id !== id ||
        active?.uid !== expectedUid
      ) {
        return;
      }
      setState({ status: 'error', step: 'load', deviceModel: null });
    }
  }

  async function approveSession(deviceModel: string | null) {
    const active = activeSession();
    if (!active) return;

    const seq = ++requestSeq;
    setState({ status: 'approving', deviceModel });

    try {
      const result = await approveNativeRingerPairing(active.id);
      markNativeRingerDevice();
      const currentActive = activeSession();
      if (
        seq !== requestSeq ||
        currentActive?.id !== active.id ||
        currentActive?.uid !== active.uid
      ) {
        return;
      }

      setState({
        status: 'connected',
        deviceModel: result.deviceModel ?? deviceModel,
      });
    } catch (error) {
      console.error(
        '[NativeRingerPairing] Failed to approve pairing session:',
        error,
      );
      const currentActive = activeSession();
      if (
        seq !== requestSeq ||
        currentActive?.id !== active.id ||
        currentActive?.uid !== active.uid
      ) {
        return;
      }

      const status = (error as { status?: number } | null)?.status;
      if (status === 410 || status === 404) {
        setState({ status: 'expired' });
        return;
      }

      setState({ status: 'error', step: 'approve', deviceModel });
    }
  }

  onMount(() => {
    const initialSessionId = consumePairingSessionFromLocation();
    if (initialSessionId) {
      setSessionId(initialSessionId);
    }
  });

  onCleanup(() => {
    requestSeq += 1;
  });

  createEffect(() => {
    if (!sessionId() || !isAuthInitialized()) return;

    if (!isLoggedIn() && !isLoggingIn() && !signInPromptShown) {
      signInPromptShown = true;
      showToast(t('ringer.pairing.sign_in_prompt'), { duration: 8000 });
    }
  });

  createEffect(() => {
    const active = activeSession();
    if (!active) {
      requestSeq += 1;
      setState({ status: 'idle' });
      return;
    }

    void loadSession(active.id, active.uid);
  });

  function handleRetry() {
    const active = activeSession();
    const current = state();
    if (!active || current.status !== 'error') return;

    if (current.step === 'approve') {
      void approveSession(current.deviceModel);
    } else {
      void loadSession(active.id, active.uid);
    }
  }

  const isApproving = () => state().status === 'approving';
  const canConnect = () => {
    const status = state().status;
    return status === 'ready' || status === 'approving';
  };
  const currentDeviceModel = () => {
    const current = state();
    return current.status === 'ready' || current.status === 'approving'
      ? current.deviceModel
      : null;
  };

  return (
    <Show when={isDialogOpen()}>
      <Dialog
        open={isDialogOpen()}
        onOpenChange={(open) => {
          if (!open && !isApproving()) closeDialog();
        }}
        title={t('ringer.pairing.title')}
        description={dialogDescription()}
        footer={
          <Show
            when={connectedMessage()}
            fallback={
              <>
                <Button
                  variant='ghost'
                  disabled={isApproving()}
                  onClick={closeDialog}
                >
                  {t('shared.close')}
                </Button>
                <Show when={canConnect()}>
                  <Button
                    variant='primary'
                    loading={isApproving()}
                    onClick={() => void approveSession(currentDeviceModel())}
                  >
                    {isApproving()
                      ? t('ringer.pairing.connecting')
                      : t('ringer.pairing.connect')}
                  </Button>
                </Show>
              </>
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
          <p class='m-0 text-sm text-text-secondary'>
            {t('ringer.pairing.expired')}
          </p>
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
