// D1 data access for the conversation-centric core. Pure SQL behind small typed
// functions; the worker router (index.ts) is the only caller.

import { convertToEnglishLetters } from '../../../../shared/utils/transliteration';
import {
  MISSED_CALL_SYSTEM_TYPES,
  type SystemMessageType,
} from '../../../../shared/conversation-channel/protocol';

export interface ConversationRow {
  id: string;
  kind: 'direct' | 'group';
  dm_key: string | null;
  title: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemberRow {
  user_id: string;
  display_name: string | null;
  joined_at: number;
  // Read receipts (DM-only today): each member's own read marker, so a DM
  // peer can compute "seen" against their own messages' sentAt. 0 = never read,
  // or the member has read receipts off.
  last_read_at: number;
}

/** Insert the user if absent; refresh display_name when a non-null one is given. */
export async function upsertUser(
  db: D1Database,
  userId: string,
  displayName: string | null,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (id, display_name, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         display_name = COALESCE(excluded.display_name, users.display_name)`,
    )
    .bind(userId, displayName, now)
    .run();
}

/**
 * Stub a `users` row if absent (display_name backfilled on that user's login).
 * Mirrors resolveOrCreateDirect — lets contacts/requests reference a user who
 * hasn't hit this worker yet without tripping the FK.
 */
function ensureUserStub(
  db: D1Database,
  userId: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO users (id, display_name, created_at) VALUES (?, NULL, ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(userId, now);
}

/** Sorted pair key — the DM-dedup rule, demoted from identity to a lookup key. */
export function directDmKey(a: string, b: string): string {
  return [a, b].sort().join(':');
}

/**
 * Resolve-or-create the canonical direct conversation between two users.
 * Idempotent and race-safe via the `dm_key` UNIQUE constraint. The other user
 * gets a stub `users` row if absent (display_name backfilled on their login).
 */
export async function resolveOrCreateDirect(
  db: D1Database,
  callerId: string,
  otherUserId: string,
  now: number,
): Promise<string> {
  const dmKey = directDmKey(callerId, otherUserId);

  // Ensure both user rows exist (caller already upserted by the request path,
  // but harmless; the other user may be brand new to this worker).
  await db.batch([
    db
      .prepare(
        `INSERT INTO users (id, display_name, created_at) VALUES (?, NULL, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(callerId, now),
    db
      .prepare(
        `INSERT INTO users (id, display_name, created_at) VALUES (?, NULL, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(otherUserId, now),
  ]);

  // Insert the conversation if this pair has none; UNIQUE(dm_key) dedups races.
  const newId = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO conversations (id, kind, dm_key, created_at, updated_at)
       VALUES (?, 'direct', ?, ?, ?)
       ON CONFLICT(dm_key) DO NOTHING`,
    )
    .bind(newId, dmKey, now, now)
    .run();

  const row = await db
    .prepare(`SELECT id FROM conversations WHERE dm_key = ?`)
    .bind(dmKey)
    .first<{ id: string }>();
  if (!row)
    throw new Error(
      'resolveOrCreateDirect: conversation not found after upsert',
    );
  const conversationId = row.id;

  // Ensure both membership rows.
  await db.batch([
    memberInsert(db, conversationId, callerId, now),
    memberInsert(db, conversationId, otherUserId, now),
  ]);

  return conversationId;
}

function memberInsert(
  db: D1Database,
  conversationId: string,
  userId: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO conversation_members (conversation_id, user_id, joined_at)
       VALUES (?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO NOTHING`,
    )
    .bind(conversationId, userId, now);
}

// --- users: profile + directory ---------------------------------------------

export interface UserProfileRow {
  id: string;
  display_name: string | null;
  photo_url: string | null;
  username: string | null;
  email_hash: string | null;
  discoverable: number; // 0 | 1 (SQLite has no bool)
  share_read_receipts: number; // 0 | 1
  registered_at: number | null;
  created_at: number;
}

export async function getProfile(
  db: D1Database,
  userId: string,
): Promise<UserProfileRow | null> {
  return db
    .prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(userId)
    .first<UserProfileRow>();
}

export interface ProfilePatch {
  displayName?: string | null;
  photoUrl?: string | null;
  username?: string | null;
  emailHash?: string | null;
}

/**
 * Update the caller's own profile columns. Only provided fields are touched
 * (COALESCE keeps the existing value when the bind is null-sentinel). The row is
 * guaranteed to exist — handlers upsertUser the caller first. `registered_at` is
 * stamped once on the first profile write (the D1 equivalent of the old RTDB
 * directory registration) and preserved thereafter.
 */
export async function updateProfile(
  db: D1Database,
  userId: string,
  patch: ProfilePatch,
  now: number,
): Promise<UserProfileRow | null> {
  await db
    .prepare(
      `UPDATE users SET
         display_name  = COALESCE(?, display_name),
         photo_url     = COALESCE(?, photo_url),
         username      = COALESCE(?, username),
         email_hash    = COALESCE(?, email_hash),
         registered_at = COALESCE(registered_at, ?)
       WHERE id = ?`,
    )
    .bind(
      patch.displayName ?? null,
      patch.photoUrl ?? null,
      patch.username ?? null,
      patch.emailHash ?? null,
      now,
      userId,
    )
    .run();
  return getProfile(db, userId);
}

export async function setDiscoverable(
  db: D1Database,
  userId: string,
  discoverable: boolean,
): Promise<void> {
  await db
    .prepare(`UPDATE users SET discoverable = ? WHERE id = ?`)
    .bind(discoverable ? 1 : 0, userId)
    .run();
}

export async function setShareReadReceipts(
  db: D1Database,
  userId: string,
  shareReadReceipts: boolean,
): Promise<void> {
  await db
    .prepare(`UPDATE users SET share_read_receipts = ? WHERE id = ?`)
    .bind(shareReadReceipts ? 1 : 0, userId)
    .run();
}

/**
 * Best-effort preflight for the DB-enforced unique handle. Returns true if a
 * *different* user already claims it; the UNIQUE index still catches races.
 */
export async function isHandleTaken(
  db: D1Database,
  username: string,
  exceptUserId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 FROM users WHERE lower(username) = lower(?) AND id != ? LIMIT 1`,
    )
    .bind(username, exceptUserId)
    .first();
  return row != null;
}

/**
 * Directory lookup. Returns an ARRAY (identifier-agnostic contract — keep it
 * because partial handle search can yield multiple users) of discoverable
 * users matching the handle query. Email-hash lookup is the parallel exact path.
 */
export async function lookupByHandle(
  db: D1Database,
  username: string,
): Promise<UserProfileRow[]> {
  const query = normalizeHandleSearch(username);
  if (!query) return [];
  const { results } = await db
    .prepare(
      `SELECT * FROM users
       WHERE lower(username) LIKE ? ESCAPE '\\' AND discoverable = 1
       ORDER BY username
       LIMIT 10`,
    )
    .bind(`%${escapeLike(query)}%`)
    .all<UserProfileRow>();
  return results ?? [];
}

function normalizeHandleSearch(value: string): string {
  // Same romanization the client uses to generate handles, so search matches.
  return convertToEnglishLetters(value)
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/\s+/g, '_');
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export async function lookupByEmailHash(
  db: D1Database,
  emailHash: string,
): Promise<UserProfileRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM users WHERE email_hash = ? AND discoverable = 1`)
    .bind(emailHash)
    .all<UserProfileRow>();
  return results ?? [];
}

// --- contacts ---------------------------------------------------------------

// The contacts table also has an unused `nickname` column (defaults to '').
export interface ContactRow {
  owner_id: string;
  contact_id: string;
  username: string | null;
  display_name: string | null;
  conversation_id: string | null;
  saved_at: number;
  last_interaction_at: number;
}

const CONTACT_SELECT = `SELECT c.*, u.display_name AS display_name, u.username AS username
  FROM contacts c
  LEFT JOIN users u ON u.id = c.contact_id`;

export async function getContact(
  db: D1Database,
  ownerId: string,
  contactId: string,
): Promise<ContactRow | null> {
  return db
    .prepare(`${CONTACT_SELECT} WHERE c.owner_id = ? AND c.contact_id = ?`)
    .bind(ownerId, contactId)
    .first<ContactRow>();
}

export async function listContacts(
  db: D1Database,
  ownerId: string,
): Promise<ContactRow[]> {
  const { results } = await db
    .prepare(`${CONTACT_SELECT} WHERE c.owner_id = ? ORDER BY c.saved_at ASC`)
    .bind(ownerId)
    .all<ContactRow>();
  return results ?? [];
}

export interface NewContact {
  contactId: string;
  conversationId: string | null;
  savedAt: number;
  lastInteractionAt: number;
}

/**
 * Validate a client-supplied conversation_id before it is persisted on a contact.
 * Returns the id only if a conversation with that id exists AND its dm_key is the
 * caller↔contact pair — otherwise null. Without this, a caller could write any
 * conversation_id (incl. one they are not in) onto their contact and route their
 * chat into another pair's conversation.
 */
async function memberConversationId(
  db: D1Database,
  ownerId: string,
  contactId: string,
  candidate: string | null | undefined,
): Promise<string | null> {
  if (!candidate) return null;
  const row = await db
    .prepare(`SELECT 1 FROM conversations WHERE id = ? AND dm_key = ?`)
    .bind(candidate, directDmKey(ownerId, contactId))
    .first();
  return row ? candidate : null;
}

/** Insert-or-replace one contact owned by `ownerId`. */
function contactUpsert(
  db: D1Database,
  ownerId: string,
  c: NewContact,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO contacts
         (owner_id, contact_id, conversation_id, saved_at, last_interaction_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, contact_id) DO UPDATE SET
         conversation_id     = COALESCE(excluded.conversation_id, contacts.conversation_id),
         saved_at            = excluded.saved_at,
         last_interaction_at = excluded.last_interaction_at`,
    )
    .bind(
      ownerId,
      c.contactId,
      c.conversationId,
      c.savedAt,
      c.lastInteractionAt,
    );
}

function contactConnectUpsert(
  db: D1Database,
  ownerId: string,
  c: NewContact,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO contacts
         (owner_id, contact_id, conversation_id, saved_at, last_interaction_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, contact_id) DO UPDATE SET
         conversation_id     = excluded.conversation_id,
         last_interaction_at = excluded.last_interaction_at`,
    )
    .bind(
      ownerId,
      c.contactId,
      c.conversationId,
      c.savedAt,
      c.lastInteractionAt,
    );
}

export async function putContact(
  db: D1Database,
  ownerId: string,
  c: NewContact,
  now: number,
): Promise<void> {
  const conversationId = await memberConversationId(
    db,
    ownerId,
    c.contactId,
    c.conversationId,
  );
  await db.batch([
    ensureUserStub(db, c.contactId, now),
    contactUpsert(db, ownerId, { ...c, conversationId }),
  ]);
}

export async function connectUsers(
  db: D1Database,
  a: string,
  b: string,
  now: number,
): Promise<string> {
  // ponytail: eager create now; switch to lazy-on-first-message if contact counts ever grow.
  const conversationId = await resolveOrCreateDirect(db, a, b, now);
  await db.batch([
    contactConnectUpsert(db, a, {
      contactId: b,
      conversationId,
      savedAt: now,
      lastInteractionAt: now,
    }),
    contactConnectUpsert(db, b, {
      contactId: a,
      conversationId,
      savedAt: now,
      lastInteractionAt: now,
    }),
  ]);
  return conversationId;
}

export interface ContactPatch {
  conversationId?: string;
  lastInteractionAt?: number;
}

/** Partial update. Omitted fields stay unchanged. */
export async function patchContact(
  db: D1Database,
  ownerId: string,
  contactId: string,
  patch: ContactPatch,
): Promise<ContactRow | null> {
  const exists = await db
    .prepare(`SELECT 1 FROM contacts WHERE owner_id = ? AND contact_id = ?`)
    .bind(ownerId, contactId)
    .first();
  if (!exists) return null;
  const conversationId = await memberConversationId(
    db,
    ownerId,
    contactId,
    patch.conversationId,
  );
  await db
    .prepare(
      `UPDATE contacts SET
         conversation_id     = COALESCE(?, conversation_id),
         last_interaction_at = COALESCE(?, last_interaction_at)
       WHERE owner_id = ? AND contact_id = ?`,
    )
    .bind(conversationId, patch.lastInteractionAt ?? null, ownerId, contactId)
    .run();
  return db
    .prepare(`${CONTACT_SELECT} WHERE c.owner_id = ? AND c.contact_id = ?`)
    .bind(ownerId, contactId)
    .first<ContactRow>();
}

export async function removeContact(
  db: D1Database,
  ownerId: string,
  contactId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM contacts WHERE owner_id = ? AND contact_id = ?`)
    .bind(ownerId, contactId)
    .run();
}

// --- contact requests (the request/accept handshake) ------------------------

export interface ContactRequestRow {
  from_id: string;
  to_id: string;
  status: 'pending' | 'accepted' | 'declined';
  created_at: number;
  from_name?: string | null; // joined in list queries
  to_name?: string | null; // joined in list queries
}

/**
 * Create (or re-open) a pending request. ON CONFLICT resets to pending so a
 * re-send after a decline or deleted contact works. Short-circuits when the
 * sender already has the recipient as a contact (no request needed).
 */
export async function createRequest(
  db: D1Database,
  fromId: string,
  toId: string,
  now: number,
): Promise<'created' | 'already_contacts'> {
  const alreadyContacts = await db
    .prepare(`SELECT 1 FROM contacts WHERE owner_id = ? AND contact_id = ?`)
    .bind(fromId, toId)
    .first();
  if (alreadyContacts) return 'already_contacts';

  await db.batch([
    ensureUserStub(db, toId, now),
    db
      .prepare(
        `INSERT INTO contact_requests (from_id, to_id, status, created_at)
         VALUES (?, ?, 'pending', ?)
         ON CONFLICT(from_id, to_id) DO UPDATE SET
           status      = 'pending',
           resolved_at = NULL,
           created_at  = excluded.created_at`,
      )
      .bind(fromId, toId, now),
  ]);
  return 'created';
}

/** Pending requests addressed to `toId`, newest first, with sender name. */
export async function listIncomingRequests(
  db: D1Database,
  toId: string,
): Promise<ContactRequestRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r.from_id, r.to_id, r.status, r.created_at,
              u.display_name AS from_name
       FROM contact_requests r
       JOIN users u ON u.id = r.from_id
       WHERE r.to_id = ? AND r.status = 'pending'
       ORDER BY r.created_at DESC`,
    )
    .bind(toId)
    .all<ContactRequestRow>();
  return results ?? [];
}

/** Pending requests sent by `fromId`, newest first, with recipient name. */
export async function listOutgoingRequests(
  db: D1Database,
  fromId: string,
): Promise<ContactRequestRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r.from_id, r.to_id, r.status, r.created_at,
              u.display_name AS to_name
       FROM contact_requests r
       JOIN users u ON u.id = r.to_id
       WHERE r.from_id = ? AND r.status = 'pending'
       ORDER BY r.created_at DESC`,
    )
    .bind(fromId)
    .all<ContactRequestRow>();
  return results ?? [];
}

/**
 * Accept the request `fromId → toId`: mark it accepted and save the contact on
 * BOTH sides in one batch (the handshake's whole point). Idempotent re-accept is
 * a no-op overwrite. Returns false if no such pending/accepted request exists.
 */
export async function acceptRequest(
  db: D1Database,
  toId: string,
  fromId: string,
  now: number,
): Promise<string | null> {
  const req = await db
    .prepare(
      `SELECT 1 FROM contact_requests WHERE from_id = ? AND to_id = ? AND status = 'pending'`,
    )
    .bind(fromId, toId)
    .first();
  if (!req) return null;

  const conversationId = await connectUsers(db, toId, fromId, now);
  // Resolve the accepted request AND any reverse pending row (mutual requests),
  // so the now-connected pair never sees a stale incoming request.
  await db
    .prepare(
      `UPDATE contact_requests SET status = 'accepted', resolved_at = ?
       WHERE status = 'pending'
         AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))`,
    )
    .bind(now, fromId, toId, toId, fromId)
    .run();
  return conversationId;
}

export async function declineRequest(
  db: D1Database,
  toId: string,
  fromId: string,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE contact_requests SET status = 'declined', resolved_at = ?
       WHERE from_id = ? AND to_id = ? AND status = 'pending'`,
    )
    .bind(now, fromId, toId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

// --- messages (text + file) -------------------------------------------------

export interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  sender_name: string | null;
  kind: 'text' | 'file' | 'system';
  body: string | null;
  system_type: SystemMessageType | null;
  created_at: number;
}

export interface AttachmentRow {
  id: string;
  message_id: string;
  r2_key: string;
  bucket: string;
  file_name: string;
  mime_type: string;
  file_size: number;
  width: number | null;
  height: number | null;
}

export interface ReactionSummary {
  key: string;
  count: number;
  reactedByMe: boolean;
}

export type MessageWithAttachments = MessageRow & {
  attachments: AttachmentRow[];
  reactions: ReactionSummary[];
};

/** Recent-window size; mirrors the RTDB adapter's RECENT_MESSAGES_WINDOW intent. */
export const RECENT_MESSAGES_WINDOW = 50;

export interface NewAttachment {
  r2Key: string;
  bucket: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  width: number | null;
  height: number | null;
}

/**
 * Recent messages for a conversation, oldest-first (newest last), capped at
 * `limit`. Each row carries the sender's current display_name (joined) and its
 * attachments (batched lookup), so the client renders without extra round-trips.
 */
export async function loadMessages(
  db: D1Database,
  conversationId: string,
  limit: number,
  myUserId: string,
): Promise<MessageWithAttachments[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.conversation_id, m.sender_id, u.display_name AS sender_name,
              m.kind, m.body, m.system_type, m.created_at
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = ?
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
    )
    .bind(conversationId, limit)
    .all<MessageRow>();

  const rows = (results ?? []).reverse();
  if (rows.length === 0) return [];

  const attachmentsByMessage = await loadAttachments(
    db,
    rows.map((r) => r.id),
  );
  const reactionsByMessage = await loadReactionSummaries(
    db,
    rows.map((r) => r.id),
    myUserId,
  );
  return rows.map((r) => ({
    ...r,
    attachments: attachmentsByMessage[r.id] ?? [],
    reactions: reactionsByMessage[r.id] ?? [],
  }));
}

/**
 * Insert a message at the client-reserved `messageId` (the client allocates it
 * before optimistic render so the broadcast echo reconciles with the optimistic
 * row instead of creating a duplicate). The server still owns `created_at`.
 * Optionally writes one attachment row (file-messages) and bumps the
 * conversation's updated_at so listConversations reflects recency. Returns the
 * full stored message so the caller can broadcast it.
 */
export async function insertMessage(
  db: D1Database,
  conversationId: string,
  messageId: string,
  senderId: string,
  kind: 'text' | 'file',
  body: string | null,
  attachment: NewAttachment | null,
  now: number,
): Promise<MessageWithAttachments | null> {
  const id = messageId;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO messages
           (id, conversation_id, sender_id, kind, body, system_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, conversationId, senderId, kind, body, null, now),
    db
      .prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`)
      .bind(now, conversationId),
  ];
  if (attachment) {
    statements.push(
      db
        .prepare(
          `INSERT INTO message_attachments
             (id, message_id, r2_key, bucket, file_name, mime_type, file_size, width, height)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          id,
          attachment.r2Key,
          attachment.bucket,
          attachment.fileName,
          attachment.mimeType,
          attachment.fileSize,
          attachment.width,
          attachment.height,
        ),
    );
  }
  await db.batch(statements);
  return getMessage(db, id);
}

export async function insertCallSystemMessage(
  db: D1Database,
  conversationId: string,
  messageId: string,
  callerUId: string,
  systemType: SystemMessageType,
  body: string | null,
  now: number,
): Promise<{ message: MessageWithAttachments; created: boolean } | null> {
  const inserted = await db
    .prepare(
      `INSERT INTO messages
         (id, conversation_id, sender_id, kind, body, system_type, created_at)
       VALUES (?, ?, ?, 'system', ?, ?, ?)
       ON CONFLICT(id) DO NOTHING
       RETURNING id`,
    )
    .bind(messageId, conversationId, callerUId, body, systemType, now)
    .first<{ id: string }>();

  const created = inserted !== null;
  if (created) {
    await db
      .prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`)
      .bind(now, conversationId)
      .run();
  }

  const message = await getMessage(db, messageId);
  if (
    !message ||
    message.conversation_id !== conversationId ||
    message.sender_id !== callerUId ||
    message.kind !== 'system' ||
    message.body !== body ||
    message.system_type !== systemType
  ) {
    return null;
  }
  return { message, created };
}

/** A single message with sender name + attachments (for post-insert broadcast). */
async function getMessage(
  db: D1Database,
  messageId: string,
): Promise<MessageWithAttachments | null> {
  const row = await db
    .prepare(
      `SELECT m.id, m.conversation_id, m.sender_id, u.display_name AS sender_name,
              m.kind, m.body, m.system_type, m.created_at
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.id = ?`,
    )
    .bind(messageId)
    .first<MessageRow>();
  if (!row) return null;
  const attachmentsByMessage = await loadAttachments(db, [messageId]);
  return {
    ...row,
    attachments: attachmentsByMessage[messageId] ?? [],
    reactions: [],
  };
}

/** Attachment rows for a set of message ids, keyed by message id. */
async function loadAttachments(
  db: D1Database,
  messageIds: string[],
): Promise<Record<string, AttachmentRow[]>> {
  if (messageIds.length === 0) return {};
  const placeholders = messageIds.map(() => '?').join(',');
  const { results } = await db
    .prepare(
      `SELECT id, message_id, r2_key, bucket, file_name, mime_type, file_size, width, height
       FROM message_attachments
       WHERE message_id IN (${placeholders})`,
    )
    .bind(...messageIds)
    .all<AttachmentRow>();

  const out: Record<string, AttachmentRow[]> = {};
  for (const a of results ?? []) {
    (out[a.message_id] ??= []).push(a);
  }
  return out;
}

// --- reactions --------------------------------------------------------------

export async function setMyReaction(
  db: D1Database,
  conversationId: string,
  messageId: string,
  userId: string,
  reactionKey: string | null,
): Promise<ReactionSummary[] | null> {
  const message = await db
    .prepare(
      `SELECT 1 FROM messages
       WHERE id = ? AND conversation_id = ? AND kind <> 'system'`,
    )
    .bind(messageId, conversationId)
    .first();
  if (!message) return null;

  if (reactionKey === null) {
    await db
      .prepare(
        `DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?`,
      )
      .bind(messageId, userId)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO message_reactions (message_id, user_id, reaction_key)
         VALUES (?, ?, ?)
         ON CONFLICT(message_id, user_id) DO UPDATE SET
           reaction_key = excluded.reaction_key`,
      )
      .bind(messageId, userId, reactionKey)
      .run();
  }

  return getReactionSummaries(db, messageId, userId);
}

export async function getReactionSummaries(
  db: D1Database,
  messageId: string,
  myUserId: string,
): Promise<ReactionSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT reaction_key AS key,
              COUNT(*) AS count,
              MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS reacted_by_me
       FROM message_reactions
       WHERE message_id = ?
       GROUP BY reaction_key
       ORDER BY reaction_key`,
    )
    .bind(myUserId, messageId)
    .all<{ key: string; count: number; reacted_by_me: number }>();

  return (results ?? []).map((row) => ({
    key: row.key,
    count: row.count,
    reactedByMe: row.reacted_by_me === 1,
  }));
}

async function loadReactionSummaries(
  db: D1Database,
  messageIds: string[],
  myUserId: string,
): Promise<Record<string, ReactionSummary[]>> {
  if (messageIds.length === 0) return {};
  const placeholders = messageIds.map(() => '?').join(',');
  const { results } = await db
    .prepare(
      `SELECT message_id, reaction_key AS key,
              COUNT(*) AS count,
              MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS reacted_by_me
       FROM message_reactions
       WHERE message_id IN (${placeholders})
       GROUP BY message_id, reaction_key
       ORDER BY message_id, reaction_key`,
    )
    .bind(myUserId, ...messageIds)
    .all<{
      message_id: string;
      key: string;
      count: number;
      reacted_by_me: number;
    }>();

  const out: Record<string, ReactionSummary[]> = {};
  for (const row of results ?? []) {
    (out[row.message_id] ??= []).push({
      key: row.key,
      count: row.count,
      reactedByMe: row.reacted_by_me === 1,
    });
  }
  return out;
}

export async function isMember(
  db: D1Database,
  conversationId: string,
  userId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?`,
    )
    .bind(conversationId, userId)
    .first();
  return row != null;
}

/**
 * Advance the caller's read marker for a conversation to `readAt` (server clock).
 * MAX() guards against regressing on out-of-order/concurrent reads. Returns the
 * resulting marker, or null if the user is not a member (no row updated).
 */
export async function markConversationRead(
  db: D1Database,
  conversationId: string,
  userId: string,
  readAt: number,
): Promise<number | null> {
  const row = await db
    .prepare(
      `UPDATE conversation_members
          SET last_read_at = MAX(last_read_at, ?)
        WHERE conversation_id = ? AND user_id = ?
      RETURNING last_read_at`,
    )
    .bind(readAt, conversationId, userId)
    .first<{ last_read_at: number }>();
  return row ? row.last_read_at : null;
}

export async function getConversation(
  db: D1Database,
  conversationId: string,
): Promise<ConversationRow | null> {
  return db
    .prepare(`SELECT * FROM conversations WHERE id = ?`)
    .bind(conversationId)
    .first<ConversationRow>();
}

export async function getMembers(
  db: D1Database,
  conversationId: string,
): Promise<MemberRow[]> {
  const { results } = await db
    .prepare(
      `SELECT m.user_id, u.display_name, m.joined_at,
              CASE WHEN u.share_read_receipts = 1
                   THEN m.last_read_at ELSE 0 END AS last_read_at
       FROM conversation_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.conversation_id = ?
       ORDER BY m.joined_at ASC`,
    )
    .bind(conversationId)
    .all<MemberRow>();
  return results ?? [];
}

/** Conversations the user belongs to, each with its full member list. */
export async function listConversations(
  db: D1Database,
  userId: string,
): Promise<
  (ConversationRow & {
    members: MemberRow[];
    latest_activity_at: number | null;
    latest_incoming_message_at: number | null;
    latest_missed_call_at: number | null;
    last_read_at: number;
  })[]
> {
  // Separate recency (sort) from incoming attention timestamps so silent call
  // events (completed, declined) never trigger badges or mask older unread
  // messages. last_read_at is the caller's own read marker (ignores
  // share_read_receipts); it also bounds the attention lookups, so they are null
  // once read and never scan the whole history. ponytail: per-conversation
  // correlated subqueries — fine at current scale; fold into a grouped join if
  // the list grows large.
  const missedCallPlaceholders = MISSED_CALL_SYSTEM_TYPES.map(() => '?').join(
    ', ',
  );
  const { results } = await db
    .prepare(
      `SELECT c.*,
              m.last_read_at AS last_read_at,
              (SELECT msg.created_at FROM messages msg
                WHERE msg.conversation_id = c.id
                ORDER BY msg.created_at DESC, msg.id DESC LIMIT 1) AS latest_activity_at,
              (SELECT msg.created_at FROM messages msg
                WHERE msg.conversation_id = c.id
                  AND msg.kind IN ('text', 'file')
                  AND msg.sender_id <> ?
                  AND msg.created_at > m.last_read_at
                ORDER BY msg.created_at DESC, msg.id DESC LIMIT 1) AS latest_incoming_message_at,
              (SELECT msg.created_at FROM messages msg
                WHERE msg.conversation_id = c.id
                  AND msg.kind = 'system'
                  AND msg.system_type IN (${missedCallPlaceholders})
                  AND msg.sender_id <> ?
                  AND msg.created_at > m.last_read_at
                ORDER BY msg.created_at DESC, msg.id DESC LIMIT 1) AS latest_missed_call_at
       FROM conversations c
       JOIN conversation_members m
         ON m.conversation_id = c.id AND m.user_id = ?
       ORDER BY c.updated_at DESC`,
    )
    .bind(userId, ...MISSED_CALL_SYSTEM_TYPES, userId, userId)
    .all<
      ConversationRow & {
        latest_activity_at: number | null;
        latest_incoming_message_at: number | null;
        latest_missed_call_at: number | null;
        last_read_at: number;
      }
    >();

  const conversations = results ?? [];
  return Promise.all(
    conversations.map(async (c) => ({
      id: c.id,
      kind: c.kind,
      dm_key: c.dm_key,
      title: c.title,
      created_at: c.created_at,
      updated_at: c.updated_at,
      latest_activity_at: c.latest_activity_at,
      latest_incoming_message_at: c.latest_incoming_message_at,
      latest_missed_call_at: c.latest_missed_call_at,
      last_read_at: c.last_read_at,
      members: await getMembers(db, c.id),
    })),
  );
}
