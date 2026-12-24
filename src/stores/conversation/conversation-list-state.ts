import { createSignal } from 'solid-js';
import { getLoggedInUserId, getLoggedInUserToken } from '@auth';
import { getConversationsClient } from './conversations-client';
import { getContactById, getContactLabel } from '../contacts-store.js';
import {
  closeUserMailbox,
  subscribeToUserMailbox,
  subscribeToWakeSignals,
} from '@realtime';
import { getHangViduApiBaseUrl } from '../../infra/hangvidu-api-url';
import {
  conversationLastReadAt,
  toConversationListItem,
  type ConversationListItem,
} from '@storage/conversations/conversation-mapper.js';
import type { ConversationMember } from '@storage/conversations/data-client';
import type { ConversationActivityCategory } from '../../../shared/conversation-channel/protocol';

export type Conversation = Omit<ConversationListItem, 'kind'> & {
  kind: ConversationListItem['kind'] | null;
};

const [listState, setListState] = createSignal<Map<string, Conversation>>(
  new Map(),
);
const [seeded, setSeeded] = createSignal(false);
const [seedError, setSeedError] = createSignal<unknown>(null);
const [readVersion, setReadVersion] = createSignal(0);
// Server-owned read markers (conversationId -> lastReadAt), seeded from
// GET /conversations. Makes the unread badge cross-device: a read on another
// device clears here on the next seed. localStorage stays as the optimistic
// in-tab layer; getLastReadAt returns the max of the two.
const [serverLastRead, setServerLastRead] = createSignal<Map<string, number>>(
  new Map(),
);

/** Reactive: conversationId -> latest list state. Read by app/ConversationsList. */
export const conversationListState = listState;
export const conversationListSeeded = seeded;
export const conversationListSeedError = seedError;

/** Member ids minus the logged-in user. */
export function conversationPeers(conversation: Conversation): string[] {
  const me = getLoggedInUserId();
  return conversation.members
    .map((member) => member.user_id)
    .filter((id) => id !== me);
}

const MAX_NAME_CHARS = 18;

/** Truncate a display name for tight list/row layouts. */
export function shortName(name: string): string {
  return name.length > MAX_NAME_CHARS
    ? name.slice(0, MAX_NAME_CHARS - 2) + '..'
    : name;
}

/**
 * Display label: DMs prefer the contact label over the
 * member's directory name; groups prefer the title over joined member names.
 * Returns full names — callers truncate for tight layouts (shortName).
 * Null when no name is known.
 */
export function conversationLabel(conversation: Conversation): string | null {
  const me = getLoggedInUserId();
  const others = conversation.members.filter((member) => member.user_id !== me);
  if (conversation.kind === 'direct') {
    const peer = others[0];
    const contact = peer ? getContactById(peer.user_id) : null;
    return (contact && getContactLabel(contact)) || peer?.display_name || null;
  }
  return (
    conversation.title ||
    others
      .map((member) => member.display_name)
      .filter((name): name is string => Boolean(name))
      .join(', ') ||
    null
  );
}
const readKey = (conversationId: string) =>
  `hangvidu:lastRead:${conversationId}`;

export function getLastReadAt(conversationId: string): number {
  readVersion();
  const server = serverLastRead().get(conversationId) ?? 0;
  let local = 0;
  try {
    local = Number(localStorage.getItem(readKey(conversationId))) || 0;
  } catch {
    local = 0;
  }
  return Math.max(local, server);
}

/**
 * Mark read up to `latestSentAt` — the SERVER timestamp of the newest seen
 * message. Must be server-clock, not Date.now(): unread compares against
 * server-stamped message times, so a client clock running ahead of the server
 * would otherwise suppress every later message's badge.
 */
export function markConversationRead(
  conversationId: string,
  latestSentAt: number,
): void {
  const lastReadAt = getLastReadAt(conversationId);
  const nextLastReadAt = Math.max(lastReadAt, latestSentAt);
  try {
    localStorage.setItem(readKey(conversationId), String(nextLastReadAt));
  } catch {
    // localStorage unavailable: read state is best-effort.
  }
  if (nextLastReadAt !== lastReadAt) setReadVersion((v) => v + 1);
}

/**
 * Fold a peer's live read-marker update into their member row. DM-only today
 * (no group fan-out semantics); matched by user_id within the conversation's
 * existing member list, so a conversation not yet seeded is a no-op.
 */
export function updateMemberLastReadAt(
  conversationId: string,
  userId: string,
  lastReadAt: number,
): void {
  setListState((prev) => {
    const cur = prev.get(conversationId);
    if (!cur) return prev;
    const members = cur.members.map((member) =>
      member.user_id === userId
        ? {
            ...member,
            // Monotonic, mirroring the server's MAX(last_read_at, ?): a
            // replayed or out-of-order broadcast must not un-read messages.
            last_read_at: Math.max(member.last_read_at, lastReadAt),
          }
        : member,
    );
    return new Map(prev).set(conversationId, { ...cur, members });
  });
}

function upsert(conversationId: string, next: Partial<Conversation>): void {
  setListState((prev) => {
    const cur = prev.get(conversationId);
    const latestActivityAt = Math.max(
      cur?.latestActivityAt ?? 0,
      next.latestActivityAt ?? 0,
    );
    const latestIncomingMessageAt = Math.max(
      cur?.latestIncomingMessageAt ?? 0,
      next.latestIncomingMessageAt ?? 0,
    );
    const latestMissedCallAt = Math.max(
      cur?.latestMissedCallAt ?? 0,
      next.latestMissedCallAt ?? 0,
    );
    return new Map(prev).set(conversationId, {
      conversationId,
      kind: 'kind' in next ? (next.kind ?? null) : (cur?.kind ?? null),
      title: 'title' in next ? (next.title ?? null) : (cur?.title ?? null),
      members: 'members' in next ? (next.members ?? []) : (cur?.members ?? []),
      latestActivityAt,
      latestIncomingMessageAt,
      latestMissedCallAt,
    });
  });
}

/**
 * Record classified conversation activity. Covers both live mailbox pings and
 * the open conversation's stream (including the user's own sends, which are
 * never echoed over the mailbox).
 */
export function recordConversationActivity(
  conversationId: string,
  activity: {
    sentAt: number;
    category: ConversationActivityCategory;
    isOwn: boolean;
  },
): void {
  upsert(conversationId, {
    latestActivityAt: activity.sentAt,
    ...(activity.isOwn
      ? {}
      : activity.category === 'message'
        ? { latestIncomingMessageAt: activity.sentAt }
        : activity.category === 'missed_call'
          ? { latestMissedCallAt: activity.sentAt }
          : {}),
  });
}

/**
 * Stub a just-resolved DM into the list so kind/peers/label are available
 * immediately (fresh contact opened before the next seed delivers it). No-op
 * when the conversation is already listed with a kind.
 */
export function ensureDirectConversationListed(
  conversationId: string,
  peer: ConversationMember,
): void {
  if (listState().get(conversationId)?.kind) return;
  upsert(conversationId, { kind: 'direct', members: [peer] });
}

function knownReadAt(members: ConversationMember[], userId: string): number {
  return members.find((member) => member.user_id === userId)?.last_read_at ?? 0;
}

function hasNewerReadMarker(
  existing: Conversation,
  fetched: Conversation,
): boolean {
  return fetched.members.some(
    (member) =>
      knownReadAt(existing.members, member.user_id) > member.last_read_at,
  );
}

/** Seed members, keeping any read marker a live broadcast already moved past. */
function mergeReadMarkers(
  existing: ConversationMember[],
  fetched: ConversationMember[],
): ConversationMember[] {
  return fetched.map((member) => {
    const known = knownReadAt(existing, member.user_id);
    return known > member.last_read_at
      ? { ...member, last_read_at: known }
      : member;
  });
}

let refreshGeneration = 0;

/** Refetch the current conversation-list state snapshot (seed). */
export async function refreshConversationListState(): Promise<void> {
  const generation = ++refreshGeneration;
  const me = getLoggedInUserId();
  if (!me) {
    setListState(new Map());
    setServerLastRead(new Map());
    setSeeded(false);
    setSeedError(null);
    return;
  }
  setSeedError(null);
  try {
    const conversations = await getConversationsClient().list();
    if (generation !== refreshGeneration || getLoggedInUserId() !== me) return;

    const map = new Map<string, Conversation>();
    const reads = new Map<string, number>();
    for (const c of conversations) {
      const item = toConversationListItem(c);
      map.set(item.conversationId, item);
      reads.set(item.conversationId, conversationLastReadAt(c));
    }
    setServerLastRead(reads);
    setListState((current) => {
      for (const [rowKey, existing] of current) {
        const fetched = map.get(rowKey);
        if (!fetched) continue;
        // The seed row wins (fresher members: read markers, display names),
        // but two things the local row can hold are newer than the snapshot:
        // activity recorded in-tab since the request went out, and a read
        // marker a live broadcast advanced past what the query returned.
        const latestActivityAt = Math.max(
          existing.latestActivityAt,
          fetched.latestActivityAt,
        );
        const latestIncomingMessageAt = Math.max(
          existing.latestIncomingMessageAt,
          fetched.latestIncomingMessageAt,
        );
        const latestMissedCallAt = Math.max(
          existing.latestMissedCallAt,
          fetched.latestMissedCallAt,
        );
        const hasNewerActivity =
          latestActivityAt > fetched.latestActivityAt ||
          latestIncomingMessageAt > fetched.latestIncomingMessageAt ||
          latestMissedCallAt > fetched.latestMissedCallAt;
        if (!hasNewerActivity && !hasNewerReadMarker(existing, fetched))
          continue;
        map.set(rowKey, {
          ...fetched,
          members: mergeReadMarkers(existing.members, fetched.members),
          latestActivityAt,
          latestIncomingMessageAt,
          latestMissedCallAt,
        });
      }
      return map;
    });
    setSeedError(null);
    setSeeded(true);
  } catch (error) {
    console.warn('[conversation-list-state] seed failed', error);
    if (
      generation === refreshGeneration &&
      getLoggedInUserId() === me &&
      !seeded()
    ) {
      setSeedError(error);
    }
  }
}

let started = false;
let unsubscribeMailbox: (() => void) | undefined;
let unsubscribeWake: (() => void) | undefined;

/** Release login-scoped list state and the shared mailbox. */
export function stopConversationListSync(): void {
  refreshGeneration++;
  unsubscribeMailbox?.();
  unsubscribeMailbox = undefined;
  unsubscribeWake?.();
  unsubscribeWake = undefined;
  closeUserMailbox();
  started = false;
  setListState(new Map());
  setServerLastRead(new Map());
  setSeeded(false);
  setSeedError(null);
}

/** Idempotent: seed once + open the live mailbox subscription. */
export function startConversationListSync(): void {
  if (started) return;
  started = true;

  void refreshConversationListState();

  unsubscribeMailbox = subscribeToUserMailbox(
    {
      localUID: getLoggedInUserId(),
      baseUrl: getHangViduApiBaseUrl(),
      getToken: getLoggedInUserToken,
    },
    (envelope) => {
      if (envelope.t === 'contact_request') {
        void refreshConversationListState();
        return;
      }
      if (envelope.t !== 'activity') return; // ignore call invites/responses
      const known = listState().has(envelope.conversationId);
      // Mailbox activity is fanned to other members only, never the sender.
      recordConversationActivity(envelope.conversationId, {
        sentAt: envelope.sentAt,
        category: envelope.category,
        isOwn: false,
      });
      // A conversation created after the seed (new group, newly accepted
      // contact) arrives here without kind/title/members, and the list hides
      // kind-less entries — reseed once to fill them in.
      if (!known) void refreshConversationListState();
    },
  );

  // Cheap liveness for anything missed while disconnected or after a failed
  // initial seed (visibility + online wake signals).
  unsubscribeWake = subscribeToWakeSignals(() => {
    void refreshConversationListState();
  });
}
