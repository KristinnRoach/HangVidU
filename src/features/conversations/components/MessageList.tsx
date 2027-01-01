import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from 'solid-js';
import { CircleAlert, Download } from 'lucide-solid';
import { useI18n } from '@shared/i18n';
import { useP2PContext } from '@shared/p2p-context.js';
// eslint-disable-next-line no-unused-vars -- consumed by the Solid `use:reactions` directive
import { reactions } from '@lib/reactions/solid/solid.js';
import Button from '@components/Button';
import Dialog from '@components/dialogs/Dialog';
import { Spinner } from '@components/Spinner';
import { downloadUrl } from '@lib/utils/download-url.js';
import { detectDoubleClick } from '@shared/utils/ui-utils/detectDoubleClick.js';

import {
  displayAttachmentFileName,
  formatFileSize,
  isImageAttachment,
  isVideoAttachment,
} from '@stores/conversation/attachments';
import {
  getConversationState,
  persistMyReaction,
  selectedConversation,
} from '@stores/conversation/conversation-store';
import type {
  ChatMessage,
  MessageAttachment,
  SystemChatMessage,
  UserChatMessage,
} from '@stores/conversation/types.js';
import { createConversationFileObjectUrl } from '@stores/files-store';
import { getLoggedInUserProfile } from '@stores/user-profile-store';

import {
  attachmentPreviewKey,
  createAttachmentPreviews,
} from '../attachment-previews';

import { linkifyText } from '../utils/linkifyText';
import {
  formatTimestamp,
  TIMESTAMP_THRESHOLD_MS,
} from '../utils/format-timestamp.js';

import { VideoAttachment } from './VideoAttachment';

import { StartCallButton } from '@features/call';
import { classifyMessageActivity } from '../../../../shared/conversation-channel/protocol';

import styles from './ConversationPanel.module.css';

/**
 * The scrollable message history for the active conversation. Mounted only
 * while a loaded conversation has messages, so scroll position and attachment
 * object URLs reset naturally on conversation switch.
 */
export function MessageList() {
  const state = getConversationState();
  const { locale, t } = useI18n();

  let messagesEl: HTMLDivElement | undefined;
  // True once the user scrolls away from the bottom to read earlier messages.
  // While set, new messages do not yank the view back down. Scroll events also
  // fire on layout changes (clamping, scroll anchoring), so only upward
  // movement may latch it — see onMessagesScroll.
  let userHasScrolledUp = false;
  let lastScrollTop = 0;
  const [r2AttachmentUrls, setR2AttachmentUrls] = createSignal<
    Record<string, string>
  >({});

  const previews = createAttachmentPreviews(setR2AttachmentUrls);

  const NEAR_BOTTOM_PX = 80;

  function isNearBottom() {
    if (!messagesEl) return true;
    const distance =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    return distance <= NEAR_BOTTOM_PX;
  }

  function scrollToEnd() {
    userHasScrolledUp = false;
    // Run after layout so late-sized content (e.g. images) is measured. Re-check
    // the pinned state: the user may have scrolled up before this frame ran.
    requestAnimationFrame(() => {
      if (!messagesEl || userHasScrolledUp) return;
      messagesEl.scrollTop = messagesEl.scrollHeight;
    });
  }

  function onMessagesScroll() {
    const scrollTop = messagesEl?.scrollTop ?? 0;
    const movedUp = scrollTop < lastScrollTop;
    lastScrollTop = scrollTop;
    if (movedUp) userHasScrolledUp = !isNearBottom();
    else if (isNearBottom()) userHasScrolledUp = false;
  }

  // Follow new/grown content to the bottom, unless the user has scrolled up to
  // read history.
  function followIfPinned() {
    if (userHasScrolledUp) return;
    scrollToEnd();
  }

  function shouldShowTimestamp(message: ChatMessage, index: number) {
    const previous = state.messages[index - 1];
    return (
      !previous || message.sentAt - previous.sentAt > TIMESTAMP_THRESHOLD_MS
    );
  }

  // DM-only: the one other member's read marker. Group semantics (per-member
  // breakdown / "read by all") are a later decision, not covered here.
  const peerLastReadAt = () => {
    const conversation = selectedConversation();
    if (!conversation || conversation.kind !== 'direct') return 0;
    const peer = conversation.members.find(
      (member) => member.user_id !== state.myUserId,
    );
    return peer?.last_read_at ?? 0;
  };

  // Id of the newest own message the peer has read. Only that one shows the
  // checkmark — a tick on every earlier message is noise, since read is
  // cumulative. Null when nothing has been read yet, or while this user's own
  // receipts are off (hiding yours hides theirs) or their setting is unknown.
  const lastReadByPeerId = createMemo(() => {
    if (!getLoggedInUserProfile()?.shareReadReceipts) return null;
    const readAt = peerLastReadAt();
    if (!readAt) return null;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const message = state.messages[i];
      if (
        message?.type === 'user' &&
        message.senderId === state.myUserId &&
        message.status === 'sent' &&
        message.sentAt <= readAt
      ) {
        return message.id;
      }
    }
    return null;
  });

  const attachmentUrl = (msg: UserChatMessage) => {
    const conversationId = state.conversationId;
    if (!conversationId || !msg.attachment) return null;
    return (
      r2AttachmentUrls()[
        attachmentPreviewKey(conversationId, msg.attachment.storage)
      ] ?? null
    );
  };

  // A full recent window replaces rows without changing its length.
  createEffect(
    on(
      () => [state.messages.length, state.messages.at(-1)?.id],
      followIfPinned,
    ),
  );

  createEffect(() => {
    previews.update(
      state.conversationId,
      state.messages.flatMap((message) =>
        message.type === 'user' && message.attachment
          ? [message.attachment]
          : [],
      ),
    );
  });
  onCleanup(() => previews.dispose());

  return (
    <div class={styles.messages} ref={messagesEl} onScroll={onMessagesScroll}>
      <For each={state.messages}>
        {(msg, index) => (
          <>
            <Show when={shouldShowTimestamp(msg, index())}>
              <time
                class={styles.messageTimestamp}
                dateTime={new Date(msg.sentAt).toISOString()}
              >
                {formatTimestamp(msg.sentAt, locale())}
              </time>
            </Show>
            <Show
              when={msg.type === 'user' ? msg : undefined}
              fallback={<SystemMessageRow message={msg as SystemChatMessage} />}
            >
              {(userMessage) => (
                <div
                  use:reactions={{
                    messageId: userMessage().id,
                    userId: state.myUserId,
                    reactions: userMessage().reactions,
                    onChange: persistMyReaction,
                  }}
                  class={styles.msg}
                  data-timestamp={userMessage().sentAt}
                  classList={{
                    [styles.msgOwn!]: userMessage().senderId === state.myUserId,
                    [styles.msgFailed!]: userMessage().status === 'failed',
                  }}
                >
                  <span class={styles.msgText}>
                    {linkifyText(userMessage().text)}
                  </span>
                  <Show when={userMessage().attachment}>
                    {(attachment) => (
                      <FileAttachment
                        file={attachment()}
                        url={attachmentUrl(userMessage())}
                        unavailable={userMessage().status === 'failed'}
                        onContentGrow={followIfPinned}
                      />
                    )}
                  </Show>
                  {/* role="img" so the aria-label is exposed: ARIA ignores
                      aria-label on a plain (role=generic) span. */}
                  <Show when={userMessage().status === 'sending'}>
                    <span
                      class={styles.msgStatus}
                      role='img'
                      aria-label={t('conversation.sending')}
                    >
                      …
                    </span>
                  </Show>
                  <Show when={userMessage().id === lastReadByPeerId()}>
                    <span
                      class={styles.msgStatusRead}
                      role='img'
                      aria-label={t('conversation.read')}
                    >
                      ✓
                    </span>
                  </Show>
                </div>
              )}
            </Show>
            <Show when={msg.type === 'user' && msg.status === 'failed'}>
              <span
                ref={followIfPinned}
                class='-mt-3 flex items-center gap-1 self-end text-xs text-danger'
              >
                <CircleAlert size={14} aria-hidden='true' />
                {t('conversation.send_failed')}
              </span>
            </Show>
          </>
        )}
      </For>
    </div>
  );
}

function SystemMessageRow(props: { message: SystemChatMessage }) {
  const state = getConversationState();
  const { t } = useI18n();
  const p2p = useP2PContext();
  const caller = () =>
    selectedConversation()?.members.find(
      (member) => member.user_id === props.message.senderId,
    );
  const callerName = () =>
    caller()?.display_name ?? t('conversation.unknown_caller');
  const text = () => {
    if (props.message.systemType === 'call.completed') {
      const label = props.message.audioOnly
        ? t('message.audioCall')
        : t('message.videoCall');
      return `${label} · ${formatCallDuration(props.message.durationSeconds)}`;
    }
    if (props.message.systemType === 'call.declined') {
      return t('conversation.call_declined');
    }
    if (
      props.message.systemType === 'call.busy' &&
      props.message.callerUId === state.myUserId
    ) {
      const conversation = selectedConversation();
      const name =
        conversation?.kind === 'direct' &&
        firstName(
          conversation.members.find(
            (member) => member.user_id !== state.myUserId,
          )?.display_name,
        );
      return name
        ? t('conversation.call_busy_named', { name })
        : t('conversation.call_busy');
    }
    if (props.message.callerUId === state.myUserId) {
      return t('conversation.call_unanswered_outgoing');
    }
    const name = firstName(caller()?.display_name);
    return name
      ? t('conversation.call_unanswered_incoming', { name })
      : t('contact.missed_call');
  };

  // Only calls this user missed need attention; the rest are a quiet log.
  const isMissedCall = () =>
    props.message.callerUId !== state.myUserId &&
    classifyMessageActivity(props.message.systemType) === 'missed_call';

  return (
    <div
      class={isMissedCall() ? styles.missedCall : styles.systemNote}
      data-timestamp={props.message.sentAt}
    >
      <span>{text()}</span>
      {/* During a call, StartCallButton would invite the caller into the current room. */}
      <Show when={isMissedCall() && p2p.state() === 'idle'}>
        <div class={styles.callBackAction}>
          <span>{t('notification.missed.call_back')}</span>
          <StartCallButton
            calleeId={props.message.callerUId}
            calleeName={callerName()}
            audioOnly={true}
          />
          <StartCallButton
            calleeId={props.message.callerUId}
            calleeName={callerName()}
            audioOnly={false}
          />
        </div>
      </Show>
    </div>
  );
}

function firstName(displayName?: string | null): string | undefined {
  return displayName?.trim().split(' ')[0];
}

function formatCallDuration(durationSeconds: number): string {
  const hours = Math.floor(durationSeconds / 3600);
  const minutes = Math.floor((durationSeconds % 3600) / 60);
  const seconds = durationSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function FileAttachment(props: {
  file: MessageAttachment;
  url: string | null;
  /** The stored file was deleted because its message failed to send. */
  unavailable?: boolean;
  onContentGrow: () => void;
}) {
  const state = getConversationState();
  const { t } = useI18n();

  const isVideo = () => isVideoAttachment(props.file);
  const canPreview = () =>
    Boolean(props.url?.startsWith('blob:')) && isImageAttachment(props.file);

  const [previewOpen, setPreviewOpen] = createSignal(false);
  let downloadLink!: HTMLAnchorElement;
  // Downloads are fetched in full before the browser shows anything, so
  // without this a slow device invites repeat taps and duplicate prompts.
  const [downloadState, setDownloadState] = createSignal<
    'idle' | 'downloading' | 'failed'
  >('idle');
  const downloading = () => downloadState() === 'downloading';

  async function downloadAttachment() {
    // A video's url is only its thumbnail.
    if (props.url?.startsWith('blob:') && !isVideo()) {
      await downloadUrl(props.url, props.file.fileName);
      return;
    }

    const conversationId = state.conversationId;
    if (!conversationId) return;

    const objectUrl = await createConversationFileObjectUrl(
      conversationId,
      props.file.storage,
    );
    try {
      await downloadUrl(objectUrl, props.file.fileName);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async function download() {
    if (downloading()) return;
    setDownloadState('downloading');
    try {
      await downloadAttachment();
      setDownloadState('idle');
    } catch (error) {
      console.warn('[conversation] failed to download attachment', error);
      setDownloadState('failed');
    }
  }

  return (
    <span class={styles.fileMessage}>
      <Show when={isVideo() && !props.unavailable}>
        <VideoAttachment
          file={props.file}
          thumbnailUrl={props.url}
          onContentGrow={props.onContentGrow}
        />
      </Show>
      <Show when={canPreview()}>
        <Dialog
          wide
          open={previewOpen()}
          onOpenChange={setPreviewOpen}
          title={props.file.fileName}
          footer={
            <Button onClick={download} loading={downloading()}>
              <Download size={16} aria-hidden='true' />
              {t('shared.download')}
            </Button>
          }
        >
          <img
            class='max-h-[70dvh] max-w-full self-center rounded-md object-contain'
            src={props.url ?? undefined}
            alt={props.file.fileName}
          />
        </Dialog>
        <img
          class={styles.filePreviewImg}
          src={props.url ?? undefined}
          width={props.file.width}
          height={props.file.height}
          alt={props.file.fileName}
          onLoad={() => props.onContentGrow()}
          role='button'
          tabIndex={0}
          aria-label={t('conversation.open_preview', {
            name: props.file.fileName,
          })}
          ref={(el) => {
            // Single tap opens preview; double tap is left to the reaction
            // gesture so it adds a reaction instead of opening.
            const dc = detectDoubleClick(
              el,
              () => {
                setPreviewOpen(true);
              },
              () => {},
            );
            onCleanup(dc.destroy);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            setPreviewOpen(true);
          }}
        />
      </Show>
      <span class={styles.fileMessageMeta}>
        <Show
          when={!props.unavailable}
          fallback={
            <span class={styles.fileMessageName}>
              {displayAttachmentFileName(props.file.fileName)}
            </span>
          }
        >
          <a
            ref={downloadLink}
            href={(!isVideo() && props.url) || '#'}
            download={props.file.fileName}
            class={styles.fileMessageName}
            title={props.file.fileName}
            aria-busy={downloading() || undefined}
            onClick={(event) => {
              event.preventDefault();
              void download();
            }}
          >
            {displayAttachmentFileName(props.file.fileName)}
            <Show
              when={downloading()}
              fallback={
                <Download
                  size={14}
                  aria-hidden='true'
                  class={styles.fileMessageDownloadIcon}
                />
              }
            >
              <span class={styles.fileMessageDownloadIcon}>
                <Spinner size='14px' label={t('shared.downloading')} />
              </span>
            </Show>
          </a>
        </Show>
        <span class={styles.fileMessageSize}>
          ({formatFileSize(props.file.fileSize)})
        </span>
      </span>
      <Show when={downloadState() === 'failed'}>
        <span
          ref={() => props.onContentGrow()}
          class='flex flex-wrap items-center gap-2 text-sm'
        >
          <span role='alert'>{t('conversation.file_download_failed')}</span>
          <Button
            onClick={(event) => {
              if (document.activeElement === event.currentTarget)
                downloadLink.focus();
              void download();
            }}
          >
            {t('conversation.retry')}
          </Button>
        </span>
      </Show>
    </span>
  );
}
