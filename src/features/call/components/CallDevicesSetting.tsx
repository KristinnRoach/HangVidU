import {
  For,
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
} from 'solid-js';

import Button from '@components/Button';
import {
  SaveIndicator,
  type SaveIndicatorState,
} from '@components/SaveIndicator';
import { useI18n } from '@shared/i18n';

import { useCallHandshake } from '../call-handshake.js';
import { getMediaErrorName } from '../call-media';
import {
  findDefaultDeviceLabel,
  getDeviceDisplayName,
  hasAndroidAudioRoutes,
} from '../device-labels';
import {
  getPreferredDevice,
  setPreferredDevice,
  type PreferredDevice,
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

function DeviceSelect(props: {
  label: string;
  devices: MediaDeviceInfo[];
  defaultLabel: string | null;
  /** False until the browser reveals which devices are connected. */
  known: boolean;
  selected: PreferredDevice | null;
  saveState: SaveIndicatorState;
  onChoose: (device: PreferredDevice | null) => void;
  /** Present when the choice only applies to the current call. */
  onSaveDefault?: () => boolean;
}) {
  const { t } = useI18n();
  const id = createUniqueId();
  let select!: HTMLSelectElement;

  // The selected device, while it is disconnected or not yet visible.
  const unlisted = () => {
    const { selected } = props;
    return selected &&
      !props.devices.some(({ deviceId }) => deviceId === selected.deviceId)
      ? selected
      : null;
  };
  const disconnected = () => props.known && !!unlisted();
  const options = () => {
    const missing = unlisted();
    const listed = props.devices.map(({ deviceId, label }) => ({
      deviceId,
      label,
    }));
    return missing ? [missing, ...listed] : listed;
  };

  function choose(deviceId: string) {
    props.onChoose(
      options().find((option) => option.deviceId === deviceId) ?? null,
    );
    // Keep the native control synced if an immediate save fails and selected
    // stays on the previous device.
    const currentId = props.selected?.deviceId ?? '';
    if (select.value !== currentId) select.value = currentId;
  }

  function saveDefault() {
    if (!props.onSaveDefault?.()) return;
    // The button is gone now, so keep keyboard focus in this row.
    select.focus();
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
        ref={select}
        id={id}
        disabled={options().length === 0}
        aria-describedby={disconnected() ? `${id}-hint` : undefined}
        class='w-full min-w-0 rounded-md border border-border-primary bg-bg-primary px-2.5 py-1.5 text-sm text-text-primary focus-visible:border-primary focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50'
        onChange={(event) => choose(event.currentTarget.value)}
      >
        <option value='' selected={!props.selected}>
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
              selected={device.deviceId === props.selected?.deviceId}
            >
              {disconnected() && device === unlisted()
                ? t('settings.device_disconnected', {
                    name: getDeviceDisplayName(device.label),
                  })
                : getDeviceDisplayName(device.label)}
            </option>
          )}
        </For>
      </select>
      <Show when={disconnected()}>
        <p id={`${id}-hint`} class='m-0 text-xs'>
          {t('settings.device_fallback')}
        </p>
      </Show>
      <Show when={props.onSaveDefault}>
        <Button class='self-start' onClick={saveDefault}>
          {t('settings.device_save_default')}
        </Button>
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
  const [saveFailed, setSaveFailed] = createSignal(false);
  const [saveStates, setSaveStates] = createSignal<
    Record<PreferredDeviceKind, SaveIndicatorState>
  >({
    videoinput: 'idle',
    audioinput: 'idle',
  });
  const [savedDefaults, setSavedDefaults] = createSignal({
    videoinput: getPreferredDevice('videoinput'),
    audioinput: getPreferredDevice('audioinput'),
  });
  const applySeq: Record<PreferredDeviceKind, number> = {
    videoinput: 0,
    audioinput: 0,
  };
  let active = true;
  onCleanup(() => {
    active = false;
  });

  // Drop feedback from an ended call when the active media instance changes.
  createEffect(() => {
    media();
    applySeq.videoinput++;
    applySeq.audioinput++;
    setError(null);
    setSaveFailed(false);
    setSaveStates({ videoinput: 'idle', audioinput: 'idle' });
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
    setSaveFailed(false);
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

  function saveDefault(
    kind: PreferredDeviceKind,
    device: PreferredDevice | null,
  ): boolean {
    if (!setPreferredDevice(kind, device)) {
      setKindSaveState(kind, 'idle');
      setSaveFailed(true);
      return false;
    }
    setSaveFailed(false);
    setSavedDefaults((prev) => ({ ...prev, [kind]: device }));
    setKindSaveState(kind, 'saved');
    return true;
  }

  /** Changes only the current call, or the saved default outside one. */
  async function choose(
    kind: PreferredDeviceKind,
    device: PreferredDevice | null,
  ) {
    const seq = ++applySeq[kind];
    setError(null);
    setSaveFailed(false);
    const activeMedia = media();
    if (!activeMedia) {
      saveDefault(kind, device);
      return;
    }
    setKindSaveState(kind, 'idle');
    try {
      await activeMedia.selectDevice(kind, device);
      // An earlier choice can fail after this one was made.
      if (active && media() === activeMedia && applySeq[kind] === seq) {
        setError(null);
      }
    } catch (error) {
      if (!active || media() !== activeMedia) return;
      console.error('[CallDevicesSetting] Failed to switch device:', error);
      setError(error);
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

  const audioLabel = () =>
    hasAndroidAudioRoutes(available('audioinput'))
      ? t('settings.call_audio')
      : t('settings.microphone');

  function renderSelect(kind: PreferredDeviceKind, label: () => string) {
    const saved = () => savedDefaults()[kind];
    const selected = () => {
      const activeMedia = media();
      return activeMedia ? activeMedia.selectedDevice(kind) : saved();
    };
    const switching = () => media()?.devicePending(kind) ?? false;
    const saveState = (): SaveIndicatorState =>
      switching() ? 'saving' : saveStates()[kind];
    // Not while switching: that choice may still fail.
    const canSaveDefault = () =>
      !!media() && !switching() && selected()?.deviceId !== saved()?.deviceId;
    return (
      <DeviceSelect
        label={label()}
        devices={available(kind)}
        defaultLabel={findDefaultDeviceLabel(devices(), available(kind), kind)}
        known={loaded() && !isHidden(kind)}
        selected={selected()}
        saveState={saveState()}
        onChoose={(device) => void choose(kind, device)}
        onSaveDefault={
          canSaveDefault() ? () => saveDefault(kind, selected()) : undefined
        }
      />
    );
  }

  return (
    <div class='flex flex-col gap-3'>
      {renderSelect('videoinput', () => t('settings.camera'))}
      {renderSelect('audioinput', audioLabel)}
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
      <Show when={error() || saveFailed()}>
        <p role='alert' class='m-0 text-sm text-danger'>
          {saveFailed()
            ? t('settings.save_failed')
            : t(
                getMediaErrorName(error()) === 'NotAllowedError'
                  ? 'call.media_error.capture.blocked'
                  : 'call.media_error.capture.generic',
              )}
        </p>
      </Show>
    </div>
  );
}
