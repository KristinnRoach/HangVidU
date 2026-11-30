import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ p2p: undefined }));

vi.mock('@shared/p2p-context.js', () => ({
  useP2PContext: () => mocks.p2p,
}));

const { MemberStreams } = await import('./MemberStreams');

// Minimal CallMedia stand-in: only the accessors MemberStreams reads.
const fakeMedia = {
  cameraOn: () => true,
  screenSharing: () => false,
};

class FakeTrack extends EventTarget {
  constructor(kind) {
    super();
    this.kind = kind;
    this.enabled = true;
    this.muted = false;
    this.readyState = 'live';
  }
}

class FakeStream extends EventTarget {
  constructor(tracks) {
    super();
    this.tracks = tracks;
  }

  getTracks() {
    return this.tracks;
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio');
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === 'video');
  }
}

// ParticipantMedia constructs an audio-only MediaStream in the audio state;
// node env has no MediaStream, FakeStream shares the constructor shape.
globalThis.MediaStream ??= FakeStream;

describe('MemberStreams', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('reveals the self preview when the same local stream gains video', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const stream = new FakeStream([new FakeTrack('audio')]);
    const [localStream, setLocalStream] = createSignal(stream, {
      equals: false,
    });
    mocks.p2p = {
      room: () => ({ peerId: 'self' }),
      localStream,
      members: () => ['self'],
      memberCount: () => 2,
      memberPresence: () => [],
      remoteMemberStreams: () => [],
    };
    const { container } = render(() => (
      <MemberStreams media={fakeMedia} remoteAudioMuted={false} />
    ));

    stream.tracks.push(new FakeTrack('video'));
    setLocalStream(stream);

    // No remote streams in this room, so the only video is the self preview.
    await waitFor(() => {
      expect(container.querySelector('video').hidden).toBe(false);
    });
  });

  it('keeps the toolbar in place through source changes and preview', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const local = new FakeStream([new FakeTrack('video')]);
    const remote = new FakeStream([new FakeTrack('video')]);
    const [source, setSource] = createSignal();
    const [preview, setPreview] = createSignal();
    const [outline, setOutline] = createSignal(false);
    const [ready, setReady] = createSignal(false);
    mocks.p2p = {
      room: () => ({ peerId: 'self' }),
      localStream: () => local,
      members: () => ['self', 'remote'],
      memberCount: () => 2,
      memberPresence: () => [{ memberId: 'remote', data: { cameraOn: true } }],
      remoteMemberStreams: () => [{ memberId: 'remote', stream: remote }],
    };
    const apply = vi.fn();
    const capture = vi.fn();
    const retake = vi.fn(() => setPreview(undefined));
    const { getByRole, container } = render(() => (
      <MemberStreams
        media={{
          ...fakeMedia,
          faceMaskCapturing: () => true,
          faceMaskCaptureTrack: source,
          faceMaskPreview: preview,
          faceMaskOutline: outline,
          faceMaskCaptureReady: ready,
          captureFaceMask: capture,
          retakeFaceMask: retake,
          remoteCaptureAvailable: () => true,
          setFaceMaskSource: (useRemote) =>
            setSource(useRemote ? remote.getVideoTracks()[0] : undefined),
          applyFaceMask: apply,
        }}
        remoteAudioMuted={false}
      />
    ));
    const videos = container.querySelectorAll('video');
    const applyButton = getByRole('button', { name: 'Apply mask' });
    const toolbar = applyButton.parentElement;
    expect(applyButton.disabled).toBe(true);
    const sourceButton = getByRole('button', { name: 'Use other camera' });
    expect(toolbar.parentElement).toBe(videos[0].parentElement);
    fireEvent.click(getByRole('button', { name: 'Use other camera' }));
    expect(getByRole('button', { name: 'Use my camera' })).toBe(sourceButton);
    expect(sourceButton.parentElement).toBe(toolbar);
    const captureButton = getByRole('button', { name: 'Capture face' });
    expect(captureButton.disabled).toBe(true);
    setOutline(true);
    expect(captureButton.disabled).toBe(true);
    setReady(true);
    expect(captureButton.disabled).toBe(false);
    expect(applyButton.disabled).toBe(true);
    fireEvent.click(captureButton);
    expect(capture).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    setPreview(new FakeStream([new FakeTrack('video')]));
    expect(getByRole('button', { name: 'Retake' }).disabled).toBe(false);
    expect(getByRole('button', { name: 'Manual alignment' })).toBeDefined();
    expect(getByRole('button', { name: 'Use my camera' })).toBeDefined();
    expect(getByRole('button', { name: 'Apply mask' })).toBe(applyButton);
    expect(applyButton.disabled).toBe(false);
    expect(applyButton.parentElement).toBe(toolbar);
    expect(getByRole('button', { name: 'Retake' })).toBe(captureButton);
    fireEvent.click(applyButton);
    expect(apply).toHaveBeenCalledOnce();
    fireEvent.click(captureButton);
    expect(retake).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledOnce();
    expect(applyButton.disabled).toBe(true);
    expect(getByRole('button', { name: 'Capture face' })).toBe(captureButton);
  });

  it('shows local countdown and flash, with no flash for remote capture', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const local = new FakeStream([new FakeTrack('video')]);
    const remote = new FakeStream([new FakeTrack('video')]);
    const [source, setSource] = createSignal(remote.getVideoTracks()[0]);
    const [status, setStatus] = createSignal('preparing');
    const [preview, setPreview] = createSignal();
    mocks.p2p = {
      room: () => ({ peerId: 'self' }),
      localStream: () => local,
      members: () => ['self', 'remote'],
      memberCount: () => 2,
      memberPresence: () => [{ memberId: 'remote', data: { cameraOn: true } }],
      remoteMemberStreams: () => [{ memberId: 'remote', stream: remote }],
    };
    const { container, getByText, getByRole, queryByRole } = render(() => (
      <MemberStreams
        media={{
          ...fakeMedia,
          faceMaskCapturing: () => true,
          faceMaskCaptureTrack: source,
          faceMaskCaptureStatus: status,
          faceMaskPreview: preview,
          faceMaskOutline: () => false,
          faceMaskCaptureReady: () => false,
          remoteCaptureAvailable: () => true,
        }}
        remoteAudioMuted={false}
      />
    ));
    const videos = container.querySelectorAll('video');
    expect(getByText('Preparing…').parentElement.parentElement).toBe(
      videos[0].parentElement,
    );
    setStatus('loading');
    expect(getByRole('status').textContent).toBe('Loading mask assets…');
    expect(getByRole('button', { name: 'Cancel mask' }).disabled).toBe(false);
    setStatus('searching');
    expect(getByText('Detecting face', { selector: 'span' })).toBeDefined();
    setStatus('captured');
    expect(container.querySelector('div[aria-hidden="true"]')).toBeNull();
    setSource(undefined);
    setStatus(3);
    expect(getByText('About to capture…')).toBeDefined();
    expect(getByRole('status', { name: 'Capture in 3' }).parentElement).toBe(
      videos[0].parentElement,
    );
    setStatus('captured');
    expect(queryByRole('status', { name: 'Capture in 3' })).toBeNull();
    const flash = videos[0].parentElement.querySelector(
      'div[aria-hidden="true"]',
    );
    expect(flash).not.toBeNull();
    expect(
      videos[1].parentElement.querySelector('div[aria-hidden="true"]'),
    ).toBeNull();
    setPreview(new FakeStream([new FakeTrack('video')]));
    expect(queryByRole('status')).toBeNull();
    expect(
      videos[0].parentElement.querySelector('div[aria-hidden="true"]'),
    ).toBe(flash);
    expect(getByRole('button', { name: 'Apply mask' }).disabled).toBe(false);
  });

  it('mutes remote participant playback when room audio is muted', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const remoteStream = new FakeStream([new FakeTrack('audio')]);
    mocks.p2p = {
      room: () => ({ peerId: 'self' }),
      localStream: () => undefined,
      members: () => ['self', 'remote-member'],
      memberCount: () => 2,
      memberPresence: () => [],
      remoteMemberStreams: () => [
        { memberId: 'remote-member', stream: remoteStream },
      ],
    };

    const { container } = render(() => (
      <MemberStreams media={fakeMedia} remoteAudioMuted={true} />
    ));

    expect(container.querySelector('video').muted).toBe(true);
  });

  it('renders tiles for all remote members in p2p.members() with per-tile status even without a stream', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const local = new FakeStream([new FakeTrack('video')]);
    const peerBStream = new FakeStream([new FakeTrack('video')]);
    const [streams, setStreams] = createSignal([
      { memberId: 'b:1', stream: peerBStream },
    ]);
    const [statuses, setStatuses] = createSignal(
      new Map([
        ['b:1', 'connected'],
        ['c:1', 'connecting'],
      ]),
    );
    mocks.p2p = {
      room: () => ({ peerId: 'me:1' }),
      localStream: () => local,
      members: () => ['me:1', 'b:1', 'c:1'],
      memberCount: () => 3,
      memberPresence: () => [
        { memberId: 'b:1', data: { cameraOn: true, micOn: true } },
        { memberId: 'c:1', data: { cameraOn: true, micOn: true } },
      ],
      remoteMemberStreams: streams,
    };
    const onReconnectMember = vi.fn();

    const { container, getByRole } = render(() => (
      <MemberStreams
        media={fakeMedia}
        remoteAudioMuted={false}
        memberConnectionStatuses={statuses()}
        onReconnectMember={onReconnectMember}
      />
    ));

    // Self-preview + peer B (live video) + peer C (connecting, no stream yet).
    const videos = container.querySelectorAll('video');
    expect(videos).toHaveLength(3);
    expect(videos[1].hidden).toBe(false);
    expect(videos[2].hidden).toBe(true);
    expect(getByRole('status').textContent).toBe('Connecting…');

    // Peer C transitions to reconnecting, then failed.
    setStatuses(
      new Map([
        ['b:1', 'connected'],
        ['c:1', 'reconnecting'],
      ]),
    );
    expect(getByRole('status').textContent).toBe('Reconnecting…');
    expect(videos[1].hidden).toBe(false);

    setStatuses(
      new Map([
        ['b:1', 'connected'],
        ['c:1', 'failed'],
      ]),
    );
    expect(getByRole('status').textContent).toBe('Connection lost');
    fireEvent.click(getByRole('button', { name: 'Reconnect' }));
    expect(onReconnectMember).toHaveBeenCalledExactlyOnceWith('c:1');

    // Even if peer B's stream drops while B stays in members(), its tile stays rendered.
    setStreams([]);
    setStatuses(
      new Map([
        ['b:1', 'reconnecting'],
        ['c:1', 'failed'],
      ]),
    );
    expect(container.querySelectorAll('video')).toHaveLength(3);
  });
});
