import type { Conversation, ConversationMember } from './data-client.js';

export type ConversationListItem = {
  conversationId: string;
  kind: 'direct' | 'group';
  title: string | null;
  members: ConversationMember[];
  latestActivityAt: number;
  latestIncomingMessageAt: number;
  latestMissedCallAt: number;
};

export type ConversationListRow = Conversation & {
  members: ConversationMember[];
};

export function toConversationListItem(
  row: ConversationListRow,
): ConversationListItem {
  return {
    conversationId: row.id,
    kind: row.kind,
    title: row.title ?? null,
    members: row.members,
    latestActivityAt: row.latest_activity_at ?? row.updated_at,
    latestIncomingMessageAt: row.latest_incoming_message_at ?? 0,
    latestMissedCallAt: row.latest_missed_call_at ?? 0,
  };
}

export function conversationLastReadAt(row: ConversationListRow): number {
  return row.last_read_at ?? 0;
}
