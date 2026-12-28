import { createSignal } from 'solid-js';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

import { setLocale } from '@shared/i18n';

import {
  getPreferredDevice,
  setPreferredDevice,
  type PreferredDevice,
  type PreferredDeviceKind,
} from '../preferred-devices';
import { CallDevicesSetting } from './CallDevicesSetting';

type Selection = Record<PreferredDeviceKind, PreferredDevice | null>;
const [callDevices, setCallDevices] = createSignal<Selection>();
const switchDevice = vi.fn(async () => {});
/** Selects like call media does, returning to the old device on failure. */
const selectDevice = vi.fn(
  async (kind: PreferredDeviceKind, device: PreferredDevice | null) => {
    const previous = callDevices()![kind];
    const select = (next: PreferredDevice | null) =>
      setCallDevices((devices) => ({ ...devices!, [kind]: next }));
    select(device);
    try {
      await switchDevice();
    } catch (error) {
      if (callDevices()![kind] === device) select(previous);
      throw error;
    }
  },
);
vi.mock('../call-handshake.js', () => ({
  useCallHandshake: () => ({
    media: () =>
      callDevices() && {
        selectDevice,
        selectedDevice: (kind: PreferredDeviceKind) => callDevices()![kind],
      },
  }),
}));
const startCall = () =>
  setCallDevices({
    videoinput: getPreferredDevice('videoinput'),
    audioinput: getPreferredDevice('audioinput'),
  });

const device = (
  kind: MediaDeviceKind,
  deviceId = '',
  label = '',
  groupId = '',
) => ({ kind, deviceId, label, groupId }) as MediaDeviceInfo;

const named = [
  device('audioinput', 'default', 'Default - Desk mic'),
  device('audioinput', 'mic-1', 'Desk mic'),
  device('videoinput', 'cam-1', 'Built-in camera'),
  device('videoinput', 'cam-2', 'USB camera'),
];

let devices: MediaDeviceInfo[];
let getUserMedia: ReturnType<typeof vi.spyOn>;

const select = (name: string) =>
  screen.getByRole<HTMLSelectElement>('combobox', { name });
const saveDefaultButton = () =>
  screen.queryByRole('button', { name: 'Use for future calls' });
const labels = (name: string) =>
  [...select(name).options].map((option) => option.textContent);

beforeEach(() => {
  setLocale('en');
  localStorage.clear();
  setCallDevices(undefined);
  selectDevice.mockClear();
  switchDevice.mockReset();
  devices = named;
  vi.spyOn(navigator.mediaDevices, 'enumerateDevices').mockImplementation(
    async () => devices,
  );
  getUserMedia = vi.spyOn(navigator.mediaDevices, 'getUserMedia');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('saves a chosen camera and returns to the system default', async () => {
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() =>
    expect(labels('Camera')).toEqual([
      'System default (Built-in camera)',
      'Built-in camera',
      'USB camera',
    ]),
  );
  expect(labels('Microphone')).toEqual([
    'System default (Desk mic)',
    'Desk mic',
  ]);

  expect(screen.queryByRole('status')).toBeNull();

  fireEvent.change(select('Camera'), { target: { value: 'cam-2' } });
  expect(getPreferredDevice('videoinput')).toEqual({
    deviceId: 'cam-2',
    label: 'USB camera',
  });
  expect(select('Camera').value).toBe('cam-2');
  expect(screen.getByRole('status').textContent).toBe('Saved');
  expect(saveDefaultButton()).toBeNull();

  fireEvent.change(select('Camera'), { target: { value: '' } });
  expect(getPreferredDevice('videoinput')).toBeNull();
  expect(select('Camera').value).toBe('');
});

it('marks a disconnected device but keeps it selected when the list changes', async () => {
  setPreferredDevice('videoinput', { deviceId: 'cam-2', label: 'USB camera' });
  devices = named.filter(({ deviceId }) => deviceId !== 'cam-2');
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() =>
    expect(labels('Camera')).toContain('USB camera (not connected)'),
  );
  expect(select('Camera').value).toBe('cam-2');
  screen.getByText('Not connected, so another device is used instead.');

  devices = named;
  navigator.mediaDevices.dispatchEvent(new Event('devicechange'));

  await vi.waitFor(() =>
    expect(labels('Camera')).toEqual([
      'System default (Built-in camera)',
      'Built-in camera',
      'USB camera',
    ]),
  );
  expect(select('Camera').value).toBe('cam-2');
  expect(screen.queryByText(/not connected/i)).toBeNull();
});

it('does not call a device disconnected while the browser hides devices', async () => {
  setPreferredDevice('videoinput', { deviceId: 'cam-2', label: 'USB camera' });
  devices = [device('videoinput'), device('audioinput')];
  render(() => <CallDevicesSetting />);
  await screen.findByRole('button', { name: 'Show devices' });

  expect(labels('Camera')).toEqual(['System default', 'USB camera']);
  expect(select('Camera').disabled).toBe(false);
  expect(select('Microphone').disabled).toBe(true);
});

it('switches only the current call and reports when that fails', async () => {
  startCall();
  switchDevice.mockRejectedValueOnce(new Error('in use'));
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));

  fireEvent.change(select('Camera'), { target: { value: 'cam-2' } });
  expect(selectDevice).toHaveBeenLastCalledWith('videoinput', {
    deviceId: 'cam-2',
    label: 'USB camera',
  });
  // A choice that may still fail cannot be saved.
  expect(saveDefaultButton()).toBeNull();
  await screen.findByRole('alert');
  expect(select('Camera').value).toBe('');
  expect(saveDefaultButton()).toBeNull();

  fireEvent.change(select('Microphone'), { target: { value: 'mic-1' } });
  expect(selectDevice).toHaveBeenLastCalledWith('audioinput', {
    deviceId: 'mic-1',
    label: 'Desk mic',
  });
  expect(screen.queryByRole('alert')).toBeNull();
  await vi.waitFor(() => expect(saveDefaultButton()).not.toBeNull());
  expect(select('Microphone').value).toBe('mic-1');
  expect(localStorage).toHaveLength(0);
});

it("saves the call's choice for future calls on request", async () => {
  const camera = { deviceId: 'cam-2', label: 'USB camera' };
  startCall();
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));

  for (const saved of [camera, null]) {
    fireEvent.change(select('Camera'), {
      target: { value: saved?.deviceId ?? '' },
    });
    await vi.waitFor(() => expect(saveDefaultButton()).not.toBeNull());
    expect(screen.queryByRole('status')).toBeNull();
    expect(getPreferredDevice('videoinput')).toEqual(saved ? null : camera);

    fireEvent.click(saveDefaultButton()!);
    expect(getPreferredDevice('videoinput')).toEqual(saved);
    expect(saveDefaultButton()).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Saved');
    expect(document.activeElement).toBe(select('Camera'));
  }
});

it('shows the saved default again once the call ends', async () => {
  startCall();
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));
  fireEvent.change(select('Camera'), { target: { value: 'cam-2' } });
  await vi.waitFor(() => expect(saveDefaultButton()).not.toBeNull());

  setCallDevices(undefined);

  expect(select('Camera').value).toBe('');
  expect(saveDefaultButton()).toBeNull();
});

it('clears an earlier failure once a newer choice works', async () => {
  startCall();
  let failFirst!: (error: Error) => void;
  let finishSecond!: () => void;
  switchDevice
    .mockReturnValueOnce(new Promise((_, reject) => (failFirst = reject)))
    .mockReturnValueOnce(new Promise((resolve) => (finishSecond = resolve)));
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));

  fireEvent.change(select('Camera'), { target: { value: 'cam-1' } });
  expect(screen.getByRole('status').getAttribute('aria-label')).toBe(
    'Saving...',
  );
  fireEvent.change(select('Camera'), { target: { value: 'cam-2' } });
  failFirst(new Error('in use'));
  await screen.findByRole('alert');
  expect(screen.getByRole('status').getAttribute('aria-label')).toBe(
    'Saving...',
  );
  finishSecond();

  await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(select('Camera').value).toBe('cam-2');
  expect(screen.queryByRole('status')).toBeNull();
});

it('asks only for hidden kinds, then lists them and stops capturing', async () => {
  devices = [device('videoinput'), named[1]!];
  const stop = vi.fn();
  getUserMedia.mockImplementation(async () => {
    devices = named;
    return { getTracks: () => [{ stop }] } as unknown as MediaStream;
  });
  render(() => <CallDevicesSetting />);

  const showButton = await screen.findByRole('button', {
    name: 'Show devices',
  });
  expect(select('Camera').disabled).toBe(true);
  expect(select('Microphone').disabled).toBe(false);

  fireEvent.click(showButton);

  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));
  expect(select('Camera').disabled).toBe(false);
  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
    audio: false,
    video: true,
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: 'Show devices' })).toBeNull();
});

it('explains blocked access and lets the user retry', async () => {
  devices = [device('videoinput'), device('audioinput')];
  getUserMedia.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
  render(() => <CallDevicesSetting />);
  const button = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Show devices',
  });

  fireEvent.click(button);

  expect((await screen.findByRole('alert')).textContent).toContain(
    'access is blocked',
  );
  expect(button.disabled).toBe(false);
});

it('matches the OS default alias by groupId and truncates long default labels', async () => {
  devices = [
    device('audioinput', 'default', 'Sjálfgefið - USB Headset', 'grp-usb'),
    device('audioinput', 'mic-1', 'Built-in mic', 'grp-builtin'),
    device('audioinput', 'mic-2', 'USB Headset', 'grp-usb'),
    device(
      'videoinput',
      'cam-1',
      'Ultra Wide 4K Conference Studio Webcam Pro',
      'grp-cam',
    ),
  ];
  render(() => <CallDevicesSetting />);

  await vi.waitFor(() =>
    expect(labels('Microphone')).toEqual([
      'System default (USB Headset)',
      'Built-in mic',
      'USB Headset',
    ]),
  );
  expect(labels('Camera')).toEqual([
    'System default (Ultra Wide 4K Conference St…)',
    'Ultra Wide 4K Conference Studio Webcam Pro',
  ]);
});

const androidRoutes = (...routes: string[]) => [
  device('audioinput', 'default', 'Default', 'grp-default'),
  ...routes.map((label) => device('audioinput', label, label, `grp-${label}`)),
  device('videoinput', 'cam-1', 'camera2 1, facing front'),
];

it('offers Android audio routes as call audio without guessing the default', async () => {
  devices = androidRoutes('Speakerphone', 'Headset earpiece');
  render(() => <CallDevicesSetting />);

  await vi.waitFor(() =>
    expect(labels('Call audio')).toEqual([
      'System default',
      'Speakerphone',
      'Phone earpiece',
    ]),
  );
  expect(select('Call audio').value).toBe('');
  expect(screen.queryByRole('combobox', { name: 'Microphone' })).toBeNull();
});

it('names a saved earpiece that a wired headset replaced', async () => {
  const earpiece = { deviceId: 'Headset earpiece', label: 'Headset earpiece' };
  setPreferredDevice('audioinput', earpiece);
  devices = androidRoutes('Speakerphone', 'Wired headset');
  render(() => <CallDevicesSetting />);

  await vi.waitFor(() =>
    expect(labels('Call audio')).toEqual([
      'System default',
      'Phone earpiece (not connected)',
      'Speakerphone',
      'Wired headset',
    ]),
  );
  expect(select('Call audio').value).toBe('Headset earpiece');
  expect(getPreferredDevice('audioinput')).toEqual(earpiece);
});
