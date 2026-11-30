import type { MailboxInvite } from '../../../shared/user-mailbox/protocol';

export type OutgoingCall = {
  callInviteId: string;
  calleeId: string;
  calleeName: string;
  callerId: string;
  callerName: string;
  audioOnly: boolean;
  roomId: string;
  /** Set when ringing a contact into the caller's live call room. */
  joinRoomId?: string;
  startedAt: number;
};

/** How an outgoing invite ended without a join, shown briefly. */
export type InviteOutcome = {
  call: Pick<OutgoingCall, 'calleeName' | 'joinRoomId'>;
  result: 'busy' | 'declined' | 'unanswered' | 'failed';
};

export type StartCallDetails = {
  calleeId: string;
  calleeName: string;
  audioOnly: boolean;
};

/**
 * In-call connection status.
 * - `connected`: normal, remote peer present (or call not yet joined).
 * - `reconnecting`: remote dropped silently (`dropped`); inside the grace window.
 * - `failed`: grace window elapsed; shown briefly before teardown.
 */
export type CallReconnectStatus =
  | 'connected'
  | 'reconnecting'
  | 'failed'
  /** Initial WebRTC connection never came up (see `connectedTimeoutMs`). */
  | 'connect-failed';

/** Per-remote-member WebRTC connection status. */
export type MemberConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed';

export type CallHandshakeState =
  | null
  | {
      direction: 'incoming';
      call: MailboxInvite;
    }
  | {
      direction: 'accepting';
      call: MailboxInvite;
    }
  | {
      direction: 'outgoing';
      call: OutgoingCall;
    };
