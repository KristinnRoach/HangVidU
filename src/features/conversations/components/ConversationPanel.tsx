import { Show, createEffect, on, onMount, onCleanup } from 'solid-js';
import {
  onFilePaste,
  acceptsFilePasteTarget,
} from '@shared/utils/ui-utils/onFilePaste.js';
import { useI18n } from '@shared/i18n';
import { LoadBoundary } from '../../../components/LoadBoundary';
import Button from '../../../components/Button';
// eslint-disable-next-line no-unused-vars -- consumed by the Solid `use:fileDrop` directive
import { fileDrop } from '@shared/utils/ui-utils/fileDrop/onFileDrop.solid.js';
import {
  connectivityLoadErrorKey,
  isOffline,
} from '@stores/connectivity-store';
import {
  getConversationState,
  markActiveConversationRead,
  retryLoadMessages,
  sendFileMessage,
} from '../../../stores/conversation/conversation-store';
import {
  isVideoFile,
  MAX_R2_FILE_UPLOAD_BYTES,
} from '@stores/conversation/attachments';
import { MessageList } from './MessageList';
import { Composer } from './Composer';
import styles from './ConversationPanel.module.css';

function MessageHistorySkeleton() {
  return (
    <div
      class={`${styles.messages} ${styles.messageSkeleton}`}
      aria-busy='true'
      aria-label='Loading message history'
    >
      <div class={`${styles.skeletonBubble} ${styles.skeletonIncoming}`} />
      <div class={`${styles.skeletonBubble} ${styles.skeletonOwn}`} />
      <div class={`${styles.skeletonBubble} ${styles.skeletonIncoming}`} />
      <div class={`${styles.skeletonBubble} ${styles.skeletonOwn}`} />
    </div>
  );
}

type ConversationPanelProps = {
  /**
   * Whether the messaging view is the one on screen. The panel stays mounted
   * (and watching) when nav switches away, so this gates marking-read: an
   * incoming message must not clear the unread badge while you're looking at
   * the contacts list.
   */
  visible: boolean;
};

/**
 * View-only shell for the active conversation: state lives in
 * stores/conversation/conversation-store; this composes MessageList + Composer and owns the
 * cross-cutting view concerns (file-drop target, alerts, read-marking).
 */
export function ConversationPanel(props: ConversationPanelProps) {
  const state = getConversationState();
  const { t } = useI18n();

  let panelEl: HTMLDivElement | undefined;
  let inputEl: HTMLTextAreaElement | undefined;
  let retryButtonEl: HTMLButtonElement | undefined;

  onMount(() => {
    onCleanup(
      onFilePaste(
        document,
        (files) => void submitFiles(files),
        (event) =>
          props.visible &&
          !!state.conversationId &&
          !isOffline() &&
          !state.sending &&
          !state.preparingFile &&
          acceptsFilePasteTarget(event, panelEl, inputEl),
      ),
    );
  });

  // Tracks the store's read candidate through the call, so this re-runs as
  // new messages land — but only marks read while this view is on screen.
  createEffect(() => {
    if (!props.visible) return;
    markActiveConversationRead();
  });

  // Focus the composer once history loads, or the Retry button if a load fails
  // (also preserves keyboard focus across a failed retry).
  createEffect(
    on(
      () => state.history,
      (status, prev) => {
        if (status === 'ready' && prev === 'loading') {
          queueMicrotask(() => inputEl?.focus());
        } else if (status === 'error' && prev === 'loading') {
          queueMicrotask(() => retryButtonEl?.focus());
        }
      },
    ),
  );

  // Option A: fan out a multi-file drop into one message per file. Sequential
  // so optimistic messages stay ordered and the shared sending/preparing
  // guards in sendFileMessage don't trip each other. The text draft becomes a
  // caption on the first message only (send clears it), matching the
  // single-file behavior.
  // TODO: switch to a single message carrying a MessageAttachment[] (Option B).
  async function submitFiles(files: File[]) {
    const conversationId = state.conversationId;
    if (!props.visible || !conversationId) return;
    for (const file of files) {
      if (
        !props.visible ||
        state.conversationId !== conversationId ||
        isOffline()
      )
        break;
      const result = await sendFileMessage(file);
      if (result === 'empty-file') window.alert(t('conversation.file_empty'));
      else if (result === 'too-large')
        window.alert(
          isVideoFile(file)
            ? t('conversation.video_too_large', {
                limit: MAX_R2_FILE_UPLOAD_BYTES / (1024 * 1024),
              })
            : t('conversation.file_too_large'),
        );
      else if (result === 'failed')
        window.alert(t('conversation.file_send_failed'));
      // Cancelling stops the remaining files too.
      if (result === 'skipped') break;
      if (!props.visible || state.conversationId !== conversationId) break;
      inputEl?.focus();
    }
  }

  return (
    <div
      ref={panelEl}
      class={styles.panel}
      use:fileDrop={{
        onDrop: (files) => void submitFiles(files),
      }}
    >
      <Show
        when={state.conversationId}
        fallback={
          <div class={styles.conversationNotFound}>
            {t('conversation.not_found')}
          </div>
        }
      >
        <LoadBoundary
          loading={state.history === 'loading'}
          fallback={<MessageHistorySkeleton />}
          error={state.historyError}
          errorFallback={
            <div class={`${styles.messagesEmpty} flex-col gap-3`} role='alert'>
              <span>
                {t(connectivityLoadErrorKey('conversation.load_error'))}
              </span>
              <Button
                ref={retryButtonEl}
                variant='secondary'
                onClick={retryLoadMessages}
              >
                {t('conversation.retry')}
              </Button>
            </div>
          }
        >
          <Show
            when={state.messages.length > 0}
            fallback={
              <div class={styles.messagesEmpty}>{t('conversation.empty')}</div>
            }
          >
            <MessageList />
          </Show>
        </LoadBoundary>

        <Composer
          onFiles={(files) => void submitFiles(files)}
          inputRef={(el) => (inputEl = el)}
        />
      </Show>
    </div>
  );
}
