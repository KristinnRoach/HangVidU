import { For, Show, createSignal, onCleanup } from 'solid-js';

import Button from '@components/Button';
import { useI18n } from '@shared/i18n';

import { getMediaErrorName } from '../call-media';
import {
  getPreferredDevice,
  setPreferredDevice,
  type PreferredDeviceKind,
} from '../preferred-devices';

function DeviceSelect(props: {
  label: string;
  kind: PreferredDeviceKind;
  devices: MediaDeviceInfo[];
}) {
  const { t } = useI18n();
  const [preferred, setPreferred] = createSignal(
    getPreferredDevice(props.kind),
  );

  // Keep the saved device listed while it is disconnected or not yet visible.
  const options = () => {
    const saved = preferred();
    const listed = props.devices.map(({ deviceId, label }) => ({
      deviceId,
      label,
    }));
    return saved && !listed.some(({ deviceId }) => deviceId === saved.deviceId)
      ? [saved, ...listed]
      : listed;
  };

  function choose(deviceId: string) {
    const device =
      options().find((option) => option.deviceId === deviceId) ?? null;
    setPreferredDevice(props.kind, device);
    setPreferred(device);
  }

  return (
    <label class='flex min-w-0 flex-col gap-1 text-sm text-text-secondary'>
      {props.label}
      <select
        class='w-full min-w-0 rounded-md border border-border-primary bg-bg-primary px-2.5 py-1.5 text-sm text-text-primary focus-visible:border-primary focus-visible:outline-none'
        onChange={(event) => choose(event.currentTarget.value)}
      >
        <option value='' selected={!preferred()}>
          {t('settings.device_default')}
        </option>
        <For each={options()}>
          {(device) => (
            <option
              value={device.deviceId}
              selected={device.deviceId === preferred()?.deviceId}
            >
              {device.label}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}

/** Chooses the camera and microphone used for calls on this device. */
export function CallDevicesSetting() {
  const { t } = useI18n();
  const [devices, setDevices] = createSignal<MediaDeviceInfo[]>([]);
  const [requesting, setRequesting] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);

  // Browsers hide names and IDs until this page has captured media.
  const isHidden = (kind: PreferredDeviceKind) =>
    devices().some(
      (device) => device.kind === kind && !(device.deviceId && device.label),
    );
  // Chrome also lists aliases for the system default, which has its own option.
  const available = (kind: PreferredDeviceKind) =>
    devices().filter(
      (device) =>
        device.kind === kind &&
        device.deviceId &&
        device.label &&
        !['default', 'communications'].includes(device.deviceId),
    );

  async function refresh() {
    try {
      setDevices(await navigator.mediaDevices.enumerateDevices());
    } catch (error) {
      console.warn('[CallDevicesSetting] Failed to list devices:', error);
    }
  }

  async function showDevices() {
    setRequesting(true);
    setError(null);
    try {
      // Only ask for hidden kinds: on iOS, capturing again can end a live track.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: isHidden('audioinput'),
        video: isHidden('videoinput'),
      });
      // Some browsers only reveal names while capture is running.
      await refresh();
      stream.getTracks().forEach((track) => track.stop());
    } catch (error) {
      console.error('[CallDevicesSetting] Failed to access devices:', error);
      setError(error);
    } finally {
      setRequesting(false);
    }
  }

  const onDeviceChange = () => void refresh();
  void refresh();
  navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
  onCleanup(() =>
    navigator.mediaDevices?.removeEventListener?.(
      'devicechange',
      onDeviceChange,
    ),
  );

  return (
    <div class='flex flex-col gap-3'>
      <DeviceSelect
        label={t('settings.camera')}
        kind='videoinput'
        devices={available('videoinput')}
      />
      <DeviceSelect
        label={t('settings.microphone')}
        kind='audioinput'
        devices={available('audioinput')}
      />
      <Show
        when={isHidden('audioinput') || isHidden('videoinput')}
        fallback={
          <p class='m-0 text-xs text-text-secondary'>
            {t('settings.devices_next_call')}
          </p>
        }
      >
        <div class='flex items-center justify-between gap-3'>
          <p class='m-0 text-xs text-text-secondary'>
            {t('settings.devices_hint')}
          </p>
          <Button
            class='shrink-0'
            loading={requesting()}
            onClick={() => void showDevices()}
          >
            {t('settings.devices_show')}
          </Button>
        </div>
      </Show>
      <Show when={error()}>
        <p role='alert' class='m-0 text-sm text-danger'>
          {t(
            getMediaErrorName(error()) === 'NotAllowedError'
              ? 'call.media_error.capture.blocked'
              : 'call.media_error.capture.generic',
          )}
        </p>
      </Show>
    </div>
  );
}
