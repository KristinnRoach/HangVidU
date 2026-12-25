/**
 * User-mailbox wire protocol — single source of truth shared by the client
 * transport (`src/realtime/mailbox-channel.ts`) and the Durable Object
 * (`backend/cloudflare/src/realtime/user-mailbox.ts`).
 *
 * Transport-agnostic and side-agnostic: no D1, Firebase, DOM, or Workers types.
 * The mailbox is per-user and broadcast-only within that user's connections: the
 * worker authenticates the WebSocket upgrade (you can only open your OWN mailbox)
 * and authorizes every delivery against D1 conversation membership, then the DO
 * fans the envelope to every connected socket for that user. Clients receive
 * only; they send invites/responses/cancels over REST.
 *
 * `roomId` is the opaque conversationId — the room to join on accept. All
 * envelopes are addressed by delivery (which user's mailbox), so they carry no
 * recipient field.
 */

import type { ConversationActivityCategory } from '../conversation-channel/protocol';

export interface MailboxInvite {
  callInviteId: string;
  roomId: string;
  /**
   * The caller's live call room, set when inviting from inside a call. The
   * invite stays keyed and authorized by `roomId`; the callee joins this room.
   */
  joinRoomId?: string;
  callerId: string;
  calleeId: string;
  callerName?: string;
  audioOnly?: boolean;
  startedAt: number;
  expiresAt?: number;
}

export interface MailboxResponse {
  callInviteId: string;
  roomId: string;
  responseType: 'accepted' | 'rejected' | 'busy';
  by: string;
  respondedAt: number;
  expiresAt?: number;
}

/**
 * DO → client. Delivered to every socket of the addressed user's mailbox.
 *
 * `cancel` vs `handled` both retire a pending invite and dismiss its dialog, but
 * are distinct on purpose: `cancel` is the caller withdrawing (hang-up/timeout),
 * `handled` is the callee responding on one device, fanned to their OWN other
 * devices so the dialog clears everywhere. `by` is whoever retired it.
 *
 * A cancel that arrives before its invite is remembered by `callInviteId` for
 * `CALLING_TTL_MS`; the mailbox drops a later invite with that id.
 */
export type MailboxEnvelope =
  | { t: 'invite'; invite: MailboxInvite }
  | { t: 'response'; response: MailboxResponse }
  | { t: 'cancel'; callInviteId: string; roomId: string; by: string }
  | { t: 'handled'; callInviteId: string; roomId: string; by: string }
  // Fire-and-forget "an event landed in one of your conversations" ping, fanned
  // to every member except the sender. Not persisted (no resurface on reconnect).
  | {
      t: 'activity';
      conversationId: string;
      category: ConversationActivityCategory;
      sentAt: number;
    }
  // Fire-and-forget "someone sent you a contact request" nudge. Not persisted —
  // the recipient fetches pending requests from D1 on load (source of truth).
  | {
      t: 'contact_request';
      fromId: string;
      fromName?: string;
      createdAt: number;
    };

export function isMailboxEnvelope(value: unknown): value is MailboxEnvelope {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  if (e.t === 'invite') {
    const i = e.invite as Record<string, unknown> | undefined;
    return (
      !!i &&
      typeof i.callInviteId === 'string' &&
      typeof i.roomId === 'string' &&
      typeof i.callerId === 'string' &&
      typeof i.calleeId === 'string' &&
      typeof i.startedAt === 'number'
    );
  }
  if (e.t === 'response') {
    const r = e.response as Record<string, unknown> | undefined;
    return (
      !!r &&
      typeof r.callInviteId === 'string' &&
      typeof r.roomId === 'string' &&
      (r.responseType === 'accepted' ||
        r.responseType === 'rejected' ||
        r.responseType === 'busy') &&
      typeof r.by === 'string' &&
      typeof r.respondedAt === 'number'
    );
  }
  if (e.t === 'cancel' || e.t === 'handled') {
    return (
      typeof e.callInviteId === 'string' &&
      typeof e.roomId === 'string' &&
      typeof e.by === 'string'
    );
  }
  if (e.t === 'activity') {
    return (
      typeof e.conversationId === 'string' &&
      (e.category === 'message' ||
        e.category === 'missed_call' ||
        e.category === 'silent') &&
      typeof e.sentAt === 'number'
    );
  }
  if (e.t === 'contact_request') {
    return (
      typeof e.fromId === 'string' &&
      typeof e.createdAt === 'number' &&
      (e.fromName === undefined || typeof e.fromName === 'string')
    );
  }
  return false;
}
