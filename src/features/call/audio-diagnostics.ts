import type { P2PRoom } from '@kidlib/p2p';
import { logger } from '@sentry/browser';

type Playback = {
  paused: boolean;
  muted: boolean;
  intentionallyMuted: boolean;
  attached: boolean;
  error?: string;
};

// Key by the original stream, even when the element plays an audio-only copy.
const players = new WeakMap<MediaStream, () => Playback>();

export function observeRemotePlayback(
  stream: MediaStream,
  read: () => Playback,
) {
  players.set(stream, read);
  return () => {
    if (players.get(stream) === read) players.delete(stream);
  };
}

type Sample = {
  sent?: number;
  received?: number;
  sendProblem: boolean;
  receiveProblem: boolean;
};

const samples = new WeakMap<RTCPeerConnection, Sample | 'reported'>();

export function checkCallAudio(
  room: P2PRoom,
  memberId: string,
  pc: RTCPeerConnection,
  reports: {
    type: string;
    kind?: string;
    mediaType?: string;
    packetsSent?: number;
    packetsReceived?: number;
    totalAudioEnergy?: number;
    audioLevel?: number;
  }[],
) {
  const previous = samples.get(pc);
  if (previous === 'reported') return;
  if (pc.connectionState !== 'connected') {
    samples.delete(pc);
    return;
  }

  const audio = reports.filter((r) => (r.kind ?? r.mediaType) === 'audio');
  const outbound = audio.find((r) => r.type === 'outbound-rtp');
  const inbound = audio.find((r) => r.type === 'inbound-rtp');
  const source = audio.find((r) => r.type === 'media-source');
  const sent = outbound?.packetsSent;
  const received = inbound?.packetsReceived;
  const mic = room.localStream?.getAudioTracks()[0];
  const remote = room.remoteStreams.get(memberId);
  const track = remote?.getAudioTracks()[0];
  const player = remote && players.get(remote)?.();
  const remoteMicOn = room.memberPresence.find((m) => m.memberId === memberId)
    ?.data?.micOn;

  // Exact zero since the stream started avoids flagging pauses in speech.
  // Missing energy stats are common. Missing RTP can mean no packets arrived.
  const sendProblem =
    !!mic?.enabled &&
    (mic.muted ||
      mic.readyState === 'ended' ||
      !outbound ||
      sent === 0 ||
      (sent != null && sent === previous?.sent) ||
      source?.totalAudioEnergy === 0);
  const receiveProblem =
    remoteMicOn === true &&
    !player?.intentionallyMuted &&
    (!track ||
      track.muted ||
      track.readyState === 'ended' ||
      !inbound ||
      received === 0 ||
      (received != null && received === previous?.received) ||
      inbound.totalAudioEnergy === 0 ||
      player?.muted === true ||
      player?.paused === true ||
      player?.attached === false);

  // Require two consecutive samples in the same direction, once per connection.
  if (
    !(previous?.sendProblem && sendProblem) &&
    !(previous?.receiveProblem && receiveProblem)
  ) {
    samples.set(pc, { sent, received, sendProblem, receiveProblem });
    return;
  }
  samples.set(pc, 'reported');
  logger.warn('[call] possible silent audio', {
    sendProblem,
    receiveProblem,
    packetsSent: sent,
    packetsReceived: received,
    sentDelta:
      sent != null && previous.sent != null ? sent - previous.sent : undefined,
    receivedDelta:
      received != null && previous.received != null
        ? received - previous.received
        : undefined,
    sourceLevel: source?.audioLevel,
    receivedLevel: inbound?.audioLevel,
    sourceEnergy: source?.totalAudioEnergy,
    receivedEnergy: inbound?.totalAudioEnergy,
    micEnabled: mic?.enabled,
    micMuted: mic?.muted,
    micState: mic?.readyState,
    remoteMicOn: remoteMicOn === true,
    trackMuted: track?.muted,
    trackState: track?.readyState,
    paused: player?.paused,
    muted: player?.muted,
    intentionallyMuted: player?.intentionallyMuted,
    attached: player?.attached,
    playError: player?.error,
  });
}
