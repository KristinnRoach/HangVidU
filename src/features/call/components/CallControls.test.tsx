import { cleanup, fireEvent, render } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CallMedia } from '../call-media';
import { setLocale, t } from '@shared/i18n';
import { ActiveCallControls, StartCallButton } from './CallControls';

const mocks = vi.hoisted(() => ({
  hangUp: vi.fn(),
  showToast: vi.fn(),
  startCall: vi.fn(),
  media: {
    faceMaskSupported: () => false,
    mediaFlowing: () => false,
    faceMaskOn: () => false,
    faceMaskError: () => '',
    toggleFaceMask: vi.fn<CallMedia['toggleFaceMask']>(async () => {}),
    faceMaskCapturing: () => false,
    faceMaskCaptureStatus: () => 'preparing',
    faceMaskOutline: () => false,
    toggleFaceMaskOutline: vi.fn(),
    faceMaskPreview: () => undefined,
    applyFaceMask: vi.fn(),
    retakeFaceMask: vi.fn(),
    dismissFaceMaskError: vi.fn(),
    faceMaskCaptureTrack: () => undefined,
    remoteCaptureAvailable: () => false,
    setFaceMaskSource: vi.fn(),
    faceMaskCaptureReady: () => false,
    captureFaceMask: vi.fn(),
    cancelFaceMaskCapture: vi.fn(),
    micOn: () => true,
    micRecoveryPending: () => false,
    cameraOn: () => true,
    cameraPending: () => false,
    cameraSwitchAvailable: () => false,
    rearCamera: () => false,
    screenShareAvailable: () => false,
    screenSharing: () => false,
    setMicEnabled: vi.fn<CallMedia['setMicEnabled']>(async () => {}),
    setCameraEnabled: vi.fn<CallMedia['setCameraEnabled']>(async () => {}),
    switchCamera: vi.fn<CallMedia['switchCamera']>(async () => {}),
    selectedDevice: () => null,
    devicePending: () => false,
    selectDevice: vi.fn(async () => {}),
    toggleScreenShare: vi.fn<CallMedia['toggleScreenShare']>(async () => {}),
  } satisfies CallMedia,
}));

vi.mock('../call-handshake', () => ({
  useCallHandshake: () => ({
    hangUp: mocks.hangUp,
    startCall: mocks.startCall,
    isCallDisabled: (uid: string) => uid === 'in-call',
  }),
}));
vi.mock('@shared/createAutoHide', () => ({
  createAutoHide: () => ({ visible: () => true }),
}));
vi.mock('@components/toast', () => ({
  showToast: mocks.showToast,
}));

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

afterEach(() => {
  cleanup();
  setLocale('en');
  vi.clearAllMocks();
});

describe('StartCallButton', () => {
  it('uses the latest reactive call target when clicked', () => {
    const [calleeId, setCalleeId] = createSignal('contact-1');
    const [calleeName, setCalleeName] = createSignal('Alice');
    const { getByRole } = render(() => (
      <StartCallButton calleeId={calleeId()} calleeName={calleeName()} />
    ));

    setCalleeId('contact-2');
    setCalleeName('Bob');
    fireEvent.click(getByRole('button', { name: 'Call Bob' }));

    expect(mocks.startCall).toHaveBeenCalledWith({
      calleeId: 'contact-2',
      calleeName: 'Bob',
      audioOnly: false,
    });
  });

  it('disables calling a contact the call cannot add', () => {
    const { getByRole } = render(() => (
      <StartCallButton calleeId='in-call' calleeName='Alice' />
    ));
    expect(getByRole('button', { name: 'Call Alice' })).toHaveProperty(
      'disabled',
      true,
    );
  });
});

describe('ActiveCallControls', () => {
  it('updates tooltips and accessible names when the locale changes', () => {
    const { getByRole } = render(() => (
      <ActiveCallControls
        media={mocks.media}
        remoteAudioMuted={false}
        onRemoteAudioMutedChange={() => {}}
      />
    ));
    const camera = getByRole('button', { name: 'Turn camera off' });

    setLocale('is');

    expect(getByRole('button', { name: 'Slökkva á myndavél' })).toBe(camera);
    expect(camera.title).toBe('Slökkva á myndavél');
    expect(getByRole('button', { name: 'Ljúka símtali' })).toBeTruthy();
  });

  it('keeps the face mask disabled until the call is ready', () => {
    const toggleFaceMask = vi.fn<CallMedia['toggleFaceMask']>(async () => {});
    const [ready, setReady] = createSignal(false);
    const [maskOn, setMaskOn] = createSignal(false);
    const { getByRole } = render(() => (
      <ActiveCallControls
        media={{
          ...mocks.media,
          faceMaskSupported: () => true,
          mediaFlowing: ready,
          faceMaskOn: maskOn,
          toggleFaceMask,
        }}
        remoteAudioMuted={false}
        onRemoteAudioMutedChange={() => {}}
      />
    ));
    const button = getByRole<HTMLButtonElement>('button', {
      name: 'Face mask',
    });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(toggleFaceMask).not.toHaveBeenCalled();

    setReady(true);
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(toggleFaceMask).toHaveBeenCalledOnce();

    setMaskOn(true);
    setReady(false);
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(toggleFaceMask).toHaveBeenCalledTimes(2);

    setMaskOn(false);
    expect(button.disabled).toBe(true);
  });

  it('lets the user cancel pending microphone recovery from the existing button', () => {
    const [pending, setPending] = createSignal(false);
    const setMicEnabled = vi.fn<CallMedia['setMicEnabled']>(async (enabled) => {
      if (!enabled) setPending(false);
    });
    const { getByRole, queryByRole } = render(() => (
      <ActiveCallControls
        media={{
          ...mocks.media,
          micOn: () => false,
          micRecoveryPending: pending,
          setMicEnabled,
        }}
        remoteAudioMuted={false}
        onRemoteAudioMutedChange={() => {}}
      />
    ));
    expect(setMicEnabled).not.toHaveBeenCalled();
    setPending(true);
    expect(getByRole('status', { name: 'Recovering microphone' })).toBeTruthy();
    fireEvent.click(
      getByRole('button', { name: 'Cancel microphone recovery' }),
    );
    expect(setMicEnabled).toHaveBeenCalledWith(false);
    expect(queryByRole('status', { name: 'Recovering microphone' })).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Unmute mic' }));
    expect(setMicEnabled).toHaveBeenLastCalledWith(true);
  });

  it('lets the user mute remote audio locally', () => {
    const onRemoteAudioMutedChange = vi.fn();
    const { getByRole } = render(() => (
      <ActiveCallControls
        media={mocks.media}
        remoteAudioMuted={false}
        onRemoteAudioMutedChange={onRemoteAudioMutedChange}
      />
    ));

    fireEvent.click(getByRole('button', { name: 'Mute remote audio' }));

    expect(onRemoteAudioMutedChange).toHaveBeenCalledWith(true);
  });

  it.each([
    ['microphone', 'Unmute mic', 'setMicEnabled', 'NotAllowedError', 'blocked'],
    ['microphone', 'Unmute mic', 'setMicEnabled', 'NotFoundError', 'not_found'],
    ['microphone', 'Unmute mic', 'setMicEnabled', 'NotReadableError', 'in_use'],
    ['microphone', 'Unmute mic', 'setMicEnabled', 'UnknownError', 'generic'],
    [
      'camera',
      'Turn camera on',
      'setCameraEnabled',
      'NotAllowedError',
      'blocked',
    ],
    [
      'camera',
      'Turn camera on',
      'setCameraEnabled',
      'NotFoundError',
      'not_found',
    ],
    [
      'camera',
      'Turn camera on',
      'setCameraEnabled',
      'NotReadableError',
      'in_use',
    ],
    ['camera', 'Turn camera on', 'setCameraEnabled', 'UnknownError', 'generic'],
    ['camera', 'Switch camera', 'switchCamera', 'NotReadableError', 'in_use'],
  ] as const)(
    'reports %s %s failure (%s: %s)',
    async (device, button, method, errorName, reason) => {
      mocks.media[method].mockRejectedValueOnce(
        new DOMException('Capture failed', errorName),
      );
      const { getByRole } = render(() => (
        <ActiveCallControls
          media={{
            ...mocks.media,
            micOn: () => false,
            cameraOn: () => method === 'switchCamera',
            cameraSwitchAvailable: () => true,
          }}
          remoteAudioMuted={false}
          onRemoteAudioMutedChange={() => {}}
        />
      ));

      fireEvent.click(getByRole('button', { name: button }));

      await vi.waitFor(() =>
        expect(mocks.showToast).toHaveBeenCalledExactlyOnceWith(
          t(`call.media_error.${device}.${reason}`),
          { tone: 'error' },
        ),
      );
      if (method !== 'switchCamera')
        expect(mocks.media[method]).toHaveBeenCalledWith(true);
    },
  );
});
