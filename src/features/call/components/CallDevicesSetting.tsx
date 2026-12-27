import { For, Show, createSignal, createUniqueId, onCleanup } from 'solid-js';

import Button from '@components/Button';
import {
  SaveIndicator,
  type SaveIndicatorState,
} from '@components/SaveIndicator';
import { useI18n } from '@shared/i18n';

import { useCallHandshake } from '../call-handshake.js';
import { getMediaErrorName } from '../call-media';
import {
  getPreferredDevice,
  setPreferredDevice,
  type PreferredDeviceKind,
} from '../preferred-devices';

const DEFAULT_DEVICE_LABEL_MAX = 28;

function truncateLabel(label: string, max = DEFAULT_DEVICE_LABEL_MAX): string {
  const chars = Array.from(label.trim());
  if (chars.length <= max) return chars.join('');
  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`;
}

/**
 * Resolves the physical device behind the OS default for a media kind.
 * Chromium exposes a `deviceId: "default"` alias (sharing `groupId` with the
 * physical device); Firefox, Safari, and video inputs list the default first.
 */
function findDefaultDeviceLabel(
  devices: MediaDeviceInfo[],
  listed: MediaDeviceInfo[],
  kind: PreferredDeviceKind,
): string | null {
  if (listed.length === 0) return null;
  const alias = devices.find(
    (device) =>
      device.kind === kind && device.deviceId === 'default' && device.label,
  );
  if (alias) {
    const sameGroup = alias.groupId
      ? listed.filter((device) => device.groupId === alias.groupId)
      : [];
    const match =
      sameGroup.length === 1
        ? sameGroup[0]
        : (sameGroup.find((device) => alias.label.includes(device.label)) ??
          listed.find((device) => alias.label.includes(device.label)) ??
          sameGroup[0]);
    if (match) return match.label;
  }
  return listed[0]?.label ?? null;
}

function DeviceSelect(props: {
  label: string;
  kind: PreferredDeviceKind;
  devices: MediaDeviceInfo[];
  defaultLabel: string | null;
  /** False until the browser reveals which devices are connected. */
  known: boolean;
  saveState: SaveIndicatorState;
  onChoose: () => void;
}) {
  const { t } = useI18n();
  const id = createUniqueId();
  const [preferred, setPreferred] = createSignal(
    getPreferredDevice(props.kind),
  );

  // The saved device, while it is disconnected or not yet visible.
  const unlisted = () => {
    const saved = preferred();
    return saved &&
      !props.devices.some(({ deviceId }) => deviceId === saved.deviceId)
      ? saved
      : null;
  };
  const disconnected = () => props.known && !!unlisted();
  const options = () => {
    const saved = unlisted();
    const listed = props.devices.map(({ deviceId, label }) => ({
      deviceId,
      label,
    }));
    return saved ? [saved, ...listed] : listed;
  };

  function choose(deviceId: string) {
    const device =
      options().find((option) => option.deviceId === deviceId) ?? null;
    setPreferredDevice(props.kind, device);
    setPreferred(device);
    props.onChoose();
  }

  return (
    <div class='flex min-w-0 flex-col gap-1 text-text-secondary'>
      <div class='flex items-center justify-between gap-2'>
        <label class='text-sm' for={id}>
          {props.label}
        </label>
        <SaveIndicator state={props.saveState} />
      </div>
      <select
        id={id}
        disabled={options().length === 0}
        aria-describedby={disconnected() ? `${id}-hint` : undefined}
        class='w-full min-w-0 rounded-md border border-border-primary bg-bg-primary px-2.5 py-1.5 text-sm text-text-primary focus-visible:border-primary focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50'
        onChange={(event) => choose(event.currentTarget.value)}
      >
        <option value='' selected={!preferred()}>
          {props.defaultLabel
            ? t('settings.device_default_named', {
                name: truncateLabel(props.defaultLabel),
              })
            : t('settings.device_default')}
        </option>
        <For each={options()}>
          {(device) => (
            <option
              value={device.deviceId}
              selected={device.deviceId === preferred()?.deviceId}
            >
              {disconnected() && device === unlisted()
                ? t('settings.device_disconnected', { name: device.label })
                : device.label}
            </option>
          )}
        </For>
      </select>
      <Show when={disconnected()}>
        <p id={`${id}-hint`} class='m-0 text-xs'>
          {t('settings.device_fallback')}
        </p>
      </Show>
    </div>
  );
}

/** Chooses the camera and microphone used for calls on this device. */
export function CallDevicesSetting() {
  const { t } = useI18n();
  const { media } = useCallHandshake();
  const [devices, setDevices] = createSignal<MediaDeviceInfo[]>([]);
  const [loaded, setLoaded] = createSignal(false);
  const [requesting, setRequesting] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const [saveStates, setSaveStates] = createSignal<
    Record<PreferredDeviceKind, SaveIndicatorState>
  >({
    videoinput: 'idle',
    audioinput: 'idle',
  });
  const applySeq: Record<PreferredDeviceKind, number> = {
    videoinput: 0,
    audioinput: 0,
  };
  let active = true;
  onCleanup(() => {
    active = false;
  });

  function setKindSaveState(
    kind: PreferredDeviceKind,
    state: SaveIndicatorState,
  ) {
    setSaveStates((prev) => ({ ...prev, [kind]: state }));
  }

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
      setLoaded(true);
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

  async function apply(kind: PreferredDeviceKind) {
    const seq = ++applySeq[kind];
    setError(null);
    const activeMedia = media();
    if (!activeMedia) {
      setKindSaveState(kind, 'saved');
      return;
    }
    setKindSaveState(kind, 'saving');
    try {
      await activeMedia.applyPreferredDevice(kind);
      if (!active) return;
      // An earlier choice can fail after this one was made.
      setError(null);
      if (applySeq[kind] === seq) setKindSaveState(kind, 'saved');
    } catch (error) {
      if (!active) return;
      console.error('[CallDevicesSetting] Failed to switch device:', error);
      setError(error);
      if (applySeq[kind] === seq) setKindSaveState(kind, 'idle');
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

  const videoDevices = () => available('videoinput');
  const audioDevices = () => available('audioinput');

  return (
    <div class='flex flex-col gap-3'>
      <DeviceSelect
        label={t('settings.camera')}
        kind='videoinput'
        devices={videoDevices()}
        defaultLabel={findDefaultDeviceLabel(
          devices(),
          videoDevices(),
          'videoinput',
        )}
        known={loaded() && !isHidden('videoinput')}
        saveState={saveStates().videoinput}
        onChoose={() => void apply('videoinput')}
      />
      <DeviceSelect
        label={t('settings.microphone')}
        kind='audioinput'
        devices={audioDevices()}
        defaultLabel={findDefaultDeviceLabel(
          devices(),
          audioDevices(),
          'audioinput',
        )}
        known={loaded() && !isHidden('audioinput')}
        saveState={saveStates().audioinput}
        onChoose={() => void apply('audioinput')}
      />
      <Show
        when={isHidden('audioinput') || isHidden('videoinput')}
        fallback={
          <p class='m-0 text-xs text-text-secondary'>
            {t(
              media()
                ? 'settings.devices_in_call'
                : 'settings.devices_next_call',
            )}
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
