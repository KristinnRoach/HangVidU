import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

import {
  getPreferredDevice,
  openPreferredUserMedia,
  setPreferredDevice,
} from './preferred-devices';

const getUserMedia = vi.fn<MediaDevices['getUserMedia']>();
const stream = {} as MediaStream;
const audio = { echoCancellation: true };
const video = { width: 1280 };

beforeEach(() => {
  localStorage.clear();
  getUserMedia.mockReset().mockResolvedValue(stream);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
});
afterEach(() => vi.unstubAllGlobals());

it('leaves constraints alone without a preference', async () => {
  await openPreferredUserMedia({ audio, video });

  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({ audio, video });
});

it('requests the preferred device only for the kinds being captured', async () => {
  setPreferredDevice('audioinput', { deviceId: 'mic', label: 'Mic' });
  setPreferredDevice('videoinput', { deviceId: 'cam', label: 'Cam' });

  await openPreferredUserMedia({ audio, video: false });

  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
    audio: { ...audio, deviceId: { exact: 'mic' } },
    video: false,
  });
});

it('uses given devices over saved ones, with null for the system default', async () => {
  setPreferredDevice('audioinput', { deviceId: 'mic', label: 'Mic' });
  setPreferredDevice('videoinput', { deviceId: 'cam', label: 'Cam' });

  await openPreferredUserMedia({ audio, video }, undefined, {
    audioinput: null,
    videoinput: { deviceId: 'other-cam', label: 'Other cam' },
  });

  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
    audio,
    video: { ...video, deviceId: { exact: 'other-cam' } },
  });
});

it('falls back when a preferred device is disconnected, keeping the preference', async () => {
  setPreferredDevice('audioinput', { deviceId: 'mic', label: 'Mic' });
  setPreferredDevice('videoinput', { deviceId: 'cam', label: 'Cam' });
  getUserMedia.mockRejectedValueOnce(
    new DOMException('missing', 'OverconstrainedError'),
  );

  await expect(openPreferredUserMedia({ audio, video })).resolves.toBe(stream);

  expect(getUserMedia).toHaveBeenLastCalledWith({
    audio: { ...audio, deviceId: { ideal: 'mic' } },
    video: { ...video, deviceId: { ideal: 'cam' } },
  });
  expect(getPreferredDevice('videoinput')?.deviceId).toBe('cam');
});

it.each([
  ['access is denied', 'NotAllowedError', false],
  ['the capture was aborted', 'OverconstrainedError', true],
])('does not retry when %s', async (_case, name, aborted) => {
  setPreferredDevice('audioinput', { deviceId: 'mic', label: 'Mic' });
  const error = new DOMException('failed', name);
  getUserMedia.mockRejectedValueOnce(error);
  const controller = new AbortController();
  if (aborted) controller.abort();

  await expect(
    openPreferredUserMedia({ audio }, controller.signal),
  ).rejects.toBe(error);
  expect(getUserMedia).toHaveBeenCalledOnce();
});

it('ignores a corrupt saved value', () => {
  localStorage.setItem('hangvidu:preferred-device:audioinput', '{');

  expect(getPreferredDevice('audioinput')).toBeNull();
});

it('returns false when saving to storage throws', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota exceeded');
  });

  expect(
    setPreferredDevice('audioinput', { deviceId: 'mic', label: 'Mic' }),
  ).toBe(false);
});
