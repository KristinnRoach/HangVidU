import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { LocalTrackSlot } from '@kidlib/p2p';
import type { SolidP2PRoom } from '@kidlib/p2p/solid';

import {
  createFaceMask,
  preloadFaceMask,
  isFaceMaskSupported,
  FaceMaskInitializationError,
  type FaceMask,
  type FaceMaskCaptureStatus,
} from './face-mask/face-mask';

import {
  getAudioConstraints,
  getVideoConstraints,
} from './media-constraints.js';
import {
  getPreferredDevice,
  openPreferredUserMedia,
  type PreferredDevice,
  type PreferredDeviceKind,
} from './preferred-devices';
import { trackSendQuality } from './send-quality';

export const MICROPHONE_SLOT_ID = 'microphone';
export const PRIMARY_VIDEO_SLOT_ID = 'primary-video';

const CAMERA_FALLBACK_ERRORS = new Set([
  'NotFoundError',
  'OverconstrainedError',
  'NotReadableError',
]);

export function getMediaErrorName(err: unknown): string | undefined {
  if (err instanceof Error || err instanceof DOMException) {
    return err.name;
  }
  return undefined;
}

/**
 * Acquires local call media. When a video call fails because no camera is
 * available or readable, falls back to audio-only so users without a webcam
 * can still join with camera off and receive remote video.
 */
export function captureCallLocalStream(
  audioOnly = false,
  signal?: AbortSignal,
): Promise<MediaStream> {
  let audio: MediaTrackConstraints;
  let initial: Promise<MediaStream>;
  const audioDevice = getPreferredDevice('audioinput');
  try {
    audio = getAudioConstraints();
    // Start synchronously so iOS keeps the request within the tap's transient
    // user activation.
    initial = openPreferredUserMedia(
      { video: audioOnly ? false : getVideoConstraints(), audio },
      signal,
      { audioinput: audioDevice },
    );
  } catch (err) {
    return Promise.reject(err);
  }
  if (audioOnly) return initial;
  return initial.catch((err: unknown) => {
    const name = getMediaErrorName(err);
    if (!signal?.aborted && name && CAMERA_FALLBACK_ERRORS.has(name)) {
      return openPreferredUserMedia({ video: false, audio }, signal, {
        audioinput: audioDevice,
      });
    }
    throw err;
  });
}

const cameraKey = (device: MediaDeviceInfo) =>
  device.groupId || device.deviceId;

function uniqueCameras(devices: MediaDeviceInfo[]) {
  const cameras = devices.filter((device) => device.kind === 'videoinput');
  return cameras.filter(
    (camera, index) =>
      cameras.findIndex((other) => cameraKey(other) === cameraKey(camera)) ===
      index,
  );
}

export type CallMedia = {
  faceMaskSupported: Accessor<boolean>;
  mediaFlowing: Accessor<boolean>;
  faceMaskOn: Accessor<boolean>;
  faceMaskError: Accessor<string>;
  toggleFaceMask: () => Promise<void>;
  faceMaskCapturing: Accessor<boolean>;
  faceMaskCaptureStatus: Accessor<FaceMaskCaptureStatus>;
  faceMaskOutline: Accessor<boolean>;
  toggleFaceMaskOutline: () => void;
  faceMaskPreview: Accessor<MediaStream | undefined>;
  applyFaceMask: () => void;
  retakeFaceMask: () => void;
  dismissFaceMaskError: () => void;
  faceMaskCaptureTrack: Accessor<MediaStreamTrack | undefined>;
  remoteCaptureAvailable: Accessor<boolean>;
  setFaceMaskSource: (remote: boolean) => void;
  faceMaskCaptureReady: Accessor<boolean>;
  captureFaceMask: () => void;
  cancelFaceMaskCapture: () => void;
  micOn: Accessor<boolean>;
  micRecoveryPending: Accessor<boolean>;
  cameraOn: Accessor<boolean>;
  cameraPending: Accessor<boolean>;
  cameraSwitchAvailable: Accessor<boolean>;
  rearCamera: Accessor<boolean>;
  screenShareAvailable: Accessor<boolean>;
  screenSharing: Accessor<boolean>;
  setMicEnabled: (enabled: boolean) => Promise<void>;
  setCameraEnabled: (enabled: boolean) => Promise<void>;
  switchCamera: () => Promise<void>;
  /** The device chosen for this call, or null for the system default. */
  selectedDevice: (kind: PreferredDeviceKind) => PreferredDevice | null;
  /** True while a device switch for `kind` is still in flight. */
  devicePending: (kind: PreferredDeviceKind) => boolean;
  selectDevice: (
    kind: PreferredDeviceKind,
    device: PreferredDevice | null,
  ) => Promise<void>;
  toggleScreenShare: () => Promise<void>;
};

export function createCallLocalTrackSlots(
  stream: MediaStream,
): LocalTrackSlot[] {
  return [
    {
      id: MICROPHONE_SLOT_ID,
      kind: 'audio',
      track: stream.getAudioTracks()[0] ?? null,
    },
    {
      id: PRIMARY_VIDEO_SLOT_ID,
      kind: 'video',
      track: stream.getVideoTracks()[0] ?? null,
    },
  ];
}

export function createCallMedia(p2p: SolidP2PRoom): CallMedia {
  const localStream = () => p2p.localStream();
  const ownedCameraTracks = new Set<MediaStreamTrack>();
  const [micOn, setMicOn] = createSignal(false);
  const [micRecoveryPending, setMicRecoveryPending] = createSignal(false);
  // Keep user intent separate from a track ending when its device disappears.
  let microphoneEnabled =
    localStream()
      ?.getAudioTracks()
      .some((track) => track.enabled) ?? true;
  let activeMicRecovery:
    | {
        room: NonNullable<ReturnType<SolidP2PRoom['room']>>;
        promise: Promise<void>;
      }
    | undefined;
  let microphonePublicationFailed = false;
  // This call's devices. They start from the saved defaults and never change
  // them. `openedDevices` is the selection the latest track was opened with. It
  // differs while a switch is pending or waits for the device to be turned on.
  const openedDevices: Record<PreferredDeviceKind, PreferredDevice | null> = {
    audioinput: getPreferredDevice('audioinput'),
    videoinput: getPreferredDevice('videoinput'),
  };
  const [selectedDevices, setSelectedDevices] = createSignal({
    ...openedDevices,
  });
  const selectedDevice = (kind: PreferredDeviceKind) => selectedDevices()[kind];
  const setSelectedDevice = (
    kind: PreferredDeviceKind,
    device: PreferredDevice | null,
  ) => setSelectedDevices((devices) => ({ ...devices, [kind]: device }));
  const selectionChanged = (kind: PreferredDeviceKind) =>
    selectedDevice(kind)?.deviceId !== openedDevices[kind]?.deviceId;
  const [devicePendingCounts, setDevicePendingCounts] = createSignal({
    audioinput: 0,
    videoinput: 0,
  });
  const devicePending = (kind: PreferredDeviceKind) =>
    devicePendingCounts()[kind] > 0;
  const selectionRev: Record<PreferredDeviceKind, number> = {
    audioinput: 0,
    videoinput: 0,
  };
  let deviceSwitch = Promise.resolve();
  let activeCameraOp: Promise<void> | undefined;
  let recoveredMicrophone: MediaStreamTrack | undefined;
  let disposed = false;
  const [cameraOn, setCameraOn] = createSignal(false);
  const [cameraPending, setCameraPending] = createSignal(false);
  const [cameraSwitchAvailable, setCameraSwitchAvailable] = createSignal(false);
  const [rearCamera, setRearCamera] = createSignal(false);
  const [screenSharing, setScreenSharing] = createSignal(false);
  trackSendQuality(p2p, screenSharing);
  // hide screen-share on mobile — getDisplayMedia exists on iOS but
  // only shares the HangVidU app itself, so it's useless. Re-enable when mobile
  // screen capture actually works.
  const isMobile = /Mobi|Android/i.test(navigator.userAgent);
  const screenShareAvailable = () =>
    !isMobile && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const faceMaskApis = isFaceMaskSupported();
  // Set when the model itself fails to initialize (e.g. WebGL blocked), which
  // the API check above cannot detect without allocating a context.
  const [faceMaskBroken, setFaceMaskBroken] = createSignal(false);
  const faceMaskSupported = () => faceMaskApis && !faceMaskBroken();
  // True once both the local camera and at least one remote track are live.
  const [mediaFlowing, setMediaFlowing] = createSignal(false);
  createEffect(() => {
    const local = localStream();
    const remotes = p2p.remoteMemberStreams().map(({ stream }) => stream);
    const streams = [...(local ? [local] : []), ...remotes];
    const live = (track: MediaStreamTrack) =>
      track.readyState === 'live' && track.enabled && !track.muted;
    const update = () =>
      setMediaFlowing(
        !!local?.getVideoTracks().some(live) &&
          remotes.some((stream) => stream.getTracks().some(live)),
      );
    let tracks: MediaStreamTrack[] = [];
    const trackEvents = ['ended', 'mute', 'unmute'];
    const removeTracks = () => {
      for (const track of tracks)
        for (const event of trackEvents)
          track.removeEventListener(event, update);
    };
    const observeTracks = () => {
      removeTracks();
      tracks = streams.flatMap((stream) => stream.getTracks());
      for (const track of tracks)
        for (const event of trackEvents) track.addEventListener(event, update);
      update();
    };
    observeTracks();
    for (const stream of streams) {
      stream.addEventListener('addtrack', observeTracks);
      stream.addEventListener('removetrack', observeTracks);
    }
    onCleanup(() => {
      removeTracks();
      for (const stream of streams) {
        stream.removeEventListener('addtrack', observeTracks);
        stream.removeEventListener('removetrack', observeTracks);
      }
    });
  });
  const [faceMaskOn, setFaceMaskOn] = createSignal(false);
  const [faceMaskError, setFaceMaskError] = createSignal('');
  const maskAbort = new AbortController();
  let preloadStarted = false;
  createEffect(() => {
    // Defer the optional model until media is flowing.
    if (!faceMaskApis || !mediaFlowing() || preloadStarted) return;
    preloadStarted = true;
    // Also contain synchronous initialization failures in this optional feature.
    void (async () => {
      try {
        await preloadFaceMask();
      } catch (error) {
        if (!maskAbort.signal.aborted) {
          // Model loading can fail during a transient download. Only a
          // confirmed initialization failure makes the feature unavailable.
          if (error instanceof FaceMaskInitializationError)
            setFaceMaskBroken(true);
          setFaceMaskError(
            error instanceof Error ? error.message : 'Face mask failed',
          );
        }
      }
    })();
  });
  const [faceMaskOutline, setFaceMaskOutline] = createSignal(false);
  const [faceMaskPreview, setFaceMaskPreview] = createSignal<MediaStream>();
  let confirmMask: (() => void) | undefined;
  const [faceMaskCapturing, setFaceMaskCapturing] = createSignal(false);
  const [faceMaskCaptureStatus, setFaceMaskCaptureStatus] =
    createSignal<FaceMaskCaptureStatus>('preparing');
  const [captureAction, setCaptureAction] = createSignal<
    (() => void) | undefined
  >();
  const [captureTrack, setCaptureTrack] = createSignal<MediaStreamTrack>();
  const remoteCaptureTrack = () => {
    const candidates = p2p.remoteMemberStreams().filter(({ memberId }) => {
      const data = p2p
        .memberPresence()
        .find((member) => member.memberId === memberId)?.data;
      return data?.cameraOn === true && data?.screenShare !== true;
    });
    if (candidates.length !== 1) return undefined;
    return candidates[0]?.stream
      .getVideoTracks()
      .find(
        (track) => track.readyState === 'live' && track.enabled && !track.muted,
      );
  };
  let captureAbort: AbortController | undefined;
  let captureAttempt: AbortController | undefined;
  const restartFaceMaskCapture = () => {
    captureAttempt?.abort();
    setFaceMaskCaptureStatus('preparing');
    setFaceMaskPreview(undefined);
    setCaptureAction(undefined);
  };
  createEffect(() => {
    const track = captureTrack();
    if (!track) return;
    if (remoteCaptureTrack() !== track) captureAbort?.abort();
    const cancel = () => captureAbort?.abort();
    track.addEventListener('ended', cancel);
    track.addEventListener('mute', cancel);
    onCleanup(() => {
      track.removeEventListener('ended', cancel);
      track.removeEventListener('mute', cancel);
    });
  });
  let mask: FaceMask | undefined;
  let maskCamera: MediaStreamTrack | undefined;

  function disposeMask() {
    mask?.dispose();
    mask = undefined;
    maskCamera = undefined;
    setFaceMaskOn(false);
  }

  async function restoreMaskCamera() {
    if (!mask) return;
    const room = p2p.room();
    const camera = maskCamera;
    if (room && camera?.readyState === 'live') {
      await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, camera);
    }
    disposeMask();
    syncTrackState();
  }

  // WebKit needs getDisplayMedia (and getUserMedia on iOS) to start within the
  // tap's transient user activation, so start capture before restoring.
  async function restoreMaskCameraDuring(capture: Promise<MediaStream>) {
    const restoration = restoreMaskCamera().catch((error: unknown) => {
      void capture.then(
        (stream) => stream.getTracks().forEach((track) => track.stop()),
        () => {},
      );
      throw error;
    });
    try {
      const [stream] = await Promise.all([capture, restoration]);
      return stream;
    } catch (error) {
      // A capture failure must not unlock controls while restoration is active.
      await restoration.catch(() => {});
      throw error;
    }
  }

  async function toggleFaceMask() {
    if (
      !faceMaskSupported() ||
      (!mask && !mediaFlowing()) ||
      cameraPending() ||
      screenSharing() ||
      !cameraOn()
    )
      return;
    const room = p2p.room();
    if (!room) return;
    setCameraPending(true);
    setFaceMaskError('');
    try {
      if (mask) {
        await restoreMaskCamera();
        return;
      }
      const camera = localStream()?.getVideoTracks()[0];
      if (!camera) return;
      const session = new AbortController();
      captureAbort = session;
      const cancelCapture = () => session.abort();
      maskAbort.signal.addEventListener('abort', cancelCapture, { once: true });
      setCaptureTrack(remoteCaptureTrack());
      setFaceMaskOutline(false);
      setFaceMaskCaptureStatus('preparing');
      setFaceMaskCapturing(true);
      try {
        while (!session.signal.aborted) {
          const attempt = new AbortController();
          captureAttempt = attempt;
          const cancelAttempt = () => attempt.abort();
          session.signal.addEventListener('abort', cancelAttempt, {
            once: true,
          });
          let candidate: FaceMask | undefined;
          try {
            candidate = await createFaceMask(camera, attempt.signal, {
              onCaptureStatus: setFaceMaskCaptureStatus,
              onCaptureReady: (capture) => setCaptureAction(() => capture),
              captureMode: () => (faceMaskOutline() ? 'outline' : 'detected'),
              captureTrack,
              onError: (error) => {
                setFaceMaskError(error.message);
                session.abort();
                void restoreMaskCamera().catch((restoreError) => {
                  console.error(
                    '[FaceMask] Could not restore camera',
                    restoreError,
                  );
                });
              },
            });
            if (attempt.signal.aborted) continue;
            setFaceMaskPreview(new MediaStream([candidate.track]));
            const apply = await new Promise<boolean>((resolve) => {
              const cancel = () => resolve(false);
              attempt.signal.addEventListener('abort', cancel, { once: true });
              confirmMask = () => {
                attempt.signal.removeEventListener('abort', cancel);
                resolve(true);
              };
            });
            if (apply && !attempt.signal.aborted) {
              mask = candidate;
              candidate = undefined;
              break;
            }
          } catch (error) {
            if (!attempt.signal.aborted) throw error;
          } finally {
            session.signal.removeEventListener('abort', cancelAttempt);
            candidate?.dispose();
            captureAttempt = undefined;
            confirmMask = undefined;
            setFaceMaskPreview(undefined);
            setCaptureAction(undefined);
          }
        }
      } finally {
        maskAbort.signal.removeEventListener('abort', cancelCapture);
      }
      if (!mask) return;
      maskCamera = camera;
      // Retain ownership of the raw camera even while it is outside localStream.
      ownedCameraTracks.add(camera);
      setFaceMaskOn(true);
      await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, mask.track);
      console.info('[FaceMask] Filtered track published');
      syncTrackState();
    } catch (error) {
      if (!maskAbort.signal.aborted && !captureAbort?.signal.aborted) {
        if (error instanceof FaceMaskInitializationError)
          setFaceMaskBroken(true);
        setFaceMaskError(
          error instanceof Error ? error.message : 'Face mask failed',
        );
      }
    } finally {
      setCaptureTrack(undefined);
      setFaceMaskCapturing(false);
      setFaceMaskCaptureStatus('preparing');
      setFaceMaskPreview(undefined);
      confirmMask = undefined;
      setCaptureAction(undefined);
      captureAbort = undefined;
      setCameraPending(false);
    }
  }

  let screenTrack: MediaStreamTrack | undefined;
  let cameraBeforeScreenShare: MediaStreamTrack | null = null;
  let screenStopRequested = false;
  let presenceWriteChain = Promise.resolve();
  // Authoritative local presence. setPresenceData does a full replace and
  // room.memberPresence only reflects the async echo, so merging against it
  // races: back-to-back writes clobber each other (e.g. cameraOn overwriting
  // screenShare on share start). Merge here instead.
  let localPresence: {
    micOn?: boolean;
    cameraOn?: boolean;
    screenShare?: boolean;
    videoPaused?: boolean;
  } = {};
  let presenceSeeded = false;

  function enqueuePresenceUpdate(
    room: NonNullable<ReturnType<SolidP2PRoom['room']>>,
    data: typeof localPresence,
  ) {
    // Seed from the join-time state (published directly via room join, not
    // through here) on the first write, so a single-flag delta doesn't
    // full-replace away the other initial flags.
    if (!presenceSeeded) {
      localPresence = { micOn: micOn(), cameraOn: cameraOn() };
      presenceSeeded = true;
    }
    localPresence = { ...localPresence, ...data };
    const snapshot = localPresence;
    const update = presenceWriteChain.then(() =>
      room.setPresenceData(snapshot),
    );
    presenceWriteChain = update.catch(() => {});
    return update;
  }

  async function refreshCameraSwitchAvailability(log = false) {
    const devices = await navigator.mediaDevices
      ?.enumerateDevices?.()
      .catch(() => []);
    const videoDevices =
      devices?.filter((device) => device.kind === 'videoinput') ?? [];
    const distinctCameras = uniqueCameras(videoDevices).length;
    const available = distinctCameras > 1;
    setCameraSwitchAvailable(available);
    if (log) {
      console.info('[CallMedia] Media devices changed', {
        videoInputs: videoDevices.length,
        distinctCameras,
        cameraSwitchAvailable: available,
      });
    }
  }

  const hasLiveMic = () =>
    !!localStream()
      ?.getAudioTracks()
      .some((track) => track.readyState === 'live');
  // True once the call ended or switched rooms while an async step was pending.
  const isStale = (room: ReturnType<SolidP2PRoom['room']>) =>
    disposed || p2p.room() !== room;

  // iOS ends capture for Control Center, phone calls and backgrounding.
  // Recapture once the app is visible again rather than while hidden.
  function recoverMicrophone() {
    if (disposed || !microphoneEnabled || !p2p.room() || hasLiveMic()) return;
    if (document.visibilityState !== 'visible') return;
    void setMicEnabled(true).catch((error) => {
      console.error('[CallMedia] Failed to recover microphone', error);
    });
  }

  const onDeviceChange = () => {
    void refreshCameraSwitchAvailability(true);
    recoverMicrophone();
  };
  void refreshCameraSwitchAvailability();
  navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
  document.addEventListener('visibilitychange', recoverMicrophone);

  const activeCameraTrack = () =>
    maskCamera ??
    localStream()
      ?.getVideoTracks()
      .find((track) => track.readyState === 'live');

  const syncTrackState = () => {
    const stream = localStream();
    const audioTracks = stream?.getAudioTracks() ?? [];
    const videoTracks = stream?.getVideoTracks() ?? [];
    setMicOn(
      audioTracks.some((track) => track.readyState === 'live' && track.enabled),
    );
    setCameraOn(
      videoTracks.some((track) => track.readyState === 'live' && track.enabled),
    );
    setRearCamera(
      activeCameraTrack()?.getSettings?.().facingMode === 'environment',
    );
  };

  // The system can pause a camera that is still on (a phone call, or audio
  // moving to another device). Peers then get black frames, so tell them why.
  function publishVideoPaused() {
    const room = p2p.room();
    const videoPaused =
      !screenSharing() &&
      !!localStream()
        ?.getVideoTracks()
        .some(
          (track) =>
            track.readyState === 'live' && track.enabled && track.muted,
        );
    if (!room || videoPaused === (localPresence.videoPaused ?? false)) return;
    void enqueuePresenceUpdate(room, { videoPaused }).catch((error) => {
      console.warn('[CallMedia] Failed to publish paused video', error);
    });
  }

  createEffect(() => {
    const stream = localStream();
    syncTrackState();
    if (!stream) return;

    let removeTrackListeners = () => {};
    const observeTracks = () => {
      removeTrackListeners();
      const tracks = stream.getTracks();
      const onEnded = () => {
        syncTrackState();
        recoverMicrophone();
      };
      tracks.forEach((track) => {
        track.addEventListener?.('ended', onEnded);
        track.addEventListener?.('mute', publishVideoPaused);
        track.addEventListener?.('unmute', publishVideoPaused);
      });
      removeTrackListeners = () => {
        tracks.forEach((track) => {
          track.removeEventListener?.('ended', onEnded);
          track.removeEventListener?.('mute', publishVideoPaused);
          track.removeEventListener?.('unmute', publishVideoPaused);
        });
      };
      syncTrackState();
      publishVideoPaused();
    };

    stream.addEventListener?.('addtrack', observeTracks);
    stream.addEventListener?.('removetrack', observeTracks);
    observeTracks();

    onCleanup(() => {
      stream.removeEventListener?.('addtrack', observeTracks);
      stream.removeEventListener?.('removetrack', observeTracks);
      removeTrackListeners();
    });
  });

  onCleanup(() => {
    disposed = true;
    recoveredMicrophone?.stop();
    navigator.mediaDevices?.removeEventListener?.(
      'devicechange',
      onDeviceChange,
    );
    document.removeEventListener('visibilitychange', recoverMicrophone);
    maskAbort.abort();
    disposeMask();
    screenTrack?.stop();
    ownedCameraTracks.forEach((track) => track.stop());
    ownedCameraTracks.clear();
  });

  async function setMicEnabled(enabled: boolean) {
    const room = p2p.room();
    if (!room || disposed)
      throw new Error('Cannot change microphone without an active room');

    microphoneEnabled = enabled;
    if (!enabled) setMicRecoveryPending(false);
    let recoveryError: unknown;
    if (
      enabled &&
      (!hasLiveMic() ||
        microphonePublicationFailed ||
        selectionChanged('audioinput'))
    ) {
      setMicRecoveryPending(true);
      syncTrackState();
      if (activeMicRecovery?.room !== room) {
        const thisAttempt = {
          room,
          promise: replaceMicrophone(room).finally(() => {
            // An older attempt must not clear a newer room's recovery.
            if (activeMicRecovery !== thisAttempt) return;
            activeMicRecovery = undefined;
            setMicRecoveryPending(false);
          }),
        };
        activeMicRecovery = thisAttempt;
      }
      try {
        await activeMicRecovery.promise;
      } catch (error) {
        recoveryError = error;
      }
    }
    // Publish even after a failed or partial recovery so peers never keep
    // showing a mic that is no longer sending audio.
    if (!isStale(room)) {
      const tracks = localStream()?.getAudioTracks() ?? [];
      tracks.forEach((track) => {
        track.enabled = microphoneEnabled;
      });
      syncTrackState();

      await enqueuePresenceUpdate(room, { micOn: micOn() });
    }
    if (recoveryError) throw recoveryError;
  }

  async function replaceMicrophone(
    room: NonNullable<ReturnType<SolidP2PRoom['room']>>,
  ) {
    // Retry a failed peer update with the already committed live track.
    let track =
      microphonePublicationFailed && !selectionChanged('audioinput')
        ? localStream()
            ?.getAudioTracks()
            .find((track) => track.readyState === 'live')
        : undefined;
    const rev = selectionRev.audioinput;
    const device = selectedDevice('audioinput');
    if (!track) {
      const stream = await openPreferredUserMedia(
        { audio: getAudioConstraints() },
        undefined,
        { audioinput: device },
      ).catch((error: unknown) => {
        if (hasLiveMic()) reselectOpenedDevice('audioinput', rev);
        throw error;
      });
      track = stream.getAudioTracks()[0];
      stream
        .getTracks()
        .filter((other) => other !== track)
        .forEach((other) => other.stop());
      if (!track)
        throw new Error('Microphone acquisition returned no audio track');
    }
    if (isStale(room)) {
      track.stop();
      return;
    }
    track.enabled = microphoneEnabled;
    const previousTracks = localStream()?.getAudioTracks() ?? [];
    try {
      microphonePublicationFailed = true;
      await room.setLocalTrack(MICROPHONE_SLOT_ID, track);
      microphonePublicationFailed = false;
    } finally {
      // A replacement can commit locally even if updating a peer fails.
      if (room.localStream?.getTracks().includes(track)) {
        previousTracks
          .filter((previous) => previous !== track)
          .forEach((previous) => previous.stop());
        openedDevices.audioinput = device;
        if (isStale(room)) track.stop();
        else recoveredMicrophone = track;
      } else {
        track.stop();
        if (hasLiveMic()) reselectOpenedDevice('audioinput', rev);
      }
      syncTrackState();
    }
  }

  // Broadcasts our cameraOn flag to other members via the room's member data
  // (@kidlib/p2p "presence" — unrelated to the online/offline presence feature).
  async function publishCameraOn(
    room: NonNullable<ReturnType<SolidP2PRoom['room']>>,
    cameraOn: boolean,
  ) {
    await enqueuePresenceUpdate(room, { cameraOn });
  }

  async function finishCommittedCameraChange(
    room: NonNullable<ReturnType<SolidP2PRoom['room']>>,
    cameraOn: boolean,
    replacementError?: unknown,
  ) {
    try {
      await publishCameraOn(room, cameraOn);
    } catch (publishError) {
      if (replacementError) {
        console.error(
          '[CallMedia] Failed to publish cameraOn after a partial track replacement',
          publishError,
        );
      } else {
        throw publishError;
      }
    }
    if (replacementError) throw replacementError;
  }

  function runCameraOperation(fn: () => Promise<void>): Promise<void> {
    setCameraPending(true);
    const op = fn().finally(() => {
      if (activeCameraOp === op) activeCameraOp = undefined;
      setCameraPending(false);
    });
    activeCameraOp = op;
    return op;
  }

  async function setCameraEnabled(enabled: boolean) {
    if (cameraPending() || screenSharing()) return;
    const room = p2p.room();
    if (!room) throw new Error('Cannot change camera without an active room');

    return runCameraOperation(async () => {
      if (enabled) {
        await restoreMaskCamera();
      } else {
        await restoreMaskCamera().catch((error) => {
          console.error(
            '[CallMedia] Mask restore failed during camera off',
            error,
          );
          disposeMask();
        });
      }
      const currentTracks = localStream()?.getVideoTracks() ?? [];

      if (!enabled) {
        try {
          let replacementError: unknown;
          try {
            await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, null);
          } catch (error) {
            replacementError = error;
          }
          // currentTracks are stopped unconditionally in finally, so the
          // camera is off locally regardless of replacement outcome —
          // the published cameraOn flag must always reflect that.
          await finishCommittedCameraChange(room, false, replacementError);
        } finally {
          // Null is the room's desired state even after a partial pair failure.
          currentTracks.forEach((track) => {
            track.stop();
            ownedCameraTracks.delete(track);
          });
          syncTrackState();
        }
        return;
      }

      const liveTrack = currentTracks.find(
        (track) => track.readyState === 'live',
      );
      if (liveTrack) {
        liveTrack.enabled = true;
        syncTrackState();
        await publishCameraOn(room, true);
        return;
      }

      const device = selectedDevice('videoinput');
      const cameraStream = await openPreferredUserMedia(
        { video: getVideoConstraints() },
        undefined,
        { videoinput: device },
      );
      const cameraTrack = cameraStream.getVideoTracks()[0];
      if (!cameraTrack) {
        cameraStream.getTracks().forEach((track) => track.stop());
        throw new Error('Camera acquisition returned no video track');
      }

      cameraStream
        .getTracks()
        .filter((track) => track !== cameraTrack)
        .forEach((track) => track.stop());

      void refreshCameraSwitchAvailability();

      let replacementError: unknown;
      try {
        await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, cameraTrack);
      } catch (error) {
        replacementError = error;
      }
      try {
        if (room.localStream?.getTracks().includes(cameraTrack)) {
          ownedCameraTracks.add(cameraTrack);
          openedDevices.videoinput = device;
          await finishCommittedCameraChange(room, true, replacementError);
        } else {
          cameraTrack.stop();
          if (replacementError) throw replacementError;
        }
      } catch (error) {
        if (!room.localStream?.getTracks().includes(cameraTrack)) {
          cameraTrack.stop();
        }
        throw error;
      } finally {
        syncTrackState();
      }
    });
  }

  async function switchCamera() {
    if (cameraPending() || screenSharing()) return;
    const room = p2p.room();
    if (!room) throw new Error('Cannot switch camera without an active room');

    const currentTrack = activeCameraTrack();
    if (!currentTrack) throw new Error('Cannot switch an inactive camera');
    const revBefore = selectionRev.videoinput;

    return runCameraOperation(async () => {
      const settings = currentTrack.getSettings();
      const openCamera = (cameraConstraint: MediaTrackConstraints) =>
        navigator.mediaDevices.getUserMedia({
          video: { ...getVideoConstraints(), ...cameraConstraint },
        });
      const openNextDevice = async () => {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cameras = uniqueCameras(devices);
        const currentDevice = devices.find(
          (device) => device.deviceId === settings.deviceId,
        );
        const currentCameraKey = currentDevice && cameraKey(currentDevice);
        const currentIndex = cameras.findIndex(
          (camera) => cameraKey(camera) === currentCameraKey,
        );
        const nextCamera = cameras[(currentIndex + 1) % cameras.length];
        if (
          !nextCamera ||
          (currentCameraKey && cameraKey(nextCamera) === currentCameraKey)
        ) {
          throw new Error('No alternate camera is available');
        }
        return openCamera({ deviceId: { exact: nextCamera.deviceId } });
      };

      const oppositeFacingMode =
        settings.facingMode === 'user'
          ? 'environment'
          : settings.facingMode === 'environment'
            ? 'user'
            : undefined;
      // An exact facing mode rejects when no camera reports the opposite
      // direction (e.g. two front-facing lenses), so cycle by device instead.
      // Cycling by device enumerates first; iOS cameras report facingMode.
      const stream = await restoreMaskCameraDuring(
        oppositeFacingMode
          ? openCamera({
              facingMode: { exact: oppositeFacingMode },
            }).catch((error: unknown) => {
              if (
                (error as { name?: string } | null)?.name !==
                'OverconstrainedError'
              ) {
                throw error;
              }
              return openNextDevice();
            })
          : openNextDevice(),
      );
      const nextTrack = stream.getVideoTracks()[0];
      const deviceId = nextTrack?.getSettings().deviceId;
      const device = deviceId
        ? { deviceId, label: nextTrack!.label }
        : openedDevices.videoinput;
      try {
        await replaceCamera(room, currentTrack, stream, device);
      } finally {
        // Select the flipped camera so it survives turning video off and on,
        // unless another one was chosen in Settings meanwhile.
        if (
          openedDevices.videoinput === device &&
          selectionRev.videoinput === revBefore
        )
          setSelectedDevice('videoinput', device);
      }
    });
  }

  async function replaceCamera(
    room: NonNullable<ReturnType<SolidP2PRoom['room']>>,
    currentTrack: MediaStreamTrack,
    stream: MediaStream,
    device: PreferredDevice | null,
  ) {
    const nextTrack = stream.getVideoTracks()[0];
    if (!nextTrack) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Camera switch returned no video track');
    }
    stream
      .getTracks()
      .filter((track) => track !== nextTrack)
      .forEach((track) => track.stop());
    if (isStale(room)) {
      nextTrack.stop();
      return;
    }
    nextTrack.enabled = currentTrack.enabled;

    const commit = () => {
      openedDevices.videoinput = device;
      ownedCameraTracks.add(nextTrack);
      currentTrack.stop();
      ownedCameraTracks.delete(currentTrack);
      syncTrackState();
    };
    try {
      await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, nextTrack);
    } catch (error) {
      if (room.localStream?.getTracks().includes(nextTrack)) commit();
      else nextTrack.stop();
      throw error;
    }
    commit();
  }

  /**
   * Chooses a device for this call only. A microphone or camera that is off, or
   * a camera replaced by a screen share or face mask, uses it the next time it
   * is turned on. If a live switch fails, the selection returns to the device
   * still in use.
   */
  function selectDevice(
    kind: PreferredDeviceKind,
    device: PreferredDevice | null,
  ) {
    const rev = ++selectionRev[kind];
    setSelectedDevice(kind, device);
    setDevicePendingCounts((counts) => ({
      ...counts,
      [kind]: counts[kind] + 1,
    }));
    const change = deviceSwitch
      .then(() => {
        if (rev !== selectionRev[kind]) return;
        return kind === 'audioinput'
          ? applySelectedMicrophone(rev)
          : applySelectedCamera(rev);
      })
      .finally(() => {
        setDevicePendingCounts((counts) => ({
          ...counts,
          [kind]: counts[kind] - 1,
        }));
      });
    deviceSwitch = change.catch(() => {});
    return change;
  }

  /**
   * Shows the device still in use after attempt `rev` could not replace it.
   * Leaves any newer choice alone.
   */
  function reselectOpenedDevice(kind: PreferredDeviceKind, rev: number) {
    if (selectionRev[kind] === rev)
      setSelectedDevice(kind, openedDevices[kind]);
  }

  async function applySelectedMicrophone(rev: number) {
    // A recovery already in progress may have opened the previous choice.
    await activeMicRecovery?.promise.catch(() => {});
    if (rev !== selectionRev.audioinput) return;
    if (!p2p.room() || !microphoneEnabled) return;
    await setMicEnabled(true);
  }

  async function applySelectedCamera(rev: number) {
    while (activeCameraOp) {
      await activeCameraOp.catch(() => {});
      if (rev !== selectionRev.videoinput) return;
    }
    const room = p2p.room();
    const currentTrack = activeCameraTrack();
    if (
      !room ||
      !currentTrack ||
      cameraPending() ||
      screenSharing() ||
      mask ||
      !selectionChanged('videoinput')
    )
      return;
    const device = selectedDevice('videoinput');
    setCameraPending(true);
    try {
      const stream = await openPreferredUserMedia(
        { video: getVideoConstraints() },
        undefined,
        { videoinput: device },
      );
      await replaceCamera(room, currentTrack, stream, device);
    } catch (error) {
      if (activeCameraTrack() === currentTrack)
        reselectOpenedDevice('videoinput', rev);
      throw error;
    } finally {
      setCameraPending(false);
    }
  }

  async function stopScreenShare() {
    if (!screenSharing()) return;
    if (cameraPending()) {
      screenStopRequested = true;
      return;
    }
    const room = p2p.room();
    if (!room) {
      screenTrack?.stop();
      screenTrack = undefined;
      cameraBeforeScreenShare = null;
      setScreenSharing(false);
      syncTrackState();
      return;
    }

    setCameraPending(true);
    const displayTrack = screenTrack;
    const restoreTrack =
      cameraBeforeScreenShare?.readyState === 'live'
        ? cameraBeforeScreenShare
        : null;
    try {
      let replacementError: unknown;
      try {
        await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, restoreTrack);
      } catch (error) {
        replacementError = error;
      }
      await finishCommittedCameraChange(
        room,
        restoreTrack !== null,
        replacementError,
      );

      screenTrack = undefined;
      cameraBeforeScreenShare = null;
      setScreenSharing(false);
      void enqueuePresenceUpdate(room, { screenShare: false }).catch(() => {});
      displayTrack?.stop();
    } finally {
      syncTrackState();
      setCameraPending(false);
      if (screenStopRequested) {
        screenStopRequested = false;
        void stopScreenShare().catch((error) => {
          console.error('[CallMedia] Failed to stop screen sharing', error);
        });
      }
    }
  }

  async function toggleScreenShare() {
    if (screenSharing()) {
      await stopScreenShare();
      return;
    }
    if (cameraPending()) return;
    const room = p2p.room();
    if (!room) throw new Error('Cannot share screen without an active room');

    setCameraPending(true);
    try {
      const stream = await restoreMaskCameraDuring(
        navigator.mediaDevices.getDisplayMedia({ video: true }),
      );
      cameraBeforeScreenShare = localStream()?.getVideoTracks()[0] ?? null;
      const displayTrack = stream.getVideoTracks()[0];
      if (!displayTrack) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error('Screen capture returned no video track');
      }
      displayTrack.addEventListener(
        'ended',
        () => {
          if (cameraPending()) {
            screenStopRequested = true;
            return;
          }
          void stopScreenShare().catch((error) => {
            console.error('[CallMedia] Failed to stop screen sharing', error);
          });
        },
        { once: true },
      );
      stream
        .getTracks()
        .filter((track) => track !== displayTrack)
        .forEach((track) => track.stop());

      let replacementError: unknown;
      try {
        await room.setLocalTrack(PRIMARY_VIDEO_SLOT_ID, displayTrack);
      } catch (error) {
        replacementError = error;
      }
      if (!room.localStream?.getTracks().includes(displayTrack)) {
        displayTrack.stop();
        if (replacementError) throw replacementError;
        throw new Error('Screen-share track was not published');
      }

      screenTrack = displayTrack;
      setScreenSharing(true);
      void enqueuePresenceUpdate(room, { screenShare: true }).catch(() => {});
      await finishCommittedCameraChange(room, true, replacementError);
      syncTrackState();
    } catch (error) {
      if (!room.localStream?.getTracks().includes(screenTrack!)) {
        screenTrack?.stop();
        screenTrack = undefined;
        cameraBeforeScreenShare = null;
      }
      throw error;
    } finally {
      setCameraPending(false);
      if (screenStopRequested) {
        screenStopRequested = false;
        void stopScreenShare().catch((error) => {
          console.error('[CallMedia] Failed to stop screen sharing', error);
        });
      }
    }
  }

  return {
    faceMaskSupported,
    mediaFlowing,
    faceMaskOn,
    faceMaskError,
    toggleFaceMask,
    faceMaskCapturing,
    faceMaskCaptureStatus,
    faceMaskOutline,
    faceMaskPreview,
    applyFaceMask: () => confirmMask?.(),
    retakeFaceMask: restartFaceMaskCapture,
    dismissFaceMaskError: () => setFaceMaskError(''),
    toggleFaceMaskOutline: () => {
      if (!faceMaskCapturing()) return;
      setFaceMaskOutline((outline) => !outline);
      restartFaceMaskCapture();
    },
    faceMaskCaptureTrack: captureTrack,
    remoteCaptureAvailable: () => !!remoteCaptureTrack(),
    setFaceMaskSource: (remote) => {
      if (!faceMaskCapturing()) return;
      const track = remote ? remoteCaptureTrack() : undefined;
      if ((remote && !track) || track === captureTrack()) return;
      setCaptureTrack(track);
      restartFaceMaskCapture();
    },
    faceMaskCaptureReady: () => !!captureAction(),
    captureFaceMask: () => captureAction()?.(),
    cancelFaceMaskCapture: () => captureAbort?.abort(),
    micOn,
    micRecoveryPending,
    cameraOn,
    cameraPending,
    cameraSwitchAvailable,
    rearCamera,
    screenShareAvailable,
    screenSharing,
    setMicEnabled,
    setCameraEnabled,
    switchCamera,
    selectedDevice,
    devicePending,
    selectDevice,
    toggleScreenShare,
  };
}
