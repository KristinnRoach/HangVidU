import { Show, createSignal, onCleanup } from 'solid-js';

import Checkbox from '@components/Checkbox';
import {
  SaveIndicator,
  type SaveIndicatorState,
} from '@components/SaveIndicator';
import { getPushNotifications } from '@push';
import { useI18n } from '@shared/i18n';
import { hasNativeRinger } from '@shared/native-ringer-device';

import {
  getEnableFailureMessage,
  hideEnableNotificationsPrompt,
} from './enable-notifications-prompt.js';

type EnableResult = { state: string; reason?: string; browser?: string };

function PushToggle() {
  const { t } = useI18n();
  const push = getPushNotifications();

  const [enabled, setEnabled] = createSignal<boolean>(
    push.isNotificationEnabled(),
  );
  const [pending, setPending] = createSignal<boolean | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [problem, setProblem] = createSignal<
    EnableResult | 'save-failed' | null
  >(
    push.getPermissionState() === 'denied'
      ? { state: 'denied', browser: push.detectBrowser() }
      : null,
  );

  let active = true;
  onCleanup(() => {
    active = false;
  });

  // Login can finish registering this device while Settings is open.
  onCleanup(
    push.onPermissionChange(() => {
      setEnabled(push.isNotificationEnabled());
      if (pending() === null) setSaved(false);
    }),
  );

  const indicatorState = (): SaveIndicatorState => {
    if (pending() !== null) return 'saving';
    if (saved()) return 'saved';
    return 'idle';
  };

  const problemMessage = () => {
    const current = problem();
    if (!current) return '';
    return current === 'save-failed'
      ? t('settings.save_failed')
      : getEnableFailureMessage(current);
  };

  async function toggle(next: boolean) {
    if (pending() !== null) return;
    setProblem(null);
    setSaved(false);
    setPending(next);
    try {
      if (next) {
        const result: EnableResult = await push.requestPermission();
        if (result.state === 'granted') hideEnableNotificationsPrompt();
        if (!active) return;
        if (result.state === 'granted') {
          setSaved(true);
        } else {
          setProblem(result);
        }
      } else if (await push.optOut()) {
        if (!active) return;
        setSaved(true);
      } else {
        if (!active) return;
        setProblem('save-failed');
      }
    } catch (error) {
      if (!active) return;
      console.error('[PushNotificationsSetting] Failed to update:', error);
      setProblem('save-failed');
    } finally {
      if (active) {
        setEnabled(push.isNotificationEnabled());
        setPending(null);
      }
    }
  }

  return (
    <div class='flex flex-col gap-1.5'>
      <Checkbox
        checked={pending() ?? enabled()}
        disabled={pending() !== null}
        description={
          hasNativeRinger() ? t('settings.notifications_ringer') : undefined
        }
        trailing={<SaveIndicator state={indicatorState()} />}
        onChange={(checked) => void toggle(checked)}
      >
        <span>{t('settings.notifications')}</span>
      </Checkbox>
      <Show when={problemMessage()}>
        <p role='alert' class='m-0 text-sm text-danger'>
          {problemMessage()}
        </p>
      </Show>
    </div>
  );
}

/** Turns push notifications on or off for this device. */
export function PushNotificationsSetting() {
  const { t } = useI18n();

  return (
    <Show
      when={getPushNotifications()?.isNotificationSupported()}
      fallback={
        <p class='m-0 text-sm whitespace-pre-line text-text-secondary'>
          {t('notification.push.unsupported.body')}
        </p>
      }
    >
      <PushToggle />
    </Show>
  );
}
