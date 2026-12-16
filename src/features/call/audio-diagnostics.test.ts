import { beforeEach, expect, it, vi } from 'vite-plus/test';
import type { P2PRoom } from '@kidlib/p2p';
import { logger } from '@sentry/browser';
import { checkCallAudio, observeRemotePlayback } from './audio-diagnostics';

vi.mock('@sentry/browser', () => ({ logger: { warn: vi.fn() } }));
beforeEach(() => vi.clearAllMocks());

function call() {
  const pc = { connectionState: 'connected' } as RTCPeerConnection;
  const mic = { enabled: true, muted: false, readyState: 'live' };
  const remote = {
    getAudioTracks: () => [{ ...mic, muted: false }],
  } as unknown as MediaStream;
  const presence = { micOn: true };
  const room = {
    localStream: { getAudioTracks: () => [mic] },
    remoteStreams: new Map([['peer', remote]]),
    memberPresence: [{ memberId: 'peer', data: presence }],
  } as unknown as P2PRoom;
  const outbound = { kind: 'audio', type: 'outbound-rtp', packetsSent: 5 };
  const inbound = { kind: 'audio', type: 'inbound-rtp', packetsReceived: 4 };
  const reports: Parameters<typeof checkCallAudio>[3] = [outbound, inbound];
  const sample = () => {
    outbound.packetsSent++;
    checkCallAudio(room, 'peer', pc, reports);
  };
  return { sample, mic, remote, presence, reports, inbound };
}

it('ignores missing energy, transient startup gaps and intentional mutes', () => {
  const { sample, mic, remote, presence, inbound } = call();
  inbound.packetsReceived = 0;
  sample();
  inbound.packetsReceived = 4;
  sample();
  inbound.packetsReceived++;
  sample();
  mic.enabled = false;
  mic.muted = true;
  presence.micOn = false;
  inbound.packetsReceived = 0;
  sample();
  sample();
  presence.micOn = true;
  observeRemotePlayback(remote, () => ({
    muted: true,
    intentionallyMuted: true,
    paused: true,
    attached: true,
  }));
  sample();
  sample();
  expect(logger.warn).not.toHaveBeenCalled();
});

it('reports a silent microphone once even while packets flow', () => {
  const { sample, reports, inbound } = call();
  reports.push({ type: 'media-source', kind: 'audio', totalAudioEnergy: 0 });
  sample();
  expect(logger.warn).not.toHaveBeenCalled();
  inbound.packetsReceived += 6;
  sample();
  sample();
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    '[call] possible silent audio',
    expect.objectContaining({
      sendProblem: true,
      receiveProblem: false,
      sourceEnergy: 0,
      receivedDelta: 6,
    }),
  );
});

it('reports missing inbound RTP even when no receiver stats exist', () => {
  const { sample, reports } = call();
  reports.pop();
  sample();
  sample();
  expect(logger.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ sendProblem: false, receiveProblem: true }),
  );
});

it('requires two stalled packet intervals after audio has flowed', () => {
  const { sample } = call();
  sample();
  sample();
  expect(logger.warn).not.toHaveBeenCalled();
  sample();
  expect(logger.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ sentDelta: 1, receivedDelta: 0 }),
  );
});

it('distinguishes a blocked player from missing packets', () => {
  const { sample, remote, inbound } = call();
  const player = {
    paused: true,
    attached: true,
    muted: false,
    intentionallyMuted: false,
    error: 'NotAllowedError',
  };
  const cleanup = observeRemotePlayback(remote, () => player);
  sample();
  cleanup();
  inbound.packetsReceived++;
  sample();
  expect(logger.warn).not.toHaveBeenCalled();
  observeRemotePlayback(remote, () => player);
  sample();
  inbound.packetsReceived += 10;
  sample();
  expect(logger.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      paused: true,
      playError: player.error,
      receivedDelta: 10,
    }),
  );
});
