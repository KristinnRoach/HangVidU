// Default camera and microphone for calls, saved on this device. A call in
// progress owns its own selection (see call-media.ts).

export type PreferredDeviceKind = 'audioinput' | 'videoinput';
/** The label lets Settings name a device that isn't connected right now. */
export type PreferredDevice = { deviceId: string; label: string };

const storageKey = (kind: PreferredDeviceKind) =>
  `hangvidu:preferred-device:${kind}`;

export function getPreferredDevice(
  kind: PreferredDeviceKind,
): PreferredDevice | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(kind)) ?? 'null');
    return saved?.deviceId ? saved : null;
  } catch {
    return null;
  }
}

/** Pass null to go back to the system default. Returns false if storage fails. */
export function setPreferredDevice(
  kind: PreferredDeviceKind,
  device: PreferredDevice | null,
): boolean {
  try {
    if (device) localStorage.setItem(storageKey(kind), JSON.stringify(device));
    else localStorage.removeItem(storageKey(kind));
    return true;
  } catch (error) {
    console.warn('[PreferredDevices] Failed to save device:', error);
    return false;
  }
}

type CaptureConstraints = {
  audio?: MediaTrackConstraints | false;
  video?: MediaTrackConstraints | false;
};

/**
 * getUserMedia using the given devices (the saved ones where omitted), falling
 * back to whatever is available when one is disconnected. Calls getUserMedia
 * synchronously so iOS keeps it within the tap's user activation.
 */
export function openPreferredUserMedia(
  constraints: CaptureConstraints,
  signal?: AbortSignal,
  devices: Partial<Record<PreferredDeviceKind, PreferredDevice | null>> = {},
): Promise<MediaStream> {
  // Null means the system default, so only undefined falls back to the saved one.
  const deviceIdFor = (kind: PreferredDeviceKind) => {
    const device = devices[kind];
    return (device === undefined ? getPreferredDevice(kind) : device)?.deviceId;
  };
  const audioId = constraints.audio && deviceIdFor('audioinput');
  const videoId = constraints.video && deviceIdFor('videoinput');
  if (!audioId && !videoId) {
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  const withDevices = (match: 'exact' | 'ideal'): CaptureConstraints => ({
    ...constraints,
    ...(audioId && {
      audio: { ...constraints.audio, deviceId: { [match]: audioId } },
    }),
    ...(videoId && {
      video: { ...constraints.video, deviceId: { [match]: videoId } },
    }),
  });

  // Exact first: Chrome can let its own remembered device override an ideal
  // one. Ideal on retry keeps the other device if only one is disconnected.
  return navigator.mediaDevices
    .getUserMedia(withDevices('exact'))
    .catch((error: unknown) => {
      if (
        signal?.aborted ||
        (error as { name?: string } | null)?.name !== 'OverconstrainedError'
      ) {
        throw error;
      }
      return navigator.mediaDevices.getUserMedia(withDevices('ideal'));
    });
}
