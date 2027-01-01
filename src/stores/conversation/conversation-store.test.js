import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  getLoggedInUserId: vi.fn(),
  getLoggedInUserToken: vi.fn(),
  getLoggedInUserProfile: vi.fn(),
  createMessageSyncRepository: vi.fn(),
  markConversationRead: vi.fn(),
  recordConversationActivity: vi.fn(),
  ensureDirectConversationListed: vi.fn(),
  refreshConversationListState: vi.fn(),
  updateMemberLastReadAt: vi.fn(),
  conversationListState: vi.fn(() => new Map()),
  resolveDirectConversationId: vi.fn(),
  getContactById: vi.fn(),
  cacheContactConversationId: vi.fn(),
  uploadConversationFile: vi.fn(),
  deleteConversationFile: vi.fn(),
  publish: vi.fn(),
  compressImage: vi.fn(),
  compressVideo: vi.fn(),
}));

vi.mock('@auth', () => ({
  getLoggedInUserId: mocks.getLoggedInUserId,
  getLoggedInUserToken: mocks.getLoggedInUserToken,
}));
vi.mock('@realtime', () => ({
  createConversationChannel: vi.fn(),
}));
vi.mock('../user-profile-store', () => ({
  getLoggedInUserProfile: mocks.getLoggedInUserProfile,
}));
vi.mock('./conversation-list-state', () => ({
  markConversationRead: mocks.markConversationRead,
  recordConversationActivity: mocks.recordConversationActivity,
  ensureDirectConversationListed: mocks.ensureDirectConversationListed,
  refreshConversationListState: mocks.refreshConversationListState,
  updateMemberLastReadAt: mocks.updateMemberLastReadAt,
  conversationListState: mocks.conversationListState,
  conversationPeers: (conversation) =>
    conversation.members
      .map((member) => member.user_id)
      .filter((id) => id !== mocks.getLoggedInUserId()),
}));
vi.mock('./conversations-client', () => ({
  getConversationsClient: () => ({}),
  resolveDirectConversationId: mocks.resolveDirectConversationId,
}));
vi.mock('./message-sync.js', () => ({
  createMessageSyncRepository: mocks.createMessageSyncRepository,
}));
vi.mock('../contacts-store.js', () => ({
  getContactById: mocks.getContactById,
  getContactLabel: (contact) => contact?.displayName ?? null,
  cacheContactConversationId: mocks.cacheContactConversationId,
}));
vi.mock('../files-store.js', () => ({
  uploadConversationFile: mocks.uploadConversationFile,
  deleteConversationFile: mocks.deleteConversationFile,
}));
vi.mock('@shared/events/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  publish: mocks.publish,
}));
vi.mock('@lib/media/image-compress.js', () => ({
  compressImage: mocks.compressImage,
}));
vi.mock('@lib/media/video-tools', () => ({
  compressVideo: mocks.compressVideo,
  readVideoDimensions: async () => ({ width: 720, height: 1280 }),
}));

function envelope(overrides) {
  return {
    messageId: 'msg-1',
    conversationId: 'conversation-1',
    senderId: 'user-a',
    sentAt: 1,
    delivery: 'persistent',
    reactions: [],
    payload: { type: 'text', text: 'hello' },
    ...overrides,
  };
}

describe('conversation-store', () => {
  /** Captured per test by the fake repository. */
  let watch;
  let repo;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.uploadConversationFile.mockReset();

    const storage = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key) => storage.get(String(key)) ?? null,
      setItem: (key, value) => storage.set(String(key), String(value)),
      removeItem: (key) => storage.delete(String(key)),
    });

    watch = { emit: null, error: null, unsubscribed: false };
    repo = {
      createMessageId: vi.fn(() => 'reserved-1'),
      loadMessages: vi.fn(() => []),
      watchRecentMessages: vi.fn((conversationId, onMessages, onError) => {
        watch.emit = onMessages;
        watch.error = onError;
        return () => {
          watch.unsubscribed = true;
        };
      }),
      send: vi.fn(() => ({ id: 'reserved-1', sentAt: 10 })),
      markConversationRead: vi.fn(),
      setMyReaction: vi.fn(),
    };
    mocks.createMessageSyncRepository.mockReturnValue(repo);

    mocks.getLoggedInUserId.mockReturnValue('me');
    mocks.getLoggedInUserProfile.mockReturnValue({ displayName: 'Me' });
    mocks.getContactById.mockReturnValue({
      contactId: 'contact-1',
      conversationId: 'conversation-1',
    });
    mocks.conversationListState.mockReturnValue(
      new Map([
        [
          'conversation-1',
          {
            conversationId: 'conversation-1',
            kind: 'direct',
            title: null,
            members: [
              { user_id: 'contact-1', display_name: null, joined_at: 0 },
            ],
            latestActivityAt: 0,
            latestIncomingMessageAt: 0,
            latestMissedCallAt: 0,
          },
        ],
      ]),
    );
  });

  it('persists the selected conversation id for direct opens', async () => {
    const store = await import('./conversation-store.js');

    await expect(
      store.openDirectConversation('contact-1', { displayUI: false }),
    ).resolves.toBe(true);

    expect(store.loadSelectedConversationId()).toBe('conversation-1');
    expect(repo.watchRecentMessages).toHaveBeenCalledWith(
      'conversation-1',
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('persists selections opened by raw conversation id', async () => {
    const store = await import('./conversation-store.js');

    store.openConversation('group-1', { displayUI: true });

    expect(store.loadSelectedConversationId()).toBe('group-1');
    // Unknown id: the list reseeds so kind/members/label fill in.
    expect(mocks.refreshConversationListState).toHaveBeenCalled();
  });

  it('sends the read marker once per advance, not once per watcher batch', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');

    watch.emit([envelope({ messageId: 'msg-1', sentAt: 1 })]);
    store.markActiveConversationRead();
    store.markActiveConversationRead();

    // Every PUT fans a `read` broadcast to the channel, so an unchanged
    // marker must not hit the network.
    expect(repo.markConversationRead).toHaveBeenCalledTimes(1);

    watch.emit([envelope({ messageId: 'msg-2', sentAt: 2 })]);
    store.markActiveConversationRead();

    expect(repo.markConversationRead).toHaveBeenCalledTimes(2);
  });

  it('retries the read marker after a failed request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    repo.markConversationRead.mockRejectedValueOnce(new Error('offline'));
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');

    watch.emit([envelope({ messageId: 'msg-1', sentAt: 1 })]);
    store.markActiveConversationRead();
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());

    store.markActiveConversationRead();

    expect(repo.markConversationRead).toHaveBeenCalledTimes(2);
  });

  it('keeps the newer request marker when an older request fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let failFirst;
    repo.markConversationRead
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => (failFirst = reject)),
      )
      .mockResolvedValue(undefined);
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');

    watch.emit([envelope({ messageId: 'msg-1', sentAt: 1 })]);
    store.markActiveConversationRead();
    watch.emit([envelope({ messageId: 'msg-2', sentAt: 2 })]);
    store.markActiveConversationRead();
    expect(repo.markConversationRead).toHaveBeenCalledTimes(2);

    // The stale failure must not roll back the newer marker, or the next
    // batch re-sends a PUT (and its broadcast) for a marker already stored.
    failFirst(new Error('offline'));
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
    store.markActiveConversationRead();

    expect(repo.markConversationRead).toHaveBeenCalledTimes(2);
  });

  it('merges watcher snapshots in chronological order and maps file envelopes', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');

    watch.emit([
      envelope({ messageId: 'msg-3', sentAt: 3 }),
      envelope({ messageId: 'msg-1', sentAt: 1 }),
      envelope({
        messageId: 'msg-2',
        sentAt: 2,
        payload: {
          type: 'file',
          fileName: 'demo.png',
          mimeType: 'image/png',
          fileSize: 123,
          storage: {
            provider: 'r2',
            bucket: 'hangvidu-files',
            key: 'conversation-files/conversation-1/msg-2',
          },
        },
      }),
      envelope({
        messageId: 'sys-1',
        sentAt: 4,
        payload: {
          type: 'system',
          systemType: 'call.unanswered',
          callerUId: 'user-a',
        },
      }),
    ]);

    const state = store.getConversationState();
    expect(state.history).toBe('ready');
    expect(state.messages.map((msg) => msg.id)).toEqual([
      'msg-1',
      'msg-2',
      'msg-3',
      'sys-1',
    ]);
    expect(state.messages[1].attachment).toMatchObject({
      type: 'file',
      fileName: 'demo.png',
      storage: { provider: 'r2', bucket: 'hangvidu-files' },
    });
    expect(state.messages[3]).toMatchObject({
      type: 'system',
      systemType: 'call.unanswered',
      callerUId: 'user-a',
    });
  });

  it('records classified activity for the latest watcher message', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');

    watch.emit([envelope({ messageId: 'msg-1', sentAt: 5 })]);
    expect(mocks.recordConversationActivity).toHaveBeenLastCalledWith(
      'conversation-1',
      5,
      'message',
    );

    watch.emit([
      envelope({
        messageId: 'own-1',
        senderId: 'me',
        sentAt: 6,
      }),
    ]);
    expect(mocks.recordConversationActivity).toHaveBeenLastCalledWith(
      'conversation-1',
      6,
      'silent',
    );

    watch.emit([
      envelope({
        messageId: 'sys-missed',
        sentAt: 7,
        payload: {
          type: 'system',
          systemType: 'call.unanswered',
          callerUId: 'user-a',
        },
      }),
    ]);
    expect(mocks.recordConversationActivity).toHaveBeenLastCalledWith(
      'conversation-1',
      7,
      'missed_call',
    );

    watch.emit([
      envelope({
        messageId: 'sys-completed',
        sentAt: 8,
        payload: {
          type: 'system',
          systemType: 'call.completed',
          callerUId: 'user-a',
          audioOnly: true,
          durationSeconds: 42,
        },
      }),
    ]);
    expect(mocks.recordConversationActivity).toHaveBeenLastCalledWith(
      'conversation-1',
      8,
      'silent',
    );
  });

  it("applies the user's read marker from another device", async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1', { displayUI: false });
    const onRead = repo.watchRecentMessages.mock.calls[0][3];

    onRead('me', 9);

    expect(mocks.markConversationRead).toHaveBeenCalledWith(
      'conversation-1',
      9,
    );
    expect(mocks.updateMemberLastReadAt).not.toHaveBeenCalled();
  });

  it('evicts old displayed messages as watcher windows advance instead of accumulating history', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    for (let i = 0; i < 100; i++) {
      watch.emit([envelope({ messageId: `msg-${i}`, sentAt: i })]);
    }
    const state = store.getConversationState();
    expect(state.messages.map((msg) => msg.id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `msg-${i + 60}`),
    );
    // A delayed snapshot must not restore old history or evict newer rows.
    watch.emit([envelope({ messageId: 'msg-1', sentAt: 1 })]);
    expect(state.messages).toHaveLength(40);
    expect(state.messages[0].id).toBe('msg-60');
  });

  it('preserves local failed and in-flight sends during eviction and bounds confirmed sends', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      repo.createMessageId
        .mockReturnValueOnce('failed-local')
        .mockReturnValueOnce('pending-local');
      repo.send.mockRejectedValueOnce(new Error('offline'));
      await store.sendMessage({ type: 'text', text: 'failed' });
      let finish;
      repo.send.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const sending = store.sendMessage({ type: 'text', text: 'pending' });
      for (let i = 1; i <= 60; i++)
        watch.emit([envelope({ messageId: `msg-${i}`, sentAt: i })]);
      const state = store.getConversationState();
      expect(state.messages).toHaveLength(42);
      expect(
        state.messages.find((msg) => msg.id === 'failed-local')?.status,
      ).toBe('failed');
      expect(
        state.messages.find((msg) => msg.id === 'pending-local')?.status,
      ).toBe('sending');
      finish({ id: 'pending-local', sentAt: 0 });
      await sending;
      expect(state.messages).toHaveLength(41);
      expect(
        state.messages.filter((msg) => msg.status === 'sent'),
      ).toHaveLength(40);
      expect(
        state.messages.find((msg) => msg.id === 'failed-local')?.status,
      ).toBe('failed');
    } finally {
      clock.mockRestore();
    }
  });

  it('sends the draft under a reserved persistent id and clears it', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    store.setConversationDraft('hello');

    const result = await store.sendMessage();

    expect(result).toBe(true);
    expect(repo.createMessageId).toHaveBeenCalledWith('conversation-1');
    expect(repo.send).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'reserved-1',
        conversationId: 'conversation-1',
        senderId: 'me',
        senderName: 'Me',
        payload: { type: 'text', text: 'hello' },
      }),
    );
    const state = store.getConversationState();
    expect(state.draft).toBe('');
    expect(state.messages.map((msg) => msg.id)).toEqual(['reserved-1']);
    expect(state.messages[0].status).toBe('sent');
    expect(mocks.publish).toHaveBeenCalledWith(
      'evt:conversation:message:sent',
      expect.objectContaining({
        recipientIds: ['contact-1'],
        conversationId: 'conversation-1',
        conversationKind: 'direct',
        messageText: 'hello',
      }),
    );
  });

  it('dedupes the watcher echo against the in-flight optimistic message', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    store.setConversationDraft('hello');

    let resolveSend;
    repo.send.mockReturnValue(
      new Promise((resolve) => {
        resolveSend = resolve;
      }),
    );

    const sending = store.sendMessage();
    // Live echo lands before the send acknowledgement (same reserved id).
    watch.emit([
      envelope({ messageId: 'reserved-1', senderId: 'me', sentAt: 10 }),
    ]);
    resolveSend({ id: 'reserved-1', sentAt: 10 });
    await sending;

    const state = store.getConversationState();
    expect(state.messages.map((msg) => msg.id)).toEqual(['reserved-1']);
    expect(state.messages[0].status).toBe('sent');
  });

  it('applies the server timestamp before trimming a send when the client clock is behind', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    watch.emit(
      Array.from({ length: 40 }, (_, i) =>
        envelope({ messageId: `msg-${i}`, sentAt: i + 1 }),
      ),
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    repo.send.mockResolvedValue({ id: 'reserved-1', sentAt: 41 });
    try {
      expect(
        await store.sendMessage({ type: 'text', text: 'newest send' }),
      ).toBe(true);
      const messages = store.getConversationState().messages;
      expect(messages).toHaveLength(40);
      expect(messages.at(-1)).toMatchObject({
        id: 'reserved-1',
        sentAt: 41,
        status: 'sent',
      });
      expect(messages.some((message) => message.id === 'msg-0')).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('marks the optimistic message failed when the send rejects', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    store.setConversationDraft('hello');
    repo.send.mockRejectedValue(new Error('offline'));

    const result = await store.sendMessage();

    expect(result).toBe(false);
    const state = store.getConversationState();
    expect(state.messages[0].status).toBe('failed');
    expect(mocks.publish).not.toHaveBeenCalledWith(
      'evt:conversation:message:sent',
      expect.anything(),
    );
  });

  it('isolates push notification failures from the send result', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    store.setConversationDraft('hello');
    mocks.publish.mockImplementationOnce(() => {
      throw new Error('push unavailable');
    });

    await expect(store.sendMessage()).resolves.toBe(true);
  });

  it('persists drafts per conversation and restores them on reopen', async () => {
    vi.useFakeTimers();
    try {
      const store = await import('./conversation-store.js');
      await store.openDirectConversation('contact-1');

      store.setConversationDraft('unsent thought');
      vi.advanceTimersByTime(300);

      mocks.getContactById.mockReturnValue({
        contactId: 'contact-2',
        conversationId: 'conversation-2',
      });
      await store.openDirectConversation('contact-2');
      expect(store.getConversationState().draft).toBe('');

      mocks.getContactById.mockReturnValue({
        contactId: 'contact-1',
        conversationId: 'conversation-1',
      });
      await store.openDirectConversation('contact-1');
      expect(store.getConversationState().draft).toBe('unsent thought');
    } finally {
      vi.useRealTimers();
    }
  });

  function deferred() {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it('drops a delayed direct open once a newer selection was made', async () => {
    const store = await import('./conversation-store.js');
    const resolving = deferred();
    mocks.getContactById.mockReturnValue({ contactId: 'contact-2' });
    mocks.resolveDirectConversationId.mockReturnValue(resolving.promise);

    const pending = store.openDirectConversation('contact-2');
    store.openConversation('conversation-1');
    resolving.resolve('conversation-2');
    await expect(pending).resolves.toBe(false);

    expect(store.selection().conversationId).toBe('conversation-1');
    expect(store.getConversationState().conversationId).toBe('conversation-1');
    expect(store.loadSelectedConversationId()).toBe('conversation-1');
  });

  it('drops a delayed direct open that resolves after logout', async () => {
    const store = await import('./conversation-store.js');
    const resolving = deferred();
    mocks.getContactById.mockReturnValue({ contactId: 'contact-2' });
    mocks.resolveDirectConversationId.mockReturnValue(resolving.promise);

    const pending = store.openDirectConversation('contact-2');
    store.resetConversationStore();
    mocks.getLoggedInUserId.mockReturnValue('someone-else');
    resolving.resolve('conversation-2');
    await pending;

    expect(store.selection()).toBeNull();
    expect(mocks.cacheContactConversationId).not.toHaveBeenCalled();
    expect(repo.watchRecentMessages).not.toHaveBeenCalled();
  });

  it('does not select a conversation while logged out', async () => {
    const store = await import('./conversation-store.js');
    mocks.getLoggedInUserId.mockReturnValue(null);

    store.openConversation('conversation-1');

    expect(store.selection()).toBeNull();
  });

  it('keeps a newer send busy when an older send completes after a switch', async () => {
    const store = await import('./conversation-store.js');
    const first = deferred();
    const second = deferred();
    repo.send
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    store.openConversation('conversation-1');
    store.setConversationDraft('one');
    const firstSend = store.sendMessage();
    store.openConversation('conversation-2');
    store.setConversationDraft('two');
    const secondSend = store.sendMessage();

    first.resolve({ id: 'saved-1', sentAt: 10 });
    await firstSend;
    expect(store.getConversationState().sending).toBe(true);

    second.resolve({ id: 'saved-2', sentAt: 11 });
    await secondSend;
    expect(store.getConversationState().sending).toBe(false);
  });

  it('does not send a push for a send that completes after logout', async () => {
    const store = await import('./conversation-store.js');
    const sending = deferred();
    repo.send.mockReturnValue(sending.promise);

    store.openConversation('conversation-1');
    store.setConversationDraft('hello');
    const send = store.sendMessage();
    store.resetConversationStore();
    mocks.getLoggedInUserId.mockReturnValue(null);
    sending.resolve({ id: 'saved-1', sentAt: 10 });

    expect(await send).toBe(true);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(store.getConversationState().messages).toEqual([]);
  });

  it('abandons an upload that finishes after leaving and returning', async () => {
    const store = await import('./conversation-store.js');
    const uploading = deferred();
    mocks.uploadConversationFile.mockReturnValue(uploading.promise);
    mocks.deleteConversationFile.mockResolvedValue(undefined);

    store.openConversation('conversation-1');
    const upload = store.sendFileMessage(
      new File(['x'], 'note.txt', { type: 'text/plain' }),
    );
    await vi.waitFor(() =>
      expect(mocks.uploadConversationFile).toHaveBeenCalled(),
    );
    store.openConversation('conversation-2');
    store.openConversation('conversation-1');
    const storage = { key: 'file-1' };
    uploading.resolve(storage);

    expect(await upload).toBe('skipped');
    expect(repo.send).not.toHaveBeenCalled();
    expect(mocks.deleteConversationFile).toHaveBeenCalledWith(
      'conversation-1',
      storage,
    );
  });

  it('keeps a newer upload busy when an older upload finishes', async () => {
    const store = await import('./conversation-store.js');
    const first = deferred();
    mocks.uploadConversationFile
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(new Promise(() => {}));
    mocks.deleteConversationFile.mockResolvedValue(undefined);
    const file = () => new File(['x'], 'note.txt', { type: 'text/plain' });

    store.openConversation('conversation-1');
    const firstUpload = store.sendFileMessage(file());
    store.openConversation('conversation-2');
    void store.sendFileMessage(file());
    first.resolve({ key: 'file-1' });
    await firstUpload;

    expect(store.getConversationState().preparingFile).toBe(true);
  });

  describe('cancelling a file send', () => {
    const note = () => new File(['x'], 'note.txt', { type: 'text/plain' });

    it('frees the composer, keeps the draft and deletes the finished upload', async () => {
      const store = await import('./conversation-store.js');
      const uploading = deferred();
      mocks.uploadConversationFile.mockReturnValue(uploading.promise);
      mocks.deleteConversationFile.mockResolvedValue(undefined);
      store.openConversation('conversation-1');
      store.setConversationDraft('caption');

      const upload = store.sendFileMessage(note());
      await vi.waitFor(() =>
        expect(mocks.uploadConversationFile).toHaveBeenCalled(),
      );
      store.cancelFileSend();
      expect(store.getConversationState().preparingFile).toBe(false);
      uploading.resolve({ key: 'file-1' });

      expect(await upload).toBe('skipped');
      expect(mocks.deleteConversationFile).toHaveBeenCalledWith(
        'conversation-1',
        { key: 'file-1' },
      );
      expect(repo.send).not.toHaveBeenCalled();
      expect(store.getConversationState().draft).toBe('caption');
    });

    it('uploads the next file only after the cancelled upload settles', async () => {
      const store = await import('./conversation-store.js');
      const first = deferred();
      mocks.deleteConversationFile.mockResolvedValue(undefined);
      mocks.uploadConversationFile
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ key: 'file-2' });
      store.openConversation('conversation-1');

      const cancelled = store.sendFileMessage(note());
      await vi.waitFor(() =>
        expect(mocks.uploadConversationFile).toHaveBeenCalledTimes(1),
      );
      store.cancelFileSend();
      const next = store.sendFileMessage(note());
      await Promise.resolve();
      expect(mocks.uploadConversationFile).toHaveBeenCalledTimes(1);
      first.resolve({ key: 'file-1' });

      expect(await cancelled).toBe('skipped');
      expect(await next).toBe('sent');
    });

    it('cannot cancel once the message is being sent', async () => {
      const store = await import('./conversation-store.js');
      const sending = deferred();
      mocks.uploadConversationFile.mockResolvedValue({ key: 'file-1' });
      repo.send.mockReturnValue(sending.promise);
      store.openConversation('conversation-1');

      const upload = store.sendFileMessage(note());
      await vi.waitFor(() => expect(repo.send).toHaveBeenCalled());
      store.cancelFileSend();
      sending.resolve({ id: 'saved-1', sentAt: 10 });

      expect(await upload).toBe('sent');
      expect(mocks.deleteConversationFile).not.toHaveBeenCalled();
    });
  });

  it('tells a failed message apart from a failed upload', async () => {
    const store = await import('./conversation-store.js');
    const note = new File(['x'], 'note.txt', { type: 'text/plain' });
    mocks.deleteConversationFile.mockResolvedValue(undefined);
    store.openConversation('conversation-1');

    mocks.uploadConversationFile.mockRejectedValueOnce(new Error('offline'));
    expect(await store.sendFileMessage(note)).toBe('failed');

    mocks.uploadConversationFile.mockResolvedValueOnce({ key: 'file-1' });
    repo.send.mockRejectedValueOnce(new Error('offline'));
    expect(await store.sendFileMessage(note)).toBe('message-failed');
    expect(store.getConversationState().messages[0].status).toBe('failed');
  });

  describe('video attachments', () => {
    const MB = 1024 * 1024;
    const video = (bytes) =>
      new File([new Uint8Array(bytes)], 'clip.mov', {
        type: 'video/quicktime',
      });

    beforeEach(() => {
      mocks.uploadConversationFile.mockResolvedValue({ key: 'file-1' });
    });

    it('sends the compressed video and reports progress', async () => {
      const store = await import('./conversation-store.js');
      const compressing = deferred();
      mocks.compressVideo.mockReturnValue(compressing.promise);
      const compressed = new File(['x'], 'clip.mp4', { type: 'video/mp4' });

      store.openConversation('conversation-1');
      const upload = store.sendFileMessage(video(21 * MB));
      await vi.waitFor(() => expect(mocks.compressVideo).toHaveBeenCalled());
      mocks.compressVideo.mock.calls[0][1].onProgress(0.5);
      expect(store.getConversationState().compressionProgress).toBe(0.5);
      compressing.resolve(compressed);

      expect(await upload).toBe('sent');
      expect(store.getConversationState().compressionProgress).toBeNull();
      expect(mocks.uploadConversationFile).toHaveBeenCalledWith(
        'conversation-1',
        compressed,
      );
      expect(repo.send.mock.calls[0][0].payload).toMatchObject({
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        width: 720,
        height: 1280,
      });
    });

    it('sends small videos without compressing them', async () => {
      const store = await import('./conversation-store.js');
      store.openConversation('conversation-1');

      expect(await store.sendFileMessage(video(5 * MB))).toBe('sent');
      expect(mocks.compressVideo).not.toHaveBeenCalled();
    });

    it('applies the size limit to the original when compression is not possible', async () => {
      const store = await import('./conversation-store.js');
      mocks.compressVideo.mockResolvedValue(null);
      store.openConversation('conversation-1');
      const original = video(6 * MB);

      expect(await store.sendFileMessage(original)).toBe('sent');
      expect(mocks.uploadConversationFile).toHaveBeenCalledWith(
        'conversation-1',
        original,
      );
      expect(await store.sendFileMessage(video(21 * MB))).toBe('too-large');
      expect(mocks.uploadConversationFile).toHaveBeenCalledTimes(1);
    });

    it('stops compressing and uploads nothing after leaving the conversation', async () => {
      const store = await import('./conversation-store.js');
      const compressing = deferred();
      mocks.compressVideo.mockReturnValue(compressing.promise);

      store.openConversation('conversation-1');
      const upload = store.sendFileMessage(video(6 * MB));
      await vi.waitFor(() => expect(mocks.compressVideo).toHaveBeenCalled());
      const { signal, onProgress } = mocks.compressVideo.mock.calls[0][1];
      store.openConversation('conversation-2');
      expect(signal.aborted).toBe(true);
      onProgress(0.9);
      expect(store.getConversationState().compressionProgress).toBeNull();
      compressing.resolve(null);

      expect(await upload).toBe('skipped');
      expect(mocks.uploadConversationFile).not.toHaveBeenCalled();
    });
  });

  it('clears historyError when a subsequent snapshot recovers after an initial load error', async () => {
    const store = await import('./conversation-store.js');
    store.openConversation('conversation-1');

    watch.error(new TypeError('Failed to fetch'));
    expect(store.getConversationState().history).toBe('error');
    expect(store.getConversationState().historyError).toBeInstanceOf(TypeError);

    watch.emit([envelope({ messageId: 'msg-1', sentAt: 1 })]);
    expect(store.getConversationState().history).toBe('ready');
    expect(store.getConversationState().historyError).toBeNull();
    expect(store.getConversationState().messages).toHaveLength(1);
  });

  it('retryLoadMessages resets error state and restarts the active watch without cancelling an in-flight upload', async () => {
    const store = await import('./conversation-store.js');
    const uploading = deferred();
    mocks.uploadConversationFile.mockReturnValue(uploading.promise);
    mocks.deleteConversationFile.mockResolvedValue(undefined);

    store.openConversation('conversation-1');
    watch.error(new TypeError('Failed to fetch'));

    const upload = store.sendFileMessage(
      new File(['x'], 'note.txt', { type: 'text/plain' }),
    );
    store.retryLoadMessages();

    expect(watch.unsubscribed).toBe(true);
    expect(repo.watchRecentMessages).toHaveBeenCalledTimes(2);
    expect(store.getConversationState().history).toBe('loading');
    expect(store.getConversationState().historyError).toBeNull();

    const storage = { key: 'file-1' };
    uploading.resolve(storage);
    expect(await upload).toBe('sent');
    expect(mocks.deleteConversationFile).not.toHaveBeenCalled();
    expect(repo.send).toHaveBeenCalledTimes(1);
  });

  it('reset stops the watch and clears all conversation state', async () => {
    const store = await import('./conversation-store.js');
    await store.openDirectConversation('contact-1');
    watch.emit([envelope()]);

    store.resetConversationStore();

    expect(watch.unsubscribed).toBe(true);
    expect(store.selection()).toBeNull();
    const state = store.getConversationState();
    expect(state.conversationId).toBeNull();
    expect(state.messages).toEqual([]);
    expect(state.history).toBe('idle');
  });
});
