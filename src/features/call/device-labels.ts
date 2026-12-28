import { t } from '@shared/i18n';

import type { PreferredDeviceKind } from './preferred-devices';

/*
 * Verified platform limits on choosing audio devices:
 * - Chromium on Android phones has no per-stream selection. It lists paired
 *   communication routes as `audioinput` (Speakerphone, Headset earpiece, Wired
 *   headset, Bluetooth headset, USB audio), each switching both microphone and
 *   output, while `audiooutput` only has `default`.
 * - Requesting a route with `{ exact }` overrides headsets connected later. Only
 *   the system default follows headset connections.
 * - iOS Safari before 27.3 silently ignores `setSinkId` on streams with a single
 *   audio track, and web apps get no proximity sensor to blank the screen when
 *   the phone is held to the ear.
 */

/**
 * Whether these devices are Android's communication routes rather than real
 * microphones. Goes by label, so it also works in desktop-site mode and leaves
 * Android desktop devices with real microphones alone.
 */
export function hasAndroidAudioRoutes(devices: MediaDeviceInfo[]): boolean {
  return devices.some(
    ({ kind, label }) =>
      kind === 'audioinput' &&
      (label === 'Speakerphone' || label === 'Headset earpiece'),
  );
}

/** The name to show for a device. Saved choices keep the browser's label. */
export function getDeviceDisplayName(label: string): string {
  return label === 'Headset earpiece'
    ? t('settings.device_phone_earpiece')
    : label;
}

/**
 * Resolves the physical device behind the OS default for a media kind.
 * Desktop Chromium exposes a `deviceId: "default"` alias that shares `groupId`
 * with the physical device. Android Chrome's alias is only labelled "Default"
 * and shares no `groupId` with the current route, so the default stays unnamed.
 * Firefox, Safari, and video inputs have no alias and list the default first.
 */
export function findDefaultDeviceLabel(
  devices: MediaDeviceInfo[],
  listed: MediaDeviceInfo[],
  kind: PreferredDeviceKind,
): string | null {
  const alias = devices.find(
    (device) =>
      device.kind === kind && device.deviceId === 'default' && device.label,
  );
  if (!alias) return listed[0]?.label ?? null;

  const sameGroup = alias.groupId
    ? listed.filter((device) => device.groupId === alias.groupId)
    : [];
  const candidates = sameGroup.length > 0 ? sameGroup : listed;
  const match =
    candidates.find((device) => alias.label.includes(device.label)) ??
    sameGroup[0];
  return match?.label ?? null;
}
