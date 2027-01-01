import { createSignal } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { compressImage } from '@lib/media/image-compress.js';
import { getHangViduApiBaseUrl } from '@infra/hangvidu-api-url';

import { getLoggedInUserId, getLoggedInUserToken } from '@auth';
import { createConversationChannel } from '@realtime';

import { getLoggedInUserProfile } from '../user-profile-store.js';
import {
  conversationListState,
  conversationPeers,
  ensureDirectConversationListed,
  markConversationRead,
  recordConversationActivity,
  refreshConversationListState,
  updateMemberLastReadAt,
  type Conversation,
} from './conversation-list-state.js';
import {
  getConversationsClient,
  resolveDirectConversationId,
} from './conversations-client.js';
import {
  cacheContactConversationId,
  getContactById,
  getContactLabel,
} from '../contacts-store.js';
import {
  deleteConversationFile,
  uploadConversationFile,
} from '../files-store.js';

import { publish } from '@shared/events/index.js';

import {
  recentLiveMessages,
  sortMessagesBySentAt,
} from './message-ordering.js';
import {
  clearLocalDraft,
  loadLocalDraft,
  saveLocalDraft,
} from './draft-persistence.js';
import {
  IMAGE_COMPRESSION_THRESHOLD_BYTES,
  MAX_R2_FILE_UPLOAD_BYTES,
  VIDEO_COMPRESSION_THRESHOLD_BYTES,
  attachmentFileName,
  isImageFile,
  isVideoFile,
  readImageDimensions,
} from './attachments.js';
import type {
  ChatMessage,
  IncomingMessage,
  MessageRepository,
} from './types.js';
import {
  classifyMessageActivity,
  type CallCompletedMetadata,
  type SystemMessageType,
} from '../../../shared/conversation-channel/protocol';
import type {
  ConversationId,
  FileMessagePayload,
  TextMessagePayload,
  UserId,
} from './types.js';
import type { ReactionChange } from '@lib/reactions/solid/solid.js';

import {
  createMessageSyncRepository,
  type MessageSyncClient,
} from './message-sync.js';

// Composes storage history + realtime live-push, both authenticated with the
// logged-in user's token.
function createMessageRepositoryFromEnv(): MessageRepository {
  const http = getConversationsClient();
  const baseUrl = getHangViduApiBaseUrl();

  const client: MessageSyncClient = {
    loadMessages: (conversationId) => http.loadMessages(conversationId),
    sendMessage: (conversationId, input) =>
      http.sendMessage(conversationId, input),
    setMyReaction: (conversationId, messageId, reactionKey) =>
      http.setMyReaction(conversationId, messageId, reactionKey),
    markRead: async (conversationId) => {
      await http.markRead(conversationId);
    },
    getUserId: getLoggedInUserId,
    subscribe: (conversationId, onEvent) => {
      const channel = createConversationChannel({
        baseUrl,
        conversationId,
        getToken: getLoggedInUserToken,
      });
      const off = channel.onEvent(onEvent);
      return () => {
        off();
        channel.close();
      };
    },
  };

  return createMessageSyncRepository(client);
}

type ConversationSelection = {
  conversationId: ConversationId;
  displayUI: boolean;
};

type HistoryStatus = 'idle' | 'loading' | 'ready' | 'error';

type ConversationState = {
  conversationId: ConversationId | null;
  myUserId: UserId | null;
  draft: string;
  messages: ChatMessage[];
  sending: boolean;
  preparingFile: boolean;
  /** 0 to 1 while a video is being compressed, otherwise null. */
  compressionProgress: number | null;
  history: HistoryStatus;
  historyError: unknown;
};

const initial: ConversationState = {
  conversationId: null,
  myUserId: null,
  draft: '',
  messages: [],
  sending: false,
  preparingFile: false,
  compressionProgress: null,
  history: 'idle',
  historyError: null,
};

const [state, setState] = createStore<ConversationState>({ ...initial });

const [selection, setSelection] = createSignal<ConversationSelection | null>(
  null,
);
export { selection };

/**
 * Reactive: the selected conversation's list record (kind, members, title),
 * or null while it hasn't landed in conversation-list-state yet.
 */
export function selectedConversation(): Conversation | null {
  const sel = selection();
  return sel ? (conversationListState().get(sel.conversationId) ?? null) : null;
}

// Read markers the server has already accepted, per conversation. Guards the
// PUT in markActiveConversationRead; cleared on logout with the rest of the
// login-scoped state.
const sentReadMarkers = new Map<ConversationId, number>();

const [latestReadCandidate, setLatestReadCandidate] = createSignal<{
  conversationId: ConversationId;
  myUserId: UserId;
  sentAt: number;
} | null>(null);

let repository: MessageRepository | null = null;
function getRepo(): MessageRepository {
  return (repository ??= createMessageRepositoryFromEnv());
}

export function getConversationState() {
  return state;
}

const STORAGE_PREFIX = 'hangvidu:conversations:selected';

function getLocalStorage(): Storage | null {
  return typeof globalThis.localStorage === 'undefined'
    ? null
    : globalThis.localStorage;
}

function storageKey(userId: string) {
  return `${STORAGE_PREFIX}:${encodeURIComponent(userId)}`;
}

function saveSelectedConversationId(conversationId: string | null): void {
  try {
    const userId = getLoggedInUserId();
    const storage = getLocalStorage();
    if (!userId || !storage) return;

    const key = storageKey(userId);
    if (conversationId) storage.setItem(key, conversationId);
    else storage.removeItem(key);
  } catch {
    // Selection persistence is best-effort; in-memory state remains canonical.
  }
}

export function loadSelectedConversationId(): string | null {
  try {
    const userId = getLoggedInUserId();
    const storage = getLocalStorage();
    if (!userId || !storage) return null;

    return storage.getItem(storageKey(userId))?.trim() || null;
  } catch {
    return null;
  }
}

const DRAFT_SAVE_DELAY_MS = 250;

let draftSaveTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDraft:
  | { userId: UserId; conversationId: ConversationId; text: string }
  | undefined;

function clearDraftSaveTimer() {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = undefined;
  }
}

function flushDraftSave() {
  clearDraftSaveTimer();
  if (!pendingDraft) return;

  saveLocalDraft(
    pendingDraft.userId,
    pendingDraft.conversationId,
    pendingDraft.text,
  );
  pendingDraft = undefined;
}

export function setConversationDraft(text: string) {
  setState('draft', text);

  const { conversationId, myUserId } = state;
  if (!conversationId || !myUserId) return;

  clearDraftSaveTimer();
  pendingDraft = { userId: myUserId, conversationId, text };
  draftSaveTimer = setTimeout(flushDraftSave, DRAFT_SAVE_DELAY_MS);
}

function clearPersistedDraft() {
  const { conversationId, myUserId } = state;
  if (!conversationId || !myUserId || !state.draft.trim()) return;

  clearDraftSaveTimer();
  pendingDraft = undefined;
  clearLocalDraft(myUserId, conversationId);
}

function isChatMessage(message: ChatMessage | null): message is ChatMessage {
  return Boolean(message);
}

function fileAttachment(payload: FileMessagePayload) {
  return {
    type: 'file' as const,
    fileName: payload.fileName,
    mimeType: payload.mimeType,
    fileSize: payload.fileSize,
    width: payload.width,
    height: payload.height,
    storage: payload.storage,
  };
}

function envelopeToChatMessage(message: IncomingMessage): ChatMessage | null {
  if (message.payload.type === 'system') {
    const base = {
      type: 'system' as const,
      id: message.messageId,
      conversationId: message.conversationId,
      senderId: message.senderId,
      callerUId: message.payload.callerUId,
      sentAt: message.sentAt,
      status: 'sent' as const,
      reactions: [],
    };
    return message.payload.systemType === 'call.completed'
      ? {
          ...base,
          systemType: 'call.completed',
          audioOnly: message.payload.audioOnly,
          durationSeconds: message.payload.durationSeconds,
        }
      : { ...base, systemType: message.payload.systemType };
  }

  const text =
    message.payload.type === 'text'
      ? message.payload.text
      : (message.payload.text ?? '');
  const attachment =
    message.payload.type === 'file'
      ? fileAttachment(message.payload)
      : undefined;

  return {
    type: 'user',
    id: message.messageId,
    conversationId: message.conversationId,
    senderId: message.senderId,
    text,
    attachment,
    sentAt: message.sentAt,
    status: 'sent',
    reactions: message.reactions ?? [],
  };
}

function mergeLoadedMessages(messages: ChatMessage[]) {
  const byId = new Map(state.messages.map((msg) => [msg.id, msg]));
  for (const msg of messages) {
    byId.set(msg.id, msg);
  }
  // Reconcile keyed by id so unchanged messages keep their store identity —
  // otherwise every snapshot rebuilds the whole <For> list (and remounts
  // every <img>, collapsing scroll layout).
  setState(
    'messages',
    reconcile(recentLiveMessages([...byId.values()]), { key: 'id' }),
  );
}

function addOptimisticMessage(msg: ChatMessage) {
  setState('messages', (msgs) => recentLiveMessages([...msgs, msg]));
}

export async function recordSystemMessage(
  conversationId: ConversationId,
  systemType: SystemMessageType,
  messageId: string = crypto.randomUUID(),
  metadata?: CallCompletedMetadata,
): Promise<void> {
  const message = await getConversationsClient().recordCallSystemMessage(
    conversationId,
    {
      messageId,
      systemType,
      metadata,
    },
  );
  // Call events are always recorded by the caller, so this is the user's own.
  recordConversationActivity(conversationId, message.sentAt, 'silent');
}

function markSent(tempId: string, realId: string, sentAt: number) {
  setState('messages', (msgs) => {
    const realMessageAlreadyArrived =
      tempId !== realId && msgs.some((msg) => msg.id === realId);

    return recentLiveMessages(
      msgs.flatMap((msg) => {
        if (msg.id === tempId) {
          return realMessageAlreadyArrived
            ? []
            : [{ ...msg, id: realId, sentAt, status: 'sent' as const }];
        }
        if (msg.id === realId)
          return [{ ...msg, sentAt, status: 'sent' as const }];
        return [msg];
      }),
    );
  });
}

function markFailed(tempId: string) {
  setState('messages', (m) => m.id === tempId, 'status', 'failed');
}

let stopWatch: (() => void) | undefined;

// Ownership of async work. `activation` identifies one stay in one conversation
// under one login: every open, switch, and logout starts a new one, so leaving
// and returning to the same conversation does not revive earlier work. Sends
// and uploads capture it and stop touching store state once it has moved on.
// The server write itself is not cancelled: a message that was already
// submitted still lands and arrives through the watcher.
// `openRequest` identifies the latest request to change the selection, so a
// slow openDirectConversation() cannot override whatever was asked for after it.
let activation = 0;
/** The current file send. Aborted by cancelling it or ending the activation. */
let fileSend: AbortController | undefined;
let openRequest = 0;

function startWatch(
  conversationId: ConversationId,
  myUserId: UserId,
  displayUI: boolean,
) {
  let disposed = false;
  let cleanup: (() => void) | undefined;

  // Capture the DM peer now: a concurrent reseed drops server-unknown
  // conversations from the list, which is exactly the stale-id case the
  // 404 retry below needs the contact for.
  const conversation = conversationListState().get(conversationId);
  const retryContactId =
    conversation?.kind === 'direct'
      ? conversationPeers(conversation)[0]
      : undefined;

  const result = getRepo().watchRecentMessages(
    conversationId,
    (messages) => {
      if (disposed || conversationId !== state.conversationId) return;

      const loadedMessages = sortMessagesBySentAt(
        messages.map(envelopeToChatMessage).filter(isChatMessage),
      );
      mergeLoadedMessages(loadedMessages);
      setState({ history: 'ready', historyError: null });

      const latest = loadedMessages.at(-1);
      if (latest) {
        // Only persisted watcher messages carry authoritative server time.
        setLatestReadCandidate({
          conversationId,
          myUserId,
          sentAt: latest.sentAt,
        });
        // Keep the list row ordered for the open conversation; covers the
        // user's own send, which is never echoed over the mailbox.
        const systemType = latest.type === 'system' ? latest.systemType : null;
        recordConversationActivity(
          conversationId,
          latest.sentAt,
          latest.senderId === myUserId
            ? 'silent'
            : classifyMessageActivity(systemType),
        );
      }
    },
    (error) => {
      if (disposed || conversationId !== state.conversationId) return;
      // Stale cached conversationId (env switch, deleted conversation):
      // resolve-or-create will replace the cached id on retry.
      if ((error as { status?: number })?.status === 404 && retryContactId) {
        void openDirectConversation(retryContactId, {
          displayUI,
          forceResolve: true,
        });
        return;
      }
      setState({ history: 'error', historyError: error });
    },
    (userId, lastReadAt) => {
      if (disposed || conversationId !== state.conversationId) return;
      if (userId === myUserId) {
        // Read on another of the user's devices: clear this one's badges too.
        markConversationRead(conversationId, lastReadAt);
        return;
      }
      updateMemberLastReadAt(conversationId, userId, lastReadAt);
    },
  );

  if (typeof result === 'function') {
    cleanup = result;
  } else {
    void result
      .then((unsub) => {
        if (disposed) unsub();
        else cleanup = unsub;
      })
      .catch((error) => {
        if (disposed || conversationId !== state.conversationId) return;
        setState({ history: 'error', historyError: error });
      });
  }

  stopWatch = () => {
    disposed = true;
    cleanup?.();
    stopWatch = undefined;
  };
}

function activate(next: ConversationSelection | null) {
  activation++;
  fileSend?.abort();
  openRequest++;
  flushDraftSave();
  stopWatch?.();
  sentReadMarkers.clear();
  setLatestReadCandidate(null);

  const myUserId = getLoggedInUserId() as UserId | null;
  if (!next || !myUserId) {
    setSelection(null);
    setState({ ...initial });
    return;
  }

  setSelection(next);
  setState({
    conversationId: next.conversationId,
    myUserId,
    draft: loadLocalDraft(myUserId, next.conversationId),
    messages: [],
    sending: false,
    preparingFile: false,
    compressionProgress: null,
    history: 'loading',
    historyError: null,
  });
  startWatch(next.conversationId, myUserId, next.displayUI);
}

export function openConversation(
  conversationId: ConversationId,
  opts?: { displayUI?: boolean },
): void {
  saveSelectedConversationId(conversationId);
  // Deep links / push nav can open an id the seed hasn't delivered yet;
  // reseed so kind/members/label fill in.
  if (!conversationListState().get(conversationId)?.kind) {
    void refreshConversationListState();
  }
  activate({ conversationId, displayUI: opts?.displayUI ?? true });
}

/** Re-run the active conversation's history load after a failure. */
export function retryLoadMessages(): void {
  const sel = selection();
  const { conversationId, myUserId } = state;
  if (
    !sel ||
    !conversationId ||
    !myUserId ||
    sel.conversationId !== conversationId
  )
    return;
  stopWatch?.();
  setState({ history: 'loading', historyError: null });
  startWatch(conversationId, myUserId, sel.displayUI);
}

/**
 * Open a contact's DM conversation. This is the single place the messaging
 * open flow learns the id, so callers pass a contactId and never handle
 * conversation ids directly.
 *
 * The conversationId is normally already on the contact record (minted at
 * invite-accept time); resolveDirectConversationId() is only a fallback for
 * contacts saved before that existed. Returns whether the conversation opened.
 */
export async function openDirectConversation(
  contactId: string,
  opts?: { displayUI?: boolean; forceResolve?: boolean },
): Promise<boolean> {
  const request = ++openRequest;
  const contact = getContactById(contactId);
  let conversationId: string | null = contact?.conversationId ?? null;

  if (!conversationId || opts?.forceResolve) {
    try {
      // Network + auth call; can reject. Callers fire-and-forget, so catch
      // here to keep failures on the warn-and-return path instead of an
      // unhandled rejection.
      conversationId = await resolveDirectConversationId(contactId);
      if (request !== openRequest) return false;
      void cacheContactConversationId(contactId, conversationId);
    } catch (error) {
      console.warn('[conversation] failed to resolve conversation id', {
        contactId,
        error,
      });
      if (request !== openRequest) return false;
    }
  }

  if (!conversationId) {
    console.warn('[conversation] could not resolve conversation id', {
      contactId,
    });
    return false;
  }

  ensureDirectConversationListed(conversationId, {
    user_id: contactId,
    display_name: contact ? getContactLabel(contact) : null,
    joined_at: 0,
    last_read_at: 0,
  });
  openConversation(conversationId, { displayUI: opts?.displayUI });
  return selection()?.conversationId === conversationId;
}

/** Release the active conversation and all its state. Called on logout. */
export function resetConversationStore(): void {
  activate(null);
}

type SendPayload = TextMessagePayload | FileMessagePayload;

export async function sendMessage(
  payloadOverride?: SendPayload,
): Promise<boolean> {
  const { conversationId, myUserId, draft } = state;
  const text = draft.trim();
  const payload: SendPayload =
    payloadOverride?.type === 'file'
      ? {
          ...payloadOverride,
          text: payloadOverride.text?.trim() || text || undefined,
        }
      : payloadOverride?.type === 'text'
        ? {
            ...payloadOverride,
            text: payloadOverride.text.trim(),
          }
        : { type: 'text', text };
  if (!conversationId || !myUserId) return false;
  if (payload.type === 'text' && !payload.text.trim()) return false;

  clearPersistedDraft();

  const owner = activation;
  const repo = getRepo();
  const tempId = repo.createMessageId(conversationId);
  const sentAt = Date.now();
  const senderName = getLoggedInUserProfile()?.displayName ?? undefined;
  const optimisticText =
    payload.type === 'text' ? payload.text : (payload.text ?? '');
  const attachment =
    payload.type === 'file' ? fileAttachment(payload) : undefined;

  addOptimisticMessage({
    type: 'user',
    id: tempId,
    conversationId,
    text: optimisticText,
    attachment,
    senderId: myUserId,
    sentAt,
    status: 'sending',
    reactions: [],
  });
  setState({ draft: '', sending: true });

  const conversation = conversationListState().get(conversationId);
  const recipientIds = conversation
    ? (conversationPeers(conversation) as UserId[])
    : [];
  const conversationKind = conversation?.kind ?? undefined;

  let sent = false;
  try {
    const saved = await repo.send({
      messageId: tempId,
      conversationId,
      senderId: myUserId,
      senderName,
      sentAt,
      delivery: 'persistent',
      payload,
    });
    markSent(tempId, saved.id, saved.sentAt);
    sent = true;
  } catch {
    markFailed(tempId);
  } finally {
    if (owner === activation) setState('sending', false);
  }

  if (!sent) return false;
  // The push is sent with the current login's credentials; skip it once the
  // sender has logged out or switched account.
  if (recipientIds.length > 0 && getLoggedInUserId() === myUserId) {
    const messageText =
      payload.type === 'text' ? payload.text : payload.text || 'Sent a file';
    try {
      publish('evt:conversation:message:sent', {
        recipientIds,
        conversationId,
        conversationKind,
        senderId: myUserId,
        senderName,
        messageText,
      });
    } catch (error) {
      console.warn('[conversation] failed to enqueue message push', error);
    }
  }
  return true;
}

export type SendFileResult =
  | 'sent'
  | 'failed'
  /** The failed message is shown in the conversation. */
  | 'message-failed'
  | 'empty-file'
  | 'too-large'
  | 'skipped';

/**
 * Compress (images and videos), upload to R2, then send a file message with
 * the current draft as caption. Returns an outcome for the view to surface;
 * orphaned uploads are cleaned up best-effort on failure.
 */
export async function sendFileMessage(file: File): Promise<SendFileResult> {
  if (state.sending || state.preparingFile) return 'skipped';
  if (file.size === 0) return 'empty-file';

  const conversationId = state.conversationId;
  if (!conversationId) return 'skipped';

  let uploadedStorage:
    | Awaited<ReturnType<typeof uploadConversationFile>>
    | undefined;
  function cleanupUploadedFile() {
    if (!uploadedStorage) return;
    void deleteConversationFile(conversationId!, uploadedStorage).catch(
      (error) => {
        console.warn('[conversation] failed to clean up orphaned file', {
          conversationId,
          key: uploadedStorage?.key,
          error,
        });
      },
    );
  }

  fileSend = new AbortController();
  const { signal } = fileSend;
  setState('preparingFile', true);
  try {
    let attachmentFile = file;
    const shouldReadImageMetadata = isImageFile(file);
    if (
      shouldReadImageMetadata &&
      file.size > IMAGE_COMPRESSION_THRESHOLD_BYTES
    ) {
      const compressed = await compressImage(file, {
        maxBytes: IMAGE_COMPRESSION_THRESHOLD_BYTES,
      });
      if (compressed) attachmentFile = compressed;
    } else if (
      isVideoFile(file) &&
      file.size > VIDEO_COMPRESSION_THRESHOLD_BYTES
    ) {
      attachmentFile = await compressVideoOrOriginal(file, signal);
    }
    if (signal.aborted) return 'skipped';

    if (attachmentFile.size > MAX_R2_FILE_UPLOAD_BYTES) return 'too-large';

    const dimensions = shouldReadImageMetadata
      ? await readImageDimensions(attachmentFile)
      : isVideoFile(file)
        ? await readVideoDimensions(attachmentFile)
        : undefined;
    uploadedStorage = await uploadInTurn(
      conversationId,
      attachmentFile,
      signal,
    );
    if (signal.aborted || !uploadedStorage) {
      cleanupUploadedFile();
      return 'skipped';
    }

    const sent = await sendMessage({
      type: 'file',
      fileName: attachmentFileName(attachmentFile),
      mimeType: attachmentFile.type || file.type || 'application/octet-stream',
      fileSize: attachmentFile.size,
      width: dimensions?.width,
      height: dimensions?.height,
      storage: uploadedStorage,
    });
    if (!sent) {
      cleanupUploadedFile();
      return signal.aborted ? 'skipped' : 'message-failed';
    }
    return 'sent';
  } catch (error) {
    cleanupUploadedFile();
    if (signal.aborted) return 'skipped';
    console.warn('[conversation] failed to send file attachment', error);
    return 'failed';
  } finally {
    if (!signal.aborted) setState('preparingFile', false);
  }
}

/** Cancel the file being prepared or uploaded, until its message is sent. */
export function cancelFileSend(): void {
  if (!state.preparingFile || state.sending) return;
  fileSend?.abort();
  setState({ preparingFile: false, compressionProgress: null });
}

let lastUpload: Promise<unknown> = Promise.resolve();

/**
 * Upload after any earlier upload has settled. An abandoned upload runs to the
 * end so its stored file can be deleted, and the Worker rejects a second one
 * meanwhile.
 */
async function uploadInTurn(
  conversationId: ConversationId,
  file: File,
  signal: AbortSignal,
) {
  const upload = lastUpload.then(() =>
    signal.aborted ? undefined : uploadConversationFile(conversationId, file),
  );
  lastUpload = upload.catch(() => {});
  return upload;
}

async function readVideoDimensions(file: File) {
  try {
    const video = await import('@lib/media/video-tools');
    return await video.readVideoDimensions(file);
  } catch {
    return null;
  }
}

async function compressVideoOrOriginal(file: File, signal: AbortSignal) {
  try {
    const { compressVideo } = await import('@lib/media/video-tools');
    const compressed = await compressVideo(file, {
      maxBytes: MAX_R2_FILE_UPLOAD_BYTES,
      signal,
      onProgress: (progress) => {
        if (!signal.aborted) setState('compressionProgress', progress);
      },
    });
    return compressed ?? file;
  } catch (error) {
    // The chunk may be unavailable, e.g. after a deploy.
    console.warn('[conversation] failed to load video compression', error);
    return file;
  } finally {
    if (!signal.aborted) setState('compressionProgress', null);
  }
}

export function persistMyReaction(change: ReactionChange): void {
  const conversationId = state.conversationId;
  if (!conversationId) return;
  void Promise.resolve(
    getRepo().setMyReaction(
      conversationId,
      change.messageId,
      change.reactionKey,
    ),
  ).catch((error) => {
    console.warn('[conversation] failed to persist reaction', error);
  });
}

/**
 * Mark the active conversation read up to the latest watcher-delivered
 * message. Reads the candidate + active id reactively, so a view effect that
 * calls this re-runs as new messages land. The view gates on its own
 * visibility: an incoming message must not clear the unread badge while the
 * user is looking at the contacts list.
 */
export function markActiveConversationRead(): void {
  const candidate = latestReadCandidate();
  if (!candidate || candidate.conversationId !== state.conversationId) return;

  markConversationRead(candidate.conversationId, candidate.sentAt);

  // The caller re-runs on every watcher batch, including our own sends, so the
  // marker often hasn't moved. Skip the PUT then: each one also fans a `read`
  // broadcast to every connected member. Recorded before the request so a
  // second batch can't double-send; dropped on failure so the next one retries.
  const conversationId = candidate.conversationId;
  if (candidate.sentAt <= (sentReadMarkers.get(conversationId) ?? 0)) return;
  sentReadMarkers.set(conversationId, candidate.sentAt);

  void Promise.resolve(
    getRepo().markConversationRead(conversationId, candidate.myUserId),
  ).catch((error) => {
    // Roll back only our own marker. A newer request may already have
    // recorded a higher one, and clearing that would re-send it. The
    // timestamp is token enough: the guard above only lets strictly
    // increasing values through, so two in-flight requests never match.
    if (sentReadMarkers.get(conversationId) === candidate.sentAt) {
      sentReadMarkers.delete(conversationId);
    }
    console.warn('[conversation] failed to mark conversation read', {
      conversationId,
      error,
    });
  });
}
