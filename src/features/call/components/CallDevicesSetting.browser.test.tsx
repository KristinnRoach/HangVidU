import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

import { setLocale } from '@shared/i18n';

import { getPreferredDevice, setPreferredDevice } from '../preferred-devices';
import { CallDevicesSetting } from './CallDevicesSetting';

const device = (kind: MediaDeviceKind, deviceId = '', label = '') =>
  ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo;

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
const labels = (name: string) =>
  [...select(name).options].map((option) => option.textContent);

beforeEach(() => {
  setLocale('en');
  localStorage.clear();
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
      'System default',
      'Built-in camera',
      'USB camera',
    ]),
  );
  expect(labels('Microphone')).toEqual(['System default', 'Desk mic']);

  fireEvent.change(select('Camera'), { target: { value: 'cam-2' } });
  expect(getPreferredDevice('videoinput')).toEqual({
    deviceId: 'cam-2',
    label: 'USB camera',
  });
  expect(select('Camera').value).toBe('cam-2');

  fireEvent.change(select('Camera'), { target: { value: '' } });
  expect(getPreferredDevice('videoinput')).toBeNull();
  expect(select('Camera').value).toBe('');
});

it('keeps a disconnected device selected when the list changes', async () => {
  setPreferredDevice('videoinput', { deviceId: 'cam-2', label: 'USB camera' });
  devices = named.filter(({ deviceId }) => deviceId !== 'cam-2');
  render(() => <CallDevicesSetting />);
  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));
  expect(select('Camera').value).toBe('cam-2');

  devices = named;
  navigator.mediaDevices.dispatchEvent(new Event('devicechange'));

  await vi.waitFor(() =>
    expect(labels('Camera')).toEqual([
      'System default',
      'Built-in camera',
      'USB camera',
    ]),
  );
  expect(select('Camera').value).toBe('cam-2');
});

it('asks only for hidden kinds, then lists them and stops capturing', async () => {
  devices = [device('videoinput'), named[1]!];
  const stop = vi.fn();
  getUserMedia.mockImplementation(async () => {
    devices = named;
    return { getTracks: () => [{ stop }] } as unknown as MediaStream;
  });
  render(() => <CallDevicesSetting />);

  fireEvent.click(await screen.findByRole('button', { name: 'Show devices' }));

  await vi.waitFor(() => expect(labels('Camera')).toHaveLength(3));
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
