import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  unsubscribe: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock('../../auth/index.js', () => ({
  getLoggedInUserId: vi.fn(),
  getLoggedInUserToken: vi.fn(),
}));
vi.mock('./conversations-client', () => ({ getConversationsClient: vi.fn() }));
vi.mock('../../realtime/user-mailbox', () => ({
  closeUserMailbox: mocks.close,
  subscribeToUserMailbox: mocks.subscribe,
}));
vi.mock('../../infra/hangvidu-api-url', () => ({
  getHangViduApiBaseUrl: vi.fn(),
}));

import { getLoggedInUserId } from '@auth';
import { getConversationsClient } from './conversations-client';
import {
  conversationListSeedError,
  conversationListSeeded,
  conversationListState,
  getLastReadAt,
  markConversationRead,
  recordConversationActivity,
  refreshConversationListState,
  startConversationListSync,
  updateMemberLastReadAt,
  stopConversationListSync,
} from './conversation-list-state';

describe('markConversationRead', () => {
  beforeEach(() => {
    const values = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
    });
    mocks.subscribe.mockReturnValue(mocks.unsubscribe);
    stopConversationListSync();
    vi.clearAllMocks();
  });

  it('does not move the read timestamp backward', () => {
    markConversationRead('conversation-1', 2000);
    markConversationRead('conversation-1', 1000);

    expect(getLastReadAt('conversation-1')).toBe(2000);
  });

  it('does not overwrite newer live activity with a stale refresh', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockResolvedValue([
        {
          id: 'conversation-1',
          kind: 'direct',
          members: [{ user_id: 'me' }, { user_id: 'peer' }],
          latest_activity_at: 1000,
          latest_incoming_message_at: 1000,
          latest_missed_call_at: null,
        },
      ]),
    });

    recordConversationActivity('conversation-1', {
      sentAt: 2000,
      category: 'message',
      isOwn: true,
    });
    recordConversationActivity('conversation-1', {
      sentAt: 1500,
      category: 'missed_call',
      isOwn: false,
    });
    await refreshConversationListState();

    expect(conversationListState().get('conversation-1')).toMatchObject({
      latestActivityAt: 2000,
      latestIncomingMessageAt: 1000,
      latestMissedCallAt: 1500,
    });
  });

  it('tracks silent, message, and missed-call activity independently', () => {
    recordConversationActivity('conversation-1', {
      sentAt: 1000,
      category: 'message',
      isOwn: false,
    });
    recordConversationActivity('conversation-1', {
      sentAt: 2000,
      category: 'silent',
      isOwn: false,
    });
    recordConversationActivity('conversation-1', {
      sentAt: 2500,
      category: 'missed_call',
      isOwn: true,
    });
    recordConversationActivity('conversation-1', {
      sentAt: 3000,
      category: 'missed_call',
      isOwn: false,
    });

    expect(conversationListState().get('conversation-1')).toMatchObject({
      latestActivityAt: 3000,
      latestIncomingMessageAt: 1000,
      latestMissedCallAt: 3000,
    });
  });

  it('applies mailbox activity categories without treating silent events as unread', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockResolvedValue([
        {
          id: 'conversation-1',
          kind: 'direct',
          members: [{ user_id: 'me' }, { user_id: 'peer' }],
          latest_activity_at: 1000,
          latest_incoming_message_at: null,
          latest_missed_call_at: null,
        },
      ]),
    });

    startConversationListSync();
    await Promise.resolve();
    const onEnvelope = mocks.subscribe.mock.calls[0][1];

    onEnvelope({
      t: 'activity',
      conversationId: 'conversation-1',
      category: 'silent',
      sentAt: 2000,
    });
    expect(conversationListState().get('conversation-1')).toMatchObject({
      latestActivityAt: 2000,
      latestIncomingMessageAt: 0,
      latestMissedCallAt: 0,
    });

    onEnvelope({
      t: 'activity',
      conversationId: 'conversation-1',
      category: 'missed_call',
      sentAt: 2500,
    });
    expect(conversationListState().get('conversation-1')).toMatchObject({
      latestActivityAt: 2500,
      latestIncomingMessageAt: 0,
      latestMissedCallAt: 2500,
    });
  });

  it('ignores an older refresh that resolves after the latest refresh', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    let resolveOlder;
    const list = vi
      .fn()
      .mockReturnValueOnce(new Promise((resolve) => (resolveOlder = resolve)))
      .mockResolvedValueOnce([
        {
          id: 'new-dm',
          kind: 'direct',
          members: [{ user_id: 'me' }, { user_id: 'peer' }],
        },
      ]);
    vi.mocked(getConversationsClient).mockReturnValue({ list });

    const olderRefresh = refreshConversationListState();
    await refreshConversationListState();
    expect(conversationListState().has('new-dm')).toBe(true);

    resolveOlder([]);
    await olderRefresh;
    expect(conversationListState().has('new-dm')).toBe(true);
  });

  it('keeps group conversations from the seed', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockResolvedValue([
        {
          id: 'group-1',
          kind: 'group',
          title: 'Project Room',
          updated_at: 1000,
          members: [
            { user_id: 'me', display_name: 'Me' },
            { user_id: 'peer', display_name: 'Peer' },
          ],
          latest_activity_at: 1000,
          latest_incoming_message_at: 1000,
          latest_missed_call_at: null,
        },
      ]),
    });

    await refreshConversationListState();

    expect(conversationListState().get('group-1')).toMatchObject({
      conversationId: 'group-1',
      kind: 'group',
      title: 'Project Room',
      latestActivityAt: 1000,
      latestIncomingMessageAt: 1000,
      latestMissedCallAt: 0,
    });
  });

  it('takes seed members but keeps a read marker a broadcast moved past', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    const row = (peerReadAt, latestActivityAt) => ({
      id: 'dm-1',
      kind: 'direct',
      title: null,
      updated_at: 1000,
      members: [
        { user_id: 'me', display_name: 'Me', last_read_at: 0 },
        { user_id: 'peer', display_name: 'Peer', last_read_at: peerReadAt },
      ],
      latest_activity_at: latestActivityAt,
      latest_incoming_message_at: null,
      latest_missed_call_at: null,
    });

    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockResolvedValue([row(100, 1000)]),
    });
    await refreshConversationListState();

    // Live broadcast + a local send, both newer than the next snapshot.
    updateMemberLastReadAt('dm-1', 'peer', 900);
    recordConversationActivity('dm-1', {
      sentAt: 2000,
      category: 'message',
      isOwn: true,
    });

    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockResolvedValue([row(100, 1000)]),
    });
    await refreshConversationListState();

    const seeded = conversationListState().get('dm-1');
    expect(
      seeded.members.find((member) => member.user_id === 'peer'),
    ).toMatchObject({ display_name: 'Peer', last_read_at: 900 });
    expect(seeded.latestActivityAt).toBe(2000);
  });

  it('can subscribe again after being stopped', () => {
    startConversationListSync();
    stopConversationListSync();
    startConversationListSync();

    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(mocks.subscribe).toHaveBeenCalledTimes(2);
  });

  it('surfaces initial seed failure and clears it on retry', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    const timeoutError = new Error('signal timed out');
    let resolveRetry;
    const list = vi
      .fn()
      .mockRejectedValueOnce(timeoutError)
      .mockReturnValueOnce(new Promise((resolve) => (resolveRetry = resolve)));
    vi.mocked(getConversationsClient).mockReturnValue({ list });

    await refreshConversationListState();
    expect(conversationListSeeded()).toBe(false);
    expect(conversationListSeedError()).toBe(timeoutError);

    const retry = refreshConversationListState();
    expect(conversationListSeedError()).toBeNull();

    resolveRetry([]);
    await retry;
    expect(conversationListSeeded()).toBe(true);
    expect(conversationListSeedError()).toBeNull();
  });

  it('keeps the seeded state when a later background refresh fails', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    const list = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('signal timed out'));
    vi.mocked(getConversationsClient).mockReturnValue({ list });

    await refreshConversationListState();
    expect(conversationListSeeded()).toBe(true);

    await refreshConversationListState();
    expect(conversationListSeeded()).toBe(true);
    expect(conversationListSeedError()).toBeNull();
  });

  it('clears seedError on stopConversationListSync', async () => {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockRejectedValueOnce(new Error('timeout')),
    });

    await refreshConversationListState();
    expect(conversationListSeedError()).toBeInstanceOf(Error);

    stopConversationListSync();
    expect(conversationListSeedError()).toBeNull();
  });
});

describe('updateMemberLastReadAt', () => {
  async function seedDirect() {
    vi.mocked(getLoggedInUserId).mockReturnValue('me');
    vi.mocked(getConversationsClient).mockReturnValue({
      list: vi.fn().mockResolvedValue([
        {
          id: 'dm-1',
          kind: 'direct',
          title: null,
          updated_at: 1000,
          members: [
            { user_id: 'me', display_name: 'Me', last_read_at: 0 },
            { user_id: 'peer', display_name: 'Peer', last_read_at: 500 },
          ],
          latest_activity_at: 1000,
          latest_incoming_message_at: null,
          latest_missed_call_at: null,
        },
      ]),
    });
    await refreshConversationListState();
  }

  const peerReadAt = () =>
    conversationListState()
      .get('dm-1')
      ?.members.find((member) => member.user_id === 'peer')?.last_read_at;

  it('advances the peer marker without touching other members', async () => {
    await seedDirect();

    updateMemberLastReadAt('dm-1', 'peer', 900);

    expect(peerReadAt()).toBe(900);
    expect(
      conversationListState()
        .get('dm-1')
        ?.members.find((member) => member.user_id === 'me')?.last_read_at,
    ).toBe(0);
  });

  it('never moves a marker backwards on a replayed event', async () => {
    await seedDirect();

    updateMemberLastReadAt('dm-1', 'peer', 900);
    updateMemberLastReadAt('dm-1', 'peer', 700);

    expect(peerReadAt()).toBe(900);
  });

  it('ignores an unseeded conversation', async () => {
    await seedDirect();

    updateMemberLastReadAt('dm-404', 'peer', 900);

    expect(conversationListState().get('dm-404')).toBeUndefined();
  });
});
