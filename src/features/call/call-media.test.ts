import { createRoot, createSignal } from 'solid-js';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import {
  MICROPHONE_SLOT_ID,
  PRIMARY_VIDEO_SLOT_ID,
  captureCallLocalStream,
  createCallLocalTrackSlots,
  createCallMedia,
  type CallMedia,
} from './call-media';
import type { SolidP2PRoom } from '@kidlib/p2p/solid';
import {
  FaceMaskInitializationError,
  type createFaceMask,
} from './face-mask/face-mask';
import { getPreferredDevice, setPreferredDevice } from './preferred-devices';
import type { Mock } from 'vite-plus/test';

type FaceMaskOptions = Parameters<typeof createFaceMask>[2];

const maskMocks = vi.hoisted(() => ({
  isFaceMaskSupported: vi.fn(() => true),
  createFaceMask: vi.fn<typeof createFaceMask>(),
  preloadFaceMask: vi.fn(async () => {}),
}));
vi.mock('./send-quality', () => ({ trackSendQuality: () => {} }));
vi.mock('./face-mask/face-mask', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./face-mask/face-mask')>()),
  isFaceMaskSupported: maskMocks.isFaceMaskSupported,
  createFaceMask: maskMocks.createFaceMask,
  preloadFaceMask: maskMocks.preloadFaceMask,
}));

type TestTrack = MediaStreamTrack & {
  readyState: MediaStreamTrackState;
  muted: boolean;
  dispatch: (type: string) => void;
  stop: Mock<() => void>;
};
type TestStream = MediaStream & { dispatch: (type: string) => void };

function createEventSource() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, listener: () => void) {
      const callbacks = listeners.get(type) ?? new Set();
      callbacks.add(listener);
      listeners.set(type, callbacks);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      listeners.get(type)?.forEach((listener) => listener());
    },
  };
}

function createTrack(kind: string): TestTrack {
  const track = {
    ...createEventSource(),
    enabled: true,
    kind,
    muted: false,
    readyState: 'live' as MediaStreamTrackState,
    getSettings: (): MediaTrackSettings => ({}),
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
  };
  // Only the MediaStreamTrack surface exercised by call media is simulated.
  return track as unknown as TestTrack;
}

function createStream(tracks: MediaStreamTrack[]): TestStream {
  return {
    ...createEventSource(),
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
  } as unknown as TestStream;
}

function createVideoDevice(deviceId: string, groupId: string): MediaDeviceInfo {
  return {
    kind: 'videoinput',
    deviceId,
    groupId,
    label: '',
    toJSON: () => ({}),
  };
}

// The SDK exposes many unrelated fields; these fixtures supply only call media's inputs.
function createTestCallMedia(p2p: {
  localStream: () => MediaStream | undefined;
  room: () => object | undefined;
  remoteMemberStreams: () => { memberId?: string; stream: MediaStream }[];
  memberPresence?: () => unknown;
}) {
  return createCallMedia(p2p as unknown as SolidP2PRoom);
}

describe('call media', () => {
  const getUserMedia = vi.fn<MediaDevices['getUserMedia']>();

  beforeEach(() => {
    vi.clearAllMocks();
    maskMocks.isFaceMaskSupported.mockReturnValue(false);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          enumerateDevices: vi.fn(async () => []),
          getSupportedConstraints: () => ({}),
          getUserMedia,
        },
        userAgent: '',
      },
    });
    vi.stubGlobal('innerHeight', 720);
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('screen', {});
  });

  it('reserves a null video slot for an audio-only stream', () => {
    const microphone = createTrack('audio');
    const stream = createStream([microphone]);

    expect(createCallLocalTrackSlots(stream)).toEqual([
      { id: MICROPHONE_SLOT_ID, kind: 'audio', track: microphone },
      { id: PRIMARY_VIDEO_SLOT_ID, kind: 'video', track: null },
    ]);
  });

  describe('captureCallLocalStream', () => {
    it.each(['NotFoundError', 'OverconstrainedError', 'NotReadableError'])(
      'falls back to audio-only when video capture rejects with %s',
      async (errorName) => {
        const audioStream = createStream([createTrack('audio')]);
        getUserMedia
          .mockRejectedValueOnce(new DOMException('no camera', errorName))
          .mockResolvedValueOnce(audioStream);

        await expect(captureCallLocalStream(false)).resolves.toBe(audioStream);
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(getUserMedia).toHaveBeenNthCalledWith(1, {
          video: expect.any(Object),
          audio: expect.any(Object),
        });
        expect(getUserMedia).toHaveBeenNthCalledWith(2, {
          video: false,
          audio: expect.any(Object),
        });
      },
    );

    it('does not fall back on NotAllowedError', async () => {
      const denied = new DOMException('denied', 'NotAllowedError');
      getUserMedia.mockRejectedValueOnce(denied);

      await expect(captureCallLocalStream(false)).rejects.toBe(denied);
      expect(getUserMedia).toHaveBeenCalledOnce();
    });

    it('does not retry audio-only when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const missing = new DOMException('no camera', 'NotFoundError');
      getUserMedia.mockRejectedValueOnce(missing);

      await expect(
        captureCallLocalStream(false, controller.signal),
      ).rejects.toBe(missing);
      expect(getUserMedia).toHaveBeenCalledOnce();
    });

    it('propagates audio NotFoundError when audio-only capture fails', async () => {
      const missingMic = new DOMException('no mic', 'NotFoundError');
      getUserMedia.mockRejectedValueOnce(missingMic);

      await expect(captureCallLocalStream(true)).rejects.toBe(missingMic);
      expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
        video: false,
        audio: expect.any(Object),
      });
    });
  });

  describe('microphone recovery', () => {
    let dispose!: () => void;
    afterEach(() => dispose?.());

    function setup() {
      const microphone = createTrack('audio');
      const camera = createTrack('video');
      const tracks: MediaStreamTrack[] = [microphone, camera];
      const localStream = createStream(tracks);
      const deviceEvents = new EventTarget();
      navigator.mediaDevices.addEventListener =
        deviceEvents.addEventListener.bind(deviceEvents);
      navigator.mediaDevices.removeEventListener =
        deviceEvents.removeEventListener.bind(deviceEvents);
      const room = {
        localStream,
        setPresenceData: vi.fn(async () => {}),
        setLocalTrack: vi.fn(
          async (_slot: string, track: MediaStreamTrack | null) => {
            if (track) tracks.splice(0, 1, track);
            localStream.dispatch('addtrack');
          },
        ),
      };
      const [currentRoom, setRoom] = createSignal(room);
      let media!: CallMedia;
      createRoot((cleanup) => {
        dispose = cleanup;
        media = createTestCallMedia({
          localStream: () => currentRoom().localStream,
          room: currentRoom,
          remoteMemberStreams: () => [],
        });
      });
      return { media, microphone, camera, room, deviceEvents, setRoom };
    }

    it('replaces an ended Bluetooth microphone once despite overlapping device events', async () => {
      const { media, microphone, camera, room, deviceEvents } = setup();
      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValue(createStream([replacement]));
      microphone.readyState = 'ended';
      microphone.dispatch('ended');
      deviceEvents.dispatchEvent(new Event('devicechange'));

      await vi.waitFor(() => expect(room.setPresenceData).toHaveBeenCalled());
      expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
        audio: expect.any(Object),
      });
      expect(room.setLocalTrack).toHaveBeenCalledExactlyOnceWith(
        MICROPHONE_SLOT_ID,
        replacement,
      );
      expect(media.micOn()).toBe(true);
      expect(room.setPresenceData).toHaveBeenLastCalledWith({
        micOn: true,
        cameraOn: true,
      });
      expect(camera.stop).not.toHaveBeenCalled();
      dispose();
      expect(replacement.stop).toHaveBeenCalledOnce();
    });

    it('keeps a lost microphone muted until the user unmutes', async () => {
      const { media, microphone, room, deviceEvents } = setup();
      await media.setMicEnabled(false);
      microphone.readyState = 'ended';
      microphone.dispatch('ended');
      deviceEvents.dispatchEvent(new Event('devicechange'));
      expect(getUserMedia).not.toHaveBeenCalled();

      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValue(createStream([replacement]));
      await media.setMicEnabled(true);
      expect(room.setLocalTrack).toHaveBeenCalledWith(
        MICROPHONE_SLOT_ID,
        replacement,
      );
      expect(media.micOn()).toBe(true);
    });

    it.each(['mute', 'dispose'])(
      'handles %s while microphone acquisition is pending',
      async (action) => {
        const { media, microphone, room } = setup();
        microphone.readyState = 'ended';
        let resolveCapture!: (stream: MediaStream) => void;
        getUserMedia.mockImplementationOnce(
          () =>
            new Promise<MediaStream>((resolve) => {
              resolveCapture = resolve;
            }),
        );
        const pending = media.setMicEnabled(true);
        expect(media.micRecoveryPending()).toBe(true);
        if (action === 'mute') await media.setMicEnabled(false);
        else dispose();
        const replacement = createTrack('audio');
        resolveCapture(createStream([replacement]));
        await pending;

        expect(media.micOn()).toBe(false);
        expect(media.micRecoveryPending()).toBe(false);
        if (action === 'mute') expect(replacement.enabled).toBe(false);
        else {
          expect(replacement.stop).toHaveBeenCalledOnce();
          expect(room.setLocalTrack).not.toHaveBeenCalled();
        }
      },
    );

    it('allows unmute to retry after acquisition fails', async () => {
      const { media, microphone, room } = setup();
      microphone.readyState = 'ended';
      getUserMedia.mockRejectedValueOnce(new Error('device unavailable'));
      await expect(media.setMicEnabled(true)).rejects.toThrow(
        'device unavailable',
      );
      expect(media.micOn()).toBe(false);
      expect(media.micRecoveryPending()).toBe(false);
      expect(room.setPresenceData).toHaveBeenLastCalledWith(
        expect.objectContaining({ micOn: false }),
      );
      getUserMedia.mockResolvedValueOnce(createStream([createTrack('audio')]));
      await media.setMicEnabled(true);
      expect(media.micOn()).toBe(true);
    });

    it('stops the replacement if the call ends while peers are updating', async () => {
      const { media, microphone, room } = setup();
      microphone.readyState = 'ended';
      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValueOnce(createStream([replacement]));
      const commit = room.setLocalTrack.getMockImplementation()!;
      let finishReplacement!: () => void;
      room.setLocalTrack.mockImplementationOnce(async (...args) => {
        await commit(...args);
        await new Promise<void>((resolve) => {
          finishReplacement = resolve;
        });
      });
      const pending = media.setMicEnabled(true);
      await vi.waitFor(() => expect(finishReplacement).toBeDefined());
      dispose();
      finishReplacement();
      await pending;
      expect(replacement.stop).toHaveBeenCalledOnce();
    });

    it('retries failed peer publication with the live replacement on unmute', async () => {
      const { media, microphone, room } = setup();
      microphone.readyState = 'ended';
      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValueOnce(createStream([replacement]));
      const commit = room.setLocalTrack.getMockImplementation()!;
      room.setLocalTrack.mockImplementationOnce(async (...args) => {
        await commit(...args);
        throw new Error('peer replacement failed');
      });
      await expect(media.setMicEnabled(true)).rejects.toThrow(
        'peer replacement failed',
      );
      await media.setMicEnabled(false);
      expect(replacement.enabled).toBe(false);
      expect(room.setLocalTrack).toHaveBeenCalledTimes(1);
      await media.setMicEnabled(true);
      expect(room.setLocalTrack).toHaveBeenCalledTimes(2);
      expect(room.setLocalTrack).toHaveBeenLastCalledWith(
        MICROPHONE_SLOT_ID,
        replacement,
      );
      expect(getUserMedia).toHaveBeenCalledOnce();
      expect(replacement.stop).not.toHaveBeenCalled();
      expect(media.micOn()).toBe(true);
      await media.setMicEnabled(true);
      expect(room.setLocalTrack).toHaveBeenCalledTimes(2);
    });

    it('starts recovery for a new room without reusing the old pending recovery', async () => {
      const { media, microphone, room, setRoom } = setup();
      microphone.readyState = 'ended';
      let resolveOldCapture!: (stream: MediaStream) => void;
      getUserMedia.mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveOldCapture = resolve;
          }),
      );
      const oldPending = media.setMicEnabled(true);
      const newTracks: MediaStreamTrack[] = [];
      const newRoom = {
        localStream: createStream(newTracks),
        setPresenceData: vi.fn(async () => {}),
        setLocalTrack: vi.fn(
          async (_slot: string, track: MediaStreamTrack | null) => {
            if (track) newTracks.push(track);
          },
        ),
      };
      setRoom(newRoom);
      let resolveNewCapture!: (stream: MediaStream) => void;
      getUserMedia.mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveNewCapture = resolve;
          }),
      );
      const newPending = media.setMicEnabled(true);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      const staleTrack = createTrack('audio');
      resolveOldCapture(createStream([staleTrack]));
      await oldPending;
      expect(staleTrack.stop).toHaveBeenCalledOnce();
      expect(media.micRecoveryPending()).toBe(true);
      expect(room.setLocalTrack).not.toHaveBeenCalled();
      // Finishing the old attempt must not clear the new room's pending attempt.
      const overlapping = media.setMicEnabled(true);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      const replacement = createTrack('audio');
      resolveNewCapture(createStream([replacement]));
      await Promise.all([newPending, overlapping]);
      expect(media.micRecoveryPending()).toBe(false);
      expect(newRoom.setLocalTrack).toHaveBeenCalledExactlyOnceWith(
        MICROPHONE_SLOT_ID,
        replacement,
      );
      expect(replacement.stop).not.toHaveBeenCalled();
      expect(media.micOn()).toBe(true);
    });

    it('waits until the app is visible to recover an ended microphone', async () => {
      const visibility = vi
        .spyOn(document, 'visibilityState', 'get')
        .mockReturnValue('hidden');
      const { media, microphone } = setup();
      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValue(createStream([replacement]));
      microphone.readyState = 'ended';
      microphone.dispatch('ended');
      expect(getUserMedia).not.toHaveBeenCalled();

      visibility.mockRestore();
      document.dispatchEvent(new Event('visibilitychange'));
      expect(getUserMedia).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(media.micOn()).toBe(true));
    });

    it('leaves a live microphone alone on devicechange', () => {
      const { deviceEvents, room } = setup();
      deviceEvents.dispatchEvent(new Event('devicechange'));
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(room.setLocalTrack).not.toHaveBeenCalled();
    });
  });

  describe('selecting a device during a call', () => {
    const savedMic = { deviceId: 'saved-mic', label: 'Saved mic' };
    const savedCamera = { deviceId: 'saved-camera', label: 'Saved camera' };
    const mic = { deviceId: 'mic', label: 'Mic' };
    const usbCamera = { deviceId: 'usb-camera', label: 'USB camera' };
    let dispose!: () => void;
    beforeEach(() => {
      getUserMedia.mockReset();
      setPreferredDevice('audioinput', savedMic);
      setPreferredDevice('videoinput', savedCamera);
    });
    afterEach(() => {
      dispose?.();
      // The call never changes what is saved.
      expect(getPreferredDevice('audioinput')).toEqual(savedMic);
      expect(getPreferredDevice('videoinput')).toEqual(savedCamera);
      localStorage.clear();
    });

    const requests = (kind: 'audio' | 'video', deviceId: string) =>
      expect.objectContaining({
        [kind]: expect.objectContaining({ deviceId: { exact: deviceId } }),
      });

    function setup() {
      const microphone = createTrack('audio');
      const camera = createTrack('video');
      const tracks: MediaStreamTrack[] = [microphone, camera];
      const localStream = createStream(tracks);
      const room = {
        localStream,
        setPresenceData: vi.fn(async () => {}),
        setLocalTrack: vi.fn(
          async (slot: string, track: MediaStreamTrack | null) => {
            const index = slot === MICROPHONE_SLOT_ID ? 0 : 1;
            if (track) tracks.splice(index, 1, track);
            else tracks.splice(index, 1);
          },
        ),
      };
      let media!: CallMedia;
      createRoot((cleanup) => {
        dispose = cleanup;
        media = createTestCallMedia({
          localStream: () => localStream,
          room: () => room,
          remoteMemberStreams: () => [],
        });
      });
      return { media, microphone, camera, room };
    }

    it('replaces the live microphone and leaves the camera alone', async () => {
      const { media, microphone, camera, room } = setup();
      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValueOnce(createStream([replacement]));
      expect(media.selectedDevice('audioinput')).toEqual(savedMic);

      await media.selectDevice('audioinput', mic);

      expect(media.selectedDevice('audioinput')).toEqual(mic);
      expect(getUserMedia).toHaveBeenCalledExactlyOnceWith(
        requests('audio', 'mic'),
      );
      expect(room.setLocalTrack).toHaveBeenCalledExactlyOnceWith(
        MICROPHONE_SLOT_ID,
        replacement,
      );
      expect(microphone.stop).toHaveBeenCalledOnce();
      expect(camera.stop).not.toHaveBeenCalled();
      expect(media.micOn()).toBe(true);
    });

    it('keeps a muted microphone muted and switches on unmute', async () => {
      const { media, room } = setup();
      await media.setMicEnabled(false);
      await media.selectDevice('audioinput', mic);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(media.selectedDevice('audioinput')).toEqual(mic);

      const replacement = createTrack('audio');
      getUserMedia.mockResolvedValueOnce(createStream([replacement]));
      await media.setMicEnabled(true);
      expect(getUserMedia).toHaveBeenCalledExactlyOnceWith(
        requests('audio', 'mic'),
      );
      expect(room.setLocalTrack).toHaveBeenCalledExactlyOnceWith(
        MICROPHONE_SLOT_ID,
        replacement,
      );
    });

    it.each([false, true])(
      'keeps the current microphone when the chosen one fails (muted first: %s)',
      async (mutedFirst) => {
        const { media, microphone } = setup();
        getUserMedia.mockRejectedValueOnce(
          new DOMException('in use', 'NotReadableError'),
        );
        if (mutedFirst) await media.setMicEnabled(false);
        const selected = media.selectDevice('audioinput', mic);
        if (mutedFirst) await selected;

        await expect(
          mutedFirst ? media.setMicEnabled(true) : selected,
        ).rejects.toThrow('in use');
        expect(microphone.stop).not.toHaveBeenCalled();
        expect(media.micOn()).toBe(true);
        expect(media.selectedDevice('audioinput')).toEqual(savedMic);
      },
    );

    it('retries the chosen device after a dead microphone fails to recover', async () => {
      const { media, microphone } = setup();
      microphone.readyState = 'ended';
      getUserMedia.mockRejectedValueOnce(new Error('in use'));
      await expect(media.selectDevice('audioinput', mic)).rejects.toThrow();
      expect(media.selectedDevice('audioinput')).toEqual(mic);

      getUserMedia.mockResolvedValueOnce(createStream([createTrack('audio')]));
      await media.selectDevice('audioinput', savedMic);
      expect(getUserMedia).toHaveBeenLastCalledWith(
        requests('audio', 'saved-mic'),
      );
      expect(media.micOn()).toBe(true);
    });

    it('returns to the system default without using the saved device', async () => {
      const { media } = setup();
      getUserMedia.mockResolvedValueOnce(createStream([createTrack('video')]));

      await media.selectDevice('videoinput', null);

      expect(media.selectedDevice('videoinput')).toBeNull();
      expect(getUserMedia.mock.calls[0]![0]!.video).not.toHaveProperty(
        'deviceId',
      );
    });

    it('ends on the latest camera after quick changes', async () => {
      const { media, camera, room } = setup();
      const first = createTrack('video');
      const second = createTrack('video');
      let openFirst!: (stream: MediaStream) => void;
      getUserMedia
        .mockReturnValueOnce(new Promise((resolve) => (openFirst = resolve)))
        .mockResolvedValueOnce(createStream([second]));

      const changes = [media.selectDevice('videoinput', null)];
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
      changes.push(media.selectDevice('videoinput', usbCamera));
      openFirst(createStream([first]));
      await Promise.all(changes);

      expect(getUserMedia).toHaveBeenLastCalledWith(
        requests('video', 'usb-camera'),
      );
      expect(room.setLocalTrack).toHaveBeenLastCalledWith(
        PRIMARY_VIDEO_SLOT_ID,
        second,
      );
      expect(camera.stop).toHaveBeenCalledOnce();
      expect(first.stop).toHaveBeenCalledOnce();
      expect(second.stop).not.toHaveBeenCalled();
      expect(media.selectedDevice('videoinput')).toEqual(usbCamera);
      expect(media.cameraPending()).toBe(false);
    });

    it('returns to the working camera only once the latest choice fails', async () => {
      const { media, camera } = setup();
      let failFirst!: (error: Error) => void;
      let failSecond!: (error: Error) => void;
      getUserMedia
        .mockReturnValueOnce(new Promise((_, reject) => (failFirst = reject)))
        .mockReturnValueOnce(new Promise((_, reject) => (failSecond = reject)));

      const first = media.selectDevice('videoinput', {
        deviceId: 'busy-camera',
        label: 'Busy camera',
      });
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
      const second = media.selectDevice('videoinput', usbCamera);
      failFirst(new Error('first in use'));
      await expect(first).rejects.toThrow('first in use');
      expect(media.selectedDevice('videoinput')).toEqual(usbCamera);

      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
      failSecond(new Error('second in use'));
      await expect(second).rejects.toThrow('second in use');
      expect(media.selectedDevice('videoinput')).toEqual(savedCamera);
      expect(camera.stop).not.toHaveBeenCalled();
      expect(media.cameraOn()).toBe(true);
    });

    it('uses the chosen camera when a camera that is off is turned on', async () => {
      const { media } = setup();
      await media.setCameraEnabled(false);
      await media.selectDevice('videoinput', usbCamera);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(media.cameraOn()).toBe(false);

      getUserMedia.mockResolvedValueOnce(createStream([createTrack('video')]));
      await media.setCameraEnabled(true);
      expect(getUserMedia).toHaveBeenCalledExactlyOnceWith(
        requests('video', 'usb-camera'),
      );
    });

    it('applies a camera chosen while the previous one was turning on and reports failure', async () => {
      const { media, room } = setup();
      await media.setCameraEnabled(false);
      let openSaved!: (stream: MediaStream) => void;
      const chosen = createTrack('video');
      getUserMedia
        .mockReturnValueOnce(new Promise((resolve) => (openSaved = resolve)))
        .mockResolvedValueOnce(createStream([chosen]));

      const turnedOn = media.setCameraEnabled(true);
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
      const selected = media.selectDevice('videoinput', usbCamera);
      expect(media.devicePending('videoinput')).toBe(true);
      openSaved(createStream([createTrack('video')]));
      await Promise.all([turnedOn, selected]);

      expect(media.devicePending('videoinput')).toBe(false);
      expect(room.setLocalTrack).toHaveBeenLastCalledWith(
        PRIMARY_VIDEO_SLOT_ID,
        chosen,
      );
      expect(getUserMedia).toHaveBeenLastCalledWith(
        requests('video', 'usb-camera'),
      );

      // A deferred choice that fails while turning the camera on rejects and reverts.
      await media.setCameraEnabled(false);
      const savedTrack = createTrack('video');
      getUserMedia
        .mockReturnValueOnce(new Promise((resolve) => (openSaved = resolve)))
        .mockRejectedValueOnce(new Error('camera busy'));
      const turningOnAgain = media.setCameraEnabled(true);
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(3));
      const failedSelect = media.selectDevice('videoinput', savedCamera);
      expect(media.devicePending('videoinput')).toBe(true);
      openSaved(createStream([savedTrack]));
      await turningOnAgain;
      await expect(failedSelect).rejects.toThrow('camera busy');
      expect(media.devicePending('videoinput')).toBe(false);
      expect(media.selectedDevice('videoinput')).toEqual(usbCamera);
    });

    it('skips superseded rapid switches so the final failure rejects', async () => {
      const { media } = setup();
      const firstTrack = createTrack('audio');
      let resolveFirst!: (stream: MediaStream) => void;
      getUserMedia
        .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
        .mockRejectedValueOnce(new Error('final mic failed'));

      const first = media.selectDevice('audioinput', mic);
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
      const second = media.selectDevice('audioinput', {
        deviceId: 'middle-mic',
        label: 'Middle mic',
      });
      const third = media.selectDevice('audioinput', {
        deviceId: 'final-mic',
        label: 'Final mic',
      });

      resolveFirst(createStream([firstTrack]));
      await first;
      await second;
      await expect(third).rejects.toThrow('final mic failed');

      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getUserMedia).toHaveBeenLastCalledWith(
        requests('audio', 'final-mic'),
      );
      expect(media.selectedDevice('audioinput')).toEqual(mic);
      expect(media.devicePending('audioinput')).toBe(false);
    });

    it('does not let a failed System default switch roll back a newer System default choice', async () => {
      const { media } = setup();
      let rejectFirst!: (error: Error) => void;
      const defaultTrack = createTrack('video');
      getUserMedia
        .mockReturnValueOnce(new Promise((_, reject) => (rejectFirst = reject)))
        .mockResolvedValueOnce(createStream([defaultTrack]));

      const first = media.selectDevice('videoinput', null);
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
      const middle = media.selectDevice('videoinput', usbCamera);
      const latest = media.selectDevice('videoinput', null);

      rejectFirst(new Error('first default failed'));
      await expect(first).rejects.toThrow('first default failed');
      await Promise.all([middle, latest]);

      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(media.selectedDevice('videoinput')).toBeNull();
    });

    it('does not let a camera flip overwrite an explicit System default chosen during the flip', async () => {
      const { media, camera } = setup();
      const initialDefault = createTrack('video');
      initialDefault.getSettings = () => ({ facingMode: 'user' });
      getUserMedia.mockResolvedValueOnce(createStream([initialDefault]));
      await media.selectDevice('videoinput', null);
      getUserMedia.mockClear();

      let resolveFlip!: (stream: MediaStream) => void;
      const rear = createTrack('video');
      Object.assign(rear, { label: 'Rear camera' });
      rear.getSettings = () => ({
        deviceId: 'rear-camera',
        facingMode: 'environment',
      });
      const defaultTrack = createTrack('video');
      getUserMedia
        .mockReturnValueOnce(new Promise((resolve) => (resolveFlip = resolve)))
        .mockResolvedValueOnce(createStream([defaultTrack]));

      const flipping = media.switchCamera();
      await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
      const middle = media.selectDevice('videoinput', usbCamera);
      const backToDefault = media.selectDevice('videoinput', null);

      resolveFlip(createStream([rear]));
      await Promise.all([flipping, middle, backToDefault]);

      expect(media.selectedDevice('videoinput')).toBeNull();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getUserMedia.mock.calls[1]![0]!.video).not.toHaveProperty(
        'deviceId',
      );
      expect(camera.stop).toHaveBeenCalledOnce();
    });

    it('selects the flipped camera and keeps it when video is turned off and on', async () => {
      const { media, camera } = setup();
      camera.getSettings = () => ({ facingMode: 'user' });
      const rear = createTrack('video');
      Object.assign(rear, { label: 'Rear camera' });
      rear.getSettings = () => ({
        deviceId: 'rear-camera',
        facingMode: 'environment',
      });
      getUserMedia.mockResolvedValueOnce(createStream([rear]));

      await media.switchCamera();
      expect(media.selectedDevice('videoinput')).toEqual({
        deviceId: 'rear-camera',
        label: 'Rear camera',
      });

      await media.setCameraEnabled(false);
      getUserMedia.mockResolvedValueOnce(createStream([createTrack('video')]));
      await media.setCameraEnabled(true);
      expect(getUserMedia).toHaveBeenLastCalledWith(
        requests('video', 'rear-camera'),
      );
    });

    it('tells the other person while the system pauses the camera', async () => {
      const { camera, room } = setup();
      camera.muted = true;
      camera.dispatch('mute');
      await vi.waitFor(() =>
        expect(room.setPresenceData).toHaveBeenLastCalledWith({
          micOn: true,
          cameraOn: true,
          videoPaused: true,
        }),
      );

      camera.muted = false;
      camera.dispatch('unmute');
      await vi.waitFor(() =>
        expect(room.setPresenceData).toHaveBeenLastCalledWith({
          micOn: true,
          cameraOn: true,
          videoPaused: false,
        }),
      );
    });
  });

  it('does not offer camera switching for duplicate entries from one camera', async () => {
    navigator.mediaDevices.enumerateDevices = vi.fn(async () => [
      createVideoDevice('default', 'camera-1'),
      createVideoDevice('camera-1', 'camera-1'),
    ]);
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => undefined,
      room: () => undefined,
    };
    let media!: CallMedia;
    let dispose!: () => void;
    createRoot((rootDispose) => {
      dispose = rootDispose;
      media = createTestCallMedia(p2p);
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(media.cameraSwitchAvailable()).toBe(false);
    dispose();
  });

  it.each([false, true])(
    'acquires, publishes, and switches video (facing mode: %s)',
    async (reportsFacingMode) => {
      const microphone = createTrack('audio');
      const camera = createTrack('video');
      const localTracks: MediaStreamTrack[] = [microphone];
      const localStream = createStream(localTracks);
      const cameraStream = createStream([camera]);
      getUserMedia.mockResolvedValue(cameraStream);

      const room = {
        localStream,
        memberPresence: [{ memberId: 'local', data: { cameraOn: true } }],
        peerId: 'local',
        setPresenceData: vi.fn(async () => {}),
        setLocalTrack: vi.fn(
          async (_slotId: string, track: MediaStreamTrack | null) => {
            if (track) {
              if (track) localTracks.push(track);
              localStream.dispatch('addtrack');
            }
          },
        ),
      };
      const p2p = {
        remoteMemberStreams: () => [],
        localStream: () => localStream,
        room: () => room,
      };

      await createRoot(async (dispose) => {
        const media = createTestCallMedia(p2p);

        expect(media.cameraOn()).toBe(false);
        await media.setMicEnabled(false);
        expect(media.micOn()).toBe(false);
        expect(media.micRecoveryPending()).toBe(false);
        expect(room.setPresenceData).toHaveBeenCalledWith({
          cameraOn: false,
          micOn: false,
        });
        await media.setCameraEnabled(true);

        expect(getUserMedia).toHaveBeenCalledWith({
          video: expect.any(Object),
        });
        expect(room.setLocalTrack).toHaveBeenCalledWith(
          PRIMARY_VIDEO_SLOT_ID,
          camera,
        );
        expect(media.cameraOn()).toBe(true);
        expect(room.setPresenceData).toHaveBeenCalledWith({
          cameraOn: true,
          micOn: false,
        });

        const backCamera = createTrack('video');
        camera.getSettings = () => ({
          deviceId: 'facetime-camera',
          ...(reportsFacingMode ? { facingMode: 'user' } : {}),
        });
        backCamera.getSettings = () => ({
          deviceId: 'iphone-camera',
          ...(reportsFacingMode ? { facingMode: 'environment' } : {}),
        });
        navigator.mediaDevices.enumerateDevices = vi.fn(async () => [
          createVideoDevice('facetime-camera', 'facetime-group'),
          createVideoDevice('iphone-camera', 'iphone-group'),
          ...(reportsFacingMode
            ? [createVideoDevice('telephoto-camera', 'telephoto-group')]
            : []),
        ]);
        getUserMedia.mockResolvedValue(createStream([backCamera]));

        await media.switchCamera();

        expect(getUserMedia).toHaveBeenLastCalledWith({
          video: expect.objectContaining(
            reportsFacingMode
              ? { facingMode: { exact: 'environment' } }
              : { deviceId: { exact: 'iphone-camera' } },
          ),
        });
        expect(room.setLocalTrack).toHaveBeenLastCalledWith(
          PRIMARY_VIDEO_SLOT_ID,
          backCamera,
        );
        expect(media.rearCamera()).toBe(reportsFacingMode);
        expect(camera.stop).toHaveBeenCalledOnce();

        const frontCamera = createTrack('video');
        getUserMedia.mockResolvedValue(createStream([frontCamera]));

        await media.switchCamera();

        expect(getUserMedia).toHaveBeenLastCalledWith({
          video: expect.objectContaining(
            reportsFacingMode
              ? { facingMode: { exact: 'user' } }
              : { deviceId: { exact: 'facetime-camera' } },
          ),
        });
        expect(room.setLocalTrack).toHaveBeenLastCalledWith(
          PRIMARY_VIDEO_SLOT_ID,
          frontCamera,
        );
        expect(media.rearCamera()).toBe(false);
        expect(backCamera.stop).toHaveBeenCalledOnce();

        if (reportsFacingMode) {
          // No camera satisfies the opposite facing mode: cycle by device.
          const fallbackCamera = createTrack('video');
          frontCamera.getSettings = () => ({
            deviceId: 'facetime-camera',
            facingMode: 'user',
          });
          for (const name of ['NotAllowedError', 'NotReadableError']) {
            const error = new DOMException('Camera unavailable', name);
            const requestsBefore = getUserMedia.mock.calls.length;
            getUserMedia.mockRejectedValueOnce(error);

            await expect(media.switchCamera()).rejects.toBe(error);

            expect(getUserMedia).toHaveBeenCalledTimes(requestsBefore + 1);
            expect(frontCamera.stop).not.toHaveBeenCalled();
          }
          getUserMedia.mockRejectedValueOnce(
            new DOMException('No opposite camera', 'OverconstrainedError'),
          );
          getUserMedia.mockResolvedValue(createStream([fallbackCamera]));

          await media.switchCamera();

          expect(getUserMedia).toHaveBeenLastCalledWith({
            video: expect.objectContaining({
              deviceId: { exact: 'iphone-camera' },
            }),
          });
          expect(room.setLocalTrack).toHaveBeenLastCalledWith(
            PRIMARY_VIDEO_SLOT_ID,
            fallbackCamera,
          );
          expect(frontCamera.stop).toHaveBeenCalledOnce();
        }
        dispose();
      });
    },
  );

  it('serializes microphone and camera presence updates', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    camera.enabled = false;
    const localStream = createStream([microphone, camera]);
    let releaseFirstUpdate!: () => void;
    const firstUpdate = new Promise<void>((resolve) => {
      releaseFirstUpdate = resolve;
    });
    const room = {
      localStream,
      memberPresence: [
        {
          memberId: 'local',
          data: { cameraOn: false, micOn: true },
        },
      ],
      peerId: 'local',
      setPresenceData: vi.fn(
        async (data: { cameraOn: boolean; micOn: boolean }) => {
          if (room.setPresenceData.mock.calls.length === 1) {
            await firstUpdate;
          }
          room.memberPresence[0]!.data = data;
        },
      ),
      setLocalTrack: vi.fn(async () => {}),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    await createRoot(async (dispose) => {
      const media = createTestCallMedia(p2p);
      const microphoneUpdate = media.setMicEnabled(false);
      const cameraUpdate = media.setCameraEnabled(true);

      await Promise.resolve();
      expect(room.setPresenceData).toHaveBeenCalledOnce();

      releaseFirstUpdate();
      await Promise.all([microphoneUpdate, cameraUpdate]);

      expect(room.setPresenceData).toHaveBeenLastCalledWith({
        cameraOn: true,
        micOn: false,
      });
      dispose();
    });
  });

  it('shows an enabled live camera even when presence publishing fails', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    camera.enabled = false;
    const localStream = createStream([microphone, camera]);
    const publishError = new Error('presence unavailable');
    const room = {
      localStream,
      memberPresence: [],
      peerId: 'local',
      setPresenceData: vi.fn(async () => {
        throw publishError;
      }),
      setLocalTrack: vi.fn(async () => {}),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    await createRoot(async (dispose) => {
      const media = createTestCallMedia(p2p);

      await expect(media.setCameraEnabled(true)).rejects.toBe(publishError);

      expect(camera.enabled).toBe(true);
      expect(media.cameraOn()).toBe(true);
      dispose();
    });
  });

  it('updates camera state when a dynamically acquired track ends', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    const localTracks: MediaStreamTrack[] = [microphone];
    const localStream = createStream(localTracks);
    getUserMedia.mockResolvedValue(createStream([camera]));

    const room = {
      localStream,
      memberPresence: [],
      peerId: 'local',
      setPresenceData: vi.fn(async () => {}),
      setLocalTrack: vi.fn(
        async (_slotId: string, track: MediaStreamTrack | null) => {
          if (track) localTracks.push(track);
          localStream.dispatch('addtrack');
        },
      ),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    await createRoot(async (dispose) => {
      const media = createTestCallMedia(p2p);
      await media.setCameraEnabled(true);

      camera.readyState = 'ended';
      camera.dispatch('ended');

      expect(media.cameraOn()).toBe(false);
      dispose();
    });
  });

  it('unpublishes and stops the camera when video is disabled', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    const localTracks: MediaStreamTrack[] = [microphone, camera];
    const localStream = createStream(localTracks);
    const room = {
      localStream,
      memberPresence: [],
      peerId: 'local',
      setPresenceData: vi.fn(async () => {}),
      setLocalTrack: vi.fn(
        async (_slotId: string, track: MediaStreamTrack | null) => {
          if (track === null)
            localTracks.splice(localTracks.indexOf(camera), 1);
        },
      ),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    await createRoot(async (dispose) => {
      const media = createTestCallMedia(p2p);

      await media.setCameraEnabled(false);

      expect(room.setLocalTrack).toHaveBeenCalledWith(
        PRIMARY_VIDEO_SLOT_ID,
        null,
      );
      expect(camera.stop).toHaveBeenCalledOnce();
      expect(media.cameraOn()).toBe(false);
      expect(room.setPresenceData).toHaveBeenCalledWith({
        cameraOn: false,
        micOn: true,
      });
      dispose();
    });
  });

  it('publishes camera-off presence after a partially failed replacement', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    const localTracks: MediaStreamTrack[] = [microphone, camera];
    const localStream = createStream(localTracks);
    const replacementError = new Error('remote replacement failed');
    const room = {
      localStream,
      memberPresence: [{ memberId: 'local', data: { cameraOn: true } }],
      peerId: 'local',
      setPresenceData: vi.fn(async () => {}),
      setLocalTrack: vi.fn(async () => {
        localTracks.splice(localTracks.indexOf(camera), 1);
        throw replacementError;
      }),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    await createRoot(async (dispose) => {
      const media = createTestCallMedia(p2p);

      await expect(media.setCameraEnabled(false)).rejects.toBe(
        replacementError,
      );

      expect(room.setPresenceData).toHaveBeenCalledWith({
        cameraOn: false,
        micOn: true,
      });
      expect(camera.stop).toHaveBeenCalledOnce();
      dispose();
    });
  });

  it('publishes camera-on presence after a partially failed replacement', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    const localTracks: MediaStreamTrack[] = [microphone];
    const localStream = createStream(localTracks);
    getUserMedia.mockResolvedValue(createStream([camera]));
    const replacementError = new Error('remote replacement failed');
    const room = {
      localStream,
      memberPresence: [{ memberId: 'local', data: { cameraOn: false } }],
      peerId: 'local',
      setPresenceData: vi.fn(async () => {}),
      setLocalTrack: vi.fn(async () => {
        localTracks.push(camera);
        throw replacementError;
      }),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    await createRoot(async (dispose) => {
      const media = createTestCallMedia(p2p);

      await expect(media.setCameraEnabled(true)).rejects.toBe(replacementError);

      expect(room.setPresenceData).toHaveBeenCalledWith({
        cameraOn: true,
        micOn: true,
      });
      expect(camera.stop).not.toHaveBeenCalled();
      dispose();
    });
  });

  it('stops a dynamically acquired camera when the call controls dispose', async () => {
    const microphone = createTrack('audio');
    const camera = createTrack('video');
    const localTracks: MediaStreamTrack[] = [microphone];
    const localStream = createStream(localTracks);
    getUserMedia.mockResolvedValue(createStream([camera]));

    const room = {
      localStream,
      memberPresence: [],
      peerId: 'local',
      setPresenceData: vi.fn(async () => {}),
      setLocalTrack: vi.fn(
        async (_slotId: string, track: MediaStreamTrack | null) => {
          if (track) {
            if (track) localTracks.push(track);
            localStream.dispatch('addtrack');
          }
        },
      ),
    };
    const p2p = {
      remoteMemberStreams: () => [],
      localStream: () => localStream,
      room: () => room,
    };

    let media!: CallMedia;
    let dispose!: () => void;
    createRoot((rootDispose) => {
      dispose = rootDispose;
      media = createTestCallMedia(p2p);
    });

    await media.setCameraEnabled(true);
    dispose();

    expect(camera.stop).toHaveBeenCalledOnce();
    expect(microphone.stop).not.toHaveBeenCalled();
  });
});

describe('face mask lifecycle', () => {
  afterEach(() => vi.unstubAllGlobals());
  async function toggleAndApply(media: CallMedia) {
    const pending = media.toggleFaceMask();
    await Promise.resolve();
    if (media.faceMaskPreview()) media.applyFaceMask();
    await pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    maskMocks.isFaceMaskSupported.mockReturnValue(true);
    vi.stubGlobal('MediaStream', function (tracks: MediaStreamTrack[]) {
      return createStream(tracks);
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: '',
        mediaDevices: { enumerateDevices: async () => [] },
      },
    });
  });
  function setup(
    initialRemotes: {
      memberId: string;
      stream: MediaStream;
      data: { cameraOn?: boolean; screenShare?: boolean };
    }[] = [
      {
        memberId: 'remote',
        stream: createStream([createTrack('audio')]),
        data: {},
      },
    ],
  ) {
    const [remotes, setRemotes] = createSignal(initialRemotes);
    const camera = createTrack('video');
    const filtered = createTrack('video');
    const tracks: MediaStreamTrack[] = [camera];
    const stream = createStream(tracks);
    const mask = { track: filtered, dispose: vi.fn(() => filtered.stop()) };
    maskMocks.createFaceMask.mockResolvedValue(mask);
    const room = {
      localStream: stream,
      setPresenceData: vi.fn(async () => {}),
      setLocalTrack: vi.fn(
        async (_slot: string, track: MediaStreamTrack | null) => {
          tracks.splice(0, tracks.length, ...(track ? [track] : []));
        },
      ),
    };
    let media!: CallMedia;
    let dispose!: () => void;
    createRoot((cleanup) => {
      dispose = cleanup;
      media = createTestCallMedia({
        localStream: () => stream,
        room: () => room,
        remoteMemberStreams: () =>
          remotes().map(({ memberId, stream }) => ({ memberId, stream })),
        memberPresence: () =>
          remotes().map(({ memberId, data }) => ({ memberId, data })),
      });
    });
    return {
      camera,
      filtered,
      mask,
      room,
      media,
      dispose,
      stream,
      tracks,
      setRemotes,
    };
  }

  it.each(['capture', 'ended', 'camera-off'])(
    'defaults to the remote capture source and handles %s',
    async (action) => {
      const remote = createTrack('video');
      const { media, mask, room, dispose, setRemotes } = setup([
        {
          memberId: 'remote',
          stream: createStream([remote]),
          data: { cameraOn: true },
        },
      ]);
      let ready!: () => void;
      maskMocks.createFaceMask.mockImplementation(
        (_camera, signal, { onCaptureReady }: FaceMaskOptions = {}) =>
          new Promise((resolve, reject) => {
            ready = () => onCaptureReady!(() => resolve(mask));
            signal!.addEventListener(
              'abort',
              () => reject(new Error('cancelled')),
              { once: true },
            );
          }),
      );
      expect(media.remoteCaptureAvailable()).toBe(true);
      const pending = media.toggleFaceMask();
      expect(media.faceMaskCaptureTrack()).toBe(remote);
      expect(media.faceMaskOutline()).toBe(false);
      expect(maskMocks.createFaceMask.mock.calls[0]![2]!.captureTrack!()).toBe(
        remote,
      );
      expect(room.setLocalTrack).not.toHaveBeenCalled();
      if (action === 'capture') {
        ready();
        media.captureFaceMask();
        await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
        media.applyFaceMask();
      } else if (action === 'ended') {
        remote.dispatch('ended');
      } else {
        setRemotes([]);
      }
      await pending;
      expect(media.faceMaskOn()).toBe(action === 'capture');
      expect(media.faceMaskError()).toBe('');
      expect(
        maskMocks.createFaceMask.mock.calls[0]![2]!.captureTrack!(),
      ).toBeUndefined();
      dispose();
      expect(remote.stop).not.toHaveBeenCalled();
    },
  );

  it.each([
    { data: [] },
    { data: [{ cameraOn: true, screenShare: true }] },
    { data: [{ cameraOn: false }] },
    { data: [{ cameraOn: true }, { cameraOn: true }] },
  ])(
    'does not select an ambiguous or unavailable remote camera: %j',
    ({ data }) => {
      const { media, dispose } = setup(
        data.map((data, index) => ({
          memberId: String(index),
          stream: createStream([createTrack('video')]),
          data,
        })),
      );
      expect(media.remoteCaptureAvailable()).toBe(false);
      dispose();
    },
  );

  it('makes the mask available without loading libraries or replacing the camera', () => {
    const { media, room, dispose } = setup([]);
    expect(media.faceMaskSupported()).toBe(true);
    expect(maskMocks.preloadFaceMask).not.toHaveBeenCalled();
    expect(maskMocks.createFaceMask).not.toHaveBeenCalled();
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    expect(media.faceMaskOn()).toBe(false);
    dispose();
  });

  it('starts mask initialization once remote media flows', async () => {
    const { media, room, dispose, setRemotes } = setup([]);
    expect(media.mediaFlowing()).toBe(false);
    await toggleAndApply(media);
    expect(maskMocks.createFaceMask).not.toHaveBeenCalled();
    expect(maskMocks.preloadFaceMask).not.toHaveBeenCalled();
    expect(room.setLocalTrack).not.toHaveBeenCalled();

    setRemotes([
      {
        memberId: 'remote',
        stream: createStream([createTrack('audio')]),
        data: {},
      },
    ]);
    expect(media.mediaFlowing()).toBe(true);
    expect(maskMocks.preloadFaceMask).toHaveBeenCalledOnce();
    expect(maskMocks.createFaceMask).not.toHaveBeenCalled();
    await toggleAndApply(media);
    expect(maskMocks.createFaceMask).toHaveBeenCalledOnce();
    dispose();
  });

  it('waits for remote media to arrive and unmute', () => {
    const { media, dispose, setRemotes } = setup([]);
    expect(media.mediaFlowing()).toBe(false);
    expect(maskMocks.preloadFaceMask).not.toHaveBeenCalled();
    const remote = createTrack('audio');
    remote.muted = true;
    setRemotes([
      { memberId: 'remote', stream: createStream([remote]), data: {} },
    ]);
    expect(maskMocks.preloadFaceMask).not.toHaveBeenCalled();
    remote.muted = false;
    remote.dispatch('unmute');
    expect(media.mediaFlowing()).toBe(true);
    expect(maskMocks.preloadFaceMask).toHaveBeenCalledOnce();
    remote.muted = true;
    remote.dispatch('mute');
    expect(media.mediaFlowing()).toBe(false);
    remote.muted = false;
    remote.dispatch('unmute');
    expect(maskMocks.preloadFaceMask).toHaveBeenCalledOnce();
    dispose();
  });

  it('waits for a live local camera before preloading', () => {
    const { media, stream, tracks, camera, dispose, setRemotes } = setup([]);
    tracks.length = 0;
    stream.dispatch('removetrack');
    setRemotes([
      {
        memberId: 'remote',
        stream: createStream([createTrack('audio')]),
        data: {},
      },
    ]);
    expect(media.mediaFlowing()).toBe(false);
    expect(maskMocks.preloadFaceMask).not.toHaveBeenCalled();
    tracks.push(camera);
    stream.dispatch('addtrack');
    expect(media.mediaFlowing()).toBe(true);
    expect(maskMocks.preloadFaceMask).toHaveBeenCalledOnce();
    camera.readyState = 'ended';
    camera.dispatch('ended');
    expect(media.mediaFlowing()).toBe(false);
    dispose();
  });

  it('skips the feature in unsupported environments', async () => {
    maskMocks.isFaceMaskSupported.mockReturnValueOnce(false);
    const { media, room, camera, dispose } = setup();
    expect(media.faceMaskSupported()).toBe(false);
    expect(maskMocks.preloadFaceMask).not.toHaveBeenCalled();
    await toggleAndApply(media);
    expect(maskMocks.createFaceMask).not.toHaveBeenCalled();
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    expect(camera.stop).not.toHaveBeenCalled();
    dispose();
  });

  it.each(['sync', 'async'])(
    'contains %s preload failures without changing call tracks',
    async (mode) => {
      maskMocks.preloadFaceMask.mockImplementationOnce(() => {
        const error = new FaceMaskInitializationError('Model unavailable');
        if (mode === 'sync') throw error;
        return Promise.reject(error);
      });
      const { media, room, camera, dispose } = setup();
      await Promise.resolve();
      expect(media.faceMaskError()).toBe('Model unavailable');
      expect(media.faceMaskSupported()).toBe(false);
      expect(media.cameraOn()).toBe(true);
      expect(room.setLocalTrack).not.toHaveBeenCalled();
      expect(camera.stop).not.toHaveBeenCalled();
      dispose();
    },
  );

  it.each([
    new Error('Could not load face mask libraries'),
    new TypeError('Failed to fetch'),
    new Error('Request to model.json failed with status code 503'),
    new Error('Model unavailable'),
    'Unknown failure',
  ])(
    'keeps the feature retryable after preload rejects with %s',
    async (error) => {
      maskMocks.preloadFaceMask.mockRejectedValueOnce(error);
      const { media, room, camera, dispose } = setup();
      await Promise.resolve();
      expect(media.faceMaskError()).toBe(
        error instanceof Error ? error.message : 'Face mask failed',
      );
      expect(media.faceMaskSupported()).toBe(true);
      expect(room.setLocalTrack).not.toHaveBeenCalled();
      expect(camera.stop).not.toHaveBeenCalled();
      await toggleAndApply(media);
      expect(maskMocks.createFaceMask).toHaveBeenCalledOnce();
      expect(media.faceMaskOn()).toBe(true);
      expect(media.faceMaskError()).toBe('');
      dispose();
    },
  );

  it('hides the feature when backend initialization fails on a retry', async () => {
    maskMocks.preloadFaceMask.mockRejectedValueOnce(
      new TypeError('Failed to fetch'),
    );
    const { media, room, camera, dispose } = setup();
    await Promise.resolve();
    maskMocks.createFaceMask.mockRejectedValueOnce(
      new FaceMaskInitializationError('WebGL backend unavailable'),
    );
    await toggleAndApply(media);
    expect(media.faceMaskSupported()).toBe(false);
    expect(media.faceMaskError()).toBe('WebGL backend unavailable');
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    expect(camera.stop).not.toHaveBeenCalled();
    dispose();
  });

  it('keeps the camera live until capture and allows cancellation', async () => {
    const { camera, mask, room, media, dispose } = setup();
    maskMocks.createFaceMask.mockImplementation(
      (_camera, signal, { onCaptureReady }: FaceMaskOptions = {}) =>
        new Promise((resolve, reject) => {
          onCaptureReady!(() => resolve(mask));
          signal!.addEventListener(
            'abort',
            () => reject(new Error('cancelled')),
            { once: true },
          );
        }),
    );
    const cancelled = media.toggleFaceMask();
    expect(media.faceMaskCapturing()).toBe(true);
    expect(media.faceMaskCaptureReady()).toBe(true);
    expect(room.localStream.getVideoTracks()).toEqual([camera]);
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    media.cancelFaceMaskCapture();
    await cancelled;
    expect(media.faceMaskCapturing()).toBe(false);
    expect(media.cameraPending()).toBe(false);
    expect(media.faceMaskError()).toBe('');
    const captured = media.toggleFaceMask();
    media.captureFaceMask();
    await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    media.applyFaceMask();
    await captured;
    expect(media.faceMaskOn()).toBe(true);
    expect(media.faceMaskCaptureReady()).toBe(false);
    dispose();
  });

  it('retakes or cancels a private preview without publishing it', async () => {
    const { media, mask, room, dispose } = setup();
    const pending = media.toggleFaceMask();
    await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    media.retakeFaceMask();
    await vi.waitFor(() =>
      expect(maskMocks.createFaceMask).toHaveBeenCalledTimes(2),
    );
    expect(mask.dispose).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
    media.cancelFaceMaskCapture();
    await pending;
    expect(mask.dispose).toHaveBeenCalledTimes(2);
    expect(media.faceMaskPreview()).toBeUndefined();
    expect(media.cameraPending()).toBe(false);
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    dispose();
  });

  it.each(['source', 'mode'])(
    'restarts a private preview when changing %s',
    async (change) => {
      const remote = createTrack('video');
      const { media, mask, room, dispose } = setup([
        {
          memberId: 'remote',
          stream: createStream([remote]),
          data: { cameraOn: true },
        },
      ]);
      const pending = media.toggleFaceMask();
      await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
      maskMocks.createFaceMask.mock.calls[0]![2]!.onCaptureStatus!(2);
      expect(media.faceMaskCaptureStatus()).toBe(2);
      if (change === 'source') media.setFaceMaskSource(false);
      else media.toggleFaceMaskOutline();
      expect(media.faceMaskPreview()).toBeUndefined();
      expect(media.faceMaskCaptureStatus()).toBe('preparing');
      await vi.waitFor(() =>
        expect(maskMocks.createFaceMask).toHaveBeenCalledTimes(2),
      );
      expect(mask.dispose).toHaveBeenCalledOnce();
      const options = maskMocks.createFaceMask.mock.calls[1]![2]!;
      expect(options.captureMode!()).toBe(
        change === 'mode' ? 'outline' : 'detected',
      );
      expect(options.captureTrack!()).toBe(
        change === 'source' ? undefined : remote,
      );
      await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
      media.applyFaceMask();
      await pending;
      expect(room.setLocalTrack).toHaveBeenCalledOnce();
      dispose();
    },
  );

  it('restarts a pending capture when the mode changes', async () => {
    const { media, mask, room, dispose } = setup();
    maskMocks.createFaceMask.mockImplementationOnce(
      (_camera, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener(
            'abort',
            () => reject(new Error('cancelled')),
            { once: true },
          );
        }),
    );
    const pending = media.toggleFaceMask();
    media.toggleFaceMaskOutline();
    await vi.waitFor(() =>
      expect(maskMocks.createFaceMask).toHaveBeenCalledTimes(2),
    );
    await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
    expect(media.faceMaskError()).toBe('');
    media.cancelFaceMaskCapture();
    await pending;
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    dispose();
  });

  it('disposes a pending preview when the call ends', async () => {
    const { media, mask, room, dispose } = setup();
    const pending = media.toggleFaceMask();
    await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
    dispose();
    await pending;
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(room.setLocalTrack).not.toHaveBeenCalled();
  });
  it('keeps camera controls locked after capture fails until mask restoration settles', async () => {
    const { media, room, dispose } = setup();
    await toggleAndApply(media);
    let finishRestoration!: () => void;
    room.setLocalTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRestoration = resolve;
        }),
    );
    const error = new DOMException('Capture denied', 'NotAllowedError');
    const getDisplayMedia = vi.fn().mockRejectedValue(error);
    Object.assign(navigator.mediaDevices, { getDisplayMedia });
    let settled = false;
    const pending = media.toggleScreenShare().catch((failure: unknown) => {
      settled = true;
      return failure;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(settled).toBe(false);
    expect(media.cameraPending()).toBe(true);
    await media.toggleScreenShare();
    expect(getDisplayMedia).toHaveBeenCalledOnce();

    finishRestoration();
    expect(await pending).toBe(error);
    expect(media.cameraPending()).toBe(false);
    dispose();
  });

  it('publishes the mask and restores the live camera without reacquiring it', async () => {
    const { camera, filtered, mask, room, media, dispose } = setup();
    await toggleAndApply(media);
    expect(room.setLocalTrack).toHaveBeenLastCalledWith(
      PRIMARY_VIDEO_SLOT_ID,
      filtered,
    );
    expect(media.faceMaskOn()).toBe(true);
    expect(camera.stop).not.toHaveBeenCalled();
    await toggleAndApply(media);
    expect(room.setLocalTrack).toHaveBeenLastCalledWith(
      PRIMARY_VIDEO_SLOT_ID,
      camera,
    );
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(media.faceMaskOn()).toBe(false);
    dispose();
  });

  it('restores the camera after remote media stops and blocks reactivation', async () => {
    const { camera, mask, room, media, dispose, setRemotes } = setup();
    await toggleAndApply(media);
    setRemotes([]);
    expect(media.mediaFlowing()).toBe(false);
    await toggleAndApply(media);
    expect(room.setLocalTrack).toHaveBeenLastCalledWith(
      PRIMARY_VIDEO_SLOT_ID,
      camera,
    );
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(media.faceMaskOn()).toBe(false);
    await toggleAndApply(media);
    expect(maskMocks.createFaceMask).toHaveBeenCalledOnce();
    dispose();
  });

  it('cancels a failed private preview without publishing it', async () => {
    const { camera, mask, room, media, dispose } = setup();
    const pending = media.toggleFaceMask();
    await vi.waitFor(() => expect(media.faceMaskPreview()).toBeDefined());
    maskMocks.createFaceMask.mock.calls[0]![2]!.onError!(
      new Error('Face mask tracking stopped. Try again.'),
    );
    await pending;
    expect(media.faceMaskPreview()).toBeUndefined();
    expect(media.faceMaskCapturing()).toBe(false);
    expect(media.faceMaskError()).toBe(
      'Face mask tracking stopped. Try again.',
    );
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(camera.stop).not.toHaveBeenCalled();
    dispose();
  });

  it('restores the camera and reports a renderer failure after publishing', async () => {
    const { camera, mask, room, media, dispose } = setup();
    await toggleAndApply(media);
    const { onError } = maskMocks.createFaceMask.mock.calls[0]![2]!;
    onError!(new Error('Renderer stopped'));
    await vi.waitFor(() => expect(media.faceMaskOn()).toBe(false));
    expect(room.setLocalTrack).toHaveBeenLastCalledWith(
      PRIMARY_VIDEO_SLOT_ID,
      camera,
    );
    expect(media.faceMaskError()).toBe('Renderer stopped');
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(camera.stop).not.toHaveBeenCalled();
    dispose();
  });

  it('camera off disposes the effect and stops the retained camera', async () => {
    const { camera, mask, room, media, dispose } = setup();
    await toggleAndApply(media);
    await media.setCameraEnabled(false);
    expect(room.setLocalTrack).toHaveBeenLastCalledWith(
      PRIMARY_VIDEO_SLOT_ID,
      null,
    );
    expect(camera.stop).toHaveBeenCalledOnce();
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(media.cameraOn()).toBe(false);
    dispose();
  });

  it('completes camera off when restoring the raw camera fails', async () => {
    const { camera, filtered, mask, room, media, dispose } = setup();
    await toggleAndApply(media);
    const replaceTrack = room.setLocalTrack.getMockImplementation()!;
    room.setLocalTrack.mockImplementationOnce(async (slot, track) => {
      await replaceTrack(slot, track);
      throw new Error('Peer track replacement failed');
    });

    await media.setCameraEnabled(false);

    expect(room.setLocalTrack).toHaveBeenLastCalledWith(
      PRIMARY_VIDEO_SLOT_ID,
      null,
    );
    expect(camera.stop).toHaveBeenCalledOnce();
    expect(filtered.stop).toHaveBeenCalledOnce();
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(media.cameraOn()).toBe(false);
    expect(media.faceMaskOn()).toBe(false);
    expect(media.cameraPending()).toBe(false);
    expect(room.setPresenceData).toHaveBeenLastCalledWith(
      expect.objectContaining({ cameraOn: false }),
    );
    dispose();
  });

  it('hangup stops both the raw camera and filtered track', async () => {
    const { camera, mask, media, dispose } = setup();
    await toggleAndApply(media);
    dispose();
    expect(mask.dispose).toHaveBeenCalledOnce();
    expect(camera.stop).toHaveBeenCalledOnce();
  });

  it('does not publish a processor that completes after hangup', async () => {
    const { mask, room, media, dispose } = setup();
    let finish!: (mask: Awaited<ReturnType<typeof createFaceMask>>) => void;
    maskMocks.createFaceMask.mockImplementation(
      () =>
        new Promise<Awaited<ReturnType<typeof createFaceMask>>>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = media.toggleFaceMask();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    dispose();
    finish(mask);
    await pending;
    expect(room.setLocalTrack).not.toHaveBeenCalled();
    expect(mask.dispose).toHaveBeenCalledOnce();
  });

  it('leaves the original camera published when model loading fails', async () => {
    const { camera, room, media, dispose } = setup();
    maskMocks.createFaceMask.mockRejectedValue(new Error('Model unavailable'));
    await toggleAndApply(media);
    expect(room.localStream.getVideoTracks()).toEqual([camera]);
    expect(media.faceMaskError()).toBe('Model unavailable');
    expect(media.cameraPending()).toBe(false);
    dispose();
  });

  it('keeps rearCamera true while a face mask is previewed and applied on a rear camera', async () => {
    const { camera, filtered, room, media, dispose } = setup();
    camera.getSettings = () => ({ facingMode: 'environment' });
    // Re-sync after mutating the stub track's facingMode.
    room.localStream.dispatch('addtrack');
    expect(media.rearCamera()).toBe(true);

    const pending = media.toggleFaceMask();
    await Promise.resolve();
    expect(media.faceMaskPreview()).toBeDefined();
    expect(media.rearCamera()).toBe(true);

    media.applyFaceMask();
    await pending;
    expect(room.localStream.getVideoTracks()).toEqual([filtered]);
    expect(filtered.getSettings()).toEqual({});
    expect(media.rearCamera()).toBe(true);

    await media.toggleFaceMask();
    expect(room.localStream.getVideoTracks()).toEqual([camera]);
    expect(media.rearCamera()).toBe(true);
    dispose();
  });
});
