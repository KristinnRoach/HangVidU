/**
 * Conversation-channel wire protocol — single source of truth shared by the
 * client transport (`src/realtime/`) and the consolidated Cloudflare Worker.
 *
 * Transport-agnostic and side-agnostic: no D1, Firebase, DOM, or Workers types.
 * The channel is broadcast-only: the worker authenticates + membership-guards
 * the WebSocket upgrade, then the DO fans out events to every connected member.
 * Clients subscribe by connecting; they send nothing.
 *
 * ## Event envelope specification
 *
 * The DO broadcasts events using a discriminated union keyed by `t` (type).
 * - `{ t: 'message', message: WireMessage }` — new message (text or file).
 *   Payload fields: id, conversationId, senderId, senderName, kind, body, sentAt,
 *   attachments (each with id, r2Key, bucket, fileName, mimeType, fileSize, width, height).
 * - `{ t: 'reaction', ... }` — authoritative counts after one user's reaction
 *   changed. The actor fields let each receiver derive its viewer-specific
 *   `reactedByMe` value from the shared broadcast.
 * - `{ t: 'read', userId, lastReadAt }` — `userId` advanced their read marker
 *   to `lastReadAt`. DM-only today (one peer); a group receiver can already
 *   distinguish senders by `userId` if group support lands later.
 *
 * Keep payloads camelCase (wire shape), distinct from snake_case D1 rows.
 */

export interface WireAttachment {
  id: string;
  r2Key: string;
  bucket: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  width: number | null;
  height: number | null;
}

export interface WireReactionCount {
  key: string;
  count: number;
}

export interface WireReactionSummary extends WireReactionCount {
  reactedByMe: boolean;
}

export const SYSTEM_MESSAGE_TYPES = [
  'call.unanswered',
  'call.declined',
  'call.busy',
  'call.completed',
] as const;
export type SystemMessageType = (typeof SYSTEM_MESSAGE_TYPES)[number];

export const MISSED_CALL_SYSTEM_TYPES = [
  'call.unanswered',
  'call.busy',
] as const satisfies readonly SystemMessageType[];

export const CONVERSATION_ACTIVITY_CATEGORIES = [
  'message',
  'missed_call',
  'silent',
] as const;
export type ConversationActivityCategory =
  (typeof CONVERSATION_ACTIVITY_CATEGORIES)[number];

export function isConversationActivityCategory(
  value: unknown,
): value is ConversationActivityCategory {
  return CONVERSATION_ACTIVITY_CATEGORIES.includes(
    value as ConversationActivityCategory,
  );
}

/**
 * Positive allowlist for conversation-list attention state. System events stay
 * `'silent'` by default unless explicitly listed in `MISSED_CALL_SYSTEM_TYPES`.
 */
export function classifyMessageActivity(
  kind: WireMessage['kind'],
  systemType?: SystemMessageType | null,
): ConversationActivityCategory {
  if (kind === 'text' || kind === 'file') return 'message';
  if (
    kind === 'system' &&
    systemType != null &&
    (MISSED_CALL_SYSTEM_TYPES as readonly string[]).includes(systemType)
  ) {
    return 'missed_call';
  }
  return 'silent';
}

export interface CallCompletedMetadata {
  audioOnly: boolean;
  durationSeconds: number;
}

export function isCallCompletedMetadata(
  value: unknown,
): value is CallCompletedMetadata {
  if (!value || typeof value !== 'object') return false;
  const metadata = value as Record<string, unknown>;
  return (
    typeof metadata.audioOnly === 'boolean' &&
    typeof metadata.durationSeconds === 'number' &&
    Number.isSafeInteger(metadata.durationSeconds) &&
    metadata.durationSeconds > 0
  );
}

export function isSystemMessageType(
  value: unknown,
): value is SystemMessageType {
  return SYSTEM_MESSAGE_TYPES.includes(value as SystemMessageType);
}

export interface WireMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderName: string | null;
  kind: 'text' | 'file' | 'system';
  body: string | null;
  systemType?: SystemMessageType | null;
  systemMetadata?: CallCompletedMetadata | null;
  sentAt: number;
  attachments: WireAttachment[];
  reactions: WireReactionSummary[];
}

/** Durable Object → client. Broadcast to all connected members of the room. */
export type ConversationServerEvent =
  | { t: 'message'; message: WireMessage }
  | {
      t: 'reaction';
      messageId: string;
      actorUserId: string;
      actorReactionKey: string | null;
      reactions: WireReactionCount[];
    }
  | { t: 'read'; userId: string; lastReadAt: number };

export function isConversationServerEvent(
  value: unknown,
): value is ConversationServerEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  if (e.t === 'read') {
    // isFinite, not typeof: a NaN marker compares false against every sentAt
    // and would silently disable receipts for the conversation.
    return typeof e.userId === 'string' && Number.isFinite(e.lastReadAt);
  }
  if (e.t === 'reaction') {
    return (
      typeof e.messageId === 'string' &&
      typeof e.actorUserId === 'string' &&
      (e.actorReactionKey === null || isValidReactionKey(e.actorReactionKey)) &&
      isReactionList(e.reactions, false)
    );
  }
  if (e.t !== 'message') return false;
  const m = e.message as Record<string, unknown> | undefined;
  return (
    !!m &&
    typeof m.id === 'string' &&
    typeof m.conversationId === 'string' &&
    typeof m.senderId === 'string' &&
    (m.kind === 'text' || m.kind === 'file' || m.kind === 'system') &&
    (m.kind === 'system'
      ? isSystemMessageType(m.systemType) &&
        (m.systemType === 'call.completed'
          ? isCallCompletedMetadata(m.systemMetadata)
          : m.systemMetadata === null || m.systemMetadata === undefined)
      : (m.systemType === null || m.systemType === undefined) &&
        (m.systemMetadata === null || m.systemMetadata === undefined)) &&
    typeof m.sentAt === 'number' &&
    Array.isArray(m.attachments) &&
    isReactionList(m.reactions, true)
  );
}

function isValidReactionKey(value: unknown): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64;
}

function isReactionList(value: unknown, includeViewerState: boolean): boolean {
  return (
    Array.isArray(value) &&
    value.every((item) => {
      if (!item || typeof item !== 'object') return false;
      const reaction = item as Record<string, unknown>;
      return (
        isValidReactionKey(reaction.key) &&
        typeof reaction.count === 'number' &&
        Number.isInteger(reaction.count) &&
        reaction.count > 0 &&
        (!includeViewerState || typeof reaction.reactedByMe === 'boolean')
      );
    })
  );
}
