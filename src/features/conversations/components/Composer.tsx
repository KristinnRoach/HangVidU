import { Show, onCleanup } from 'solid-js';
import { Paperclip, X } from 'lucide-solid';
import { useI18n } from '@shared/i18n';
import { Spinner } from '@components/Spinner';
import { isIOSOrAndroidDevice } from '@lib/utils/detect-device.js';
import { keepVirtualKeyboardOpenOnTap } from '@shared/utils/ui-utils/keepVirtualKeyboardOpenOnTap.js';
import { isOffline } from '@stores/connectivity-store';
import {
  cancelFileSend,
  getConversationState,
  sendMessage,
  setConversationDraft,
} from '../../../stores/conversation/conversation-store';
import styles from './ConversationPanel.module.css';

type ComposerProps = {
  onFiles: (files: File[]) => void;
  /** Exposes the draft textarea so the panel can refocus it after file sends. */
  inputRef?: (el: HTMLTextAreaElement) => void;
};

/** The draft textarea + attach/send controls for the active conversation. */
export function Composer(props: ComposerProps) {
  const state = getConversationState();
  const { t } = useI18n();

  let inputTextAreaEl: HTMLTextAreaElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;
  let sendButtonCleanup: (() => void) | undefined;

  const busy = () => state.sending || state.preparingFile;
  const compressionPercent = () =>
    state.compressionProgress === null
      ? null
      : Math.floor(state.compressionProgress * 100);
  const fileStatus = () =>
    compressionPercent() !== null
      ? t('conversation.compressing_video')
      : t('shared.sending');
  const canCancel = () => state.preparingFile && !state.sending;
  const attachLabel = () =>
    canCancel() ? t('conversation.cancel_file') : t('conversation.attach_file');
  const sendDisabled = () => busy() || isOffline();

  function attachSendButton(el: HTMLButtonElement) {
    sendButtonCleanup?.();
    sendButtonCleanup = isIOSOrAndroidDevice()
      ? keepVirtualKeyboardOpenOnTap(el, (event) => {
          event.preventDefault();
          el.form?.requestSubmit();
        })
      : undefined;
  }

  onCleanup(() => sendButtonCleanup?.());

  function onSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (sendDisabled()) return;

    void sendMessage();
    // Defensive refocus within the tap gesture so the iOS virtual keyboard
    // stays open across sends even if something downstream steals focus.
    inputTextAreaEl?.focus();
  }

  function onFileInput(e: Event & { currentTarget: HTMLInputElement }) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (file) props.onFiles([file]);
  }

  function onDraftKeyDown(
    e: KeyboardEvent & { currentTarget: HTMLTextAreaElement },
  ) {
    if (
      e.isComposing ||
      e.key !== 'Enter' ||
      e.shiftKey ||
      isIOSOrAndroidDevice()
    )
      return;

    e.preventDefault();
    if (sendDisabled()) return;

    e.currentTarget.form?.requestSubmit();
  }

  return (
    <form class={styles.form} onSubmit={onSubmit}>
      <input
        title={t('conversation.attach_file')}
        ref={fileInputEl}
        class={styles.fileInput}
        type='file'
        onChange={onFileInput}
      />
      <div class='grid place-items-center text-text-primary *:col-start-1 *:row-start-1'>
        <button
          class={styles.attach}
          type='button'
          aria-label={attachLabel()}
          title={attachLabel()}
          disabled={!canCancel() && sendDisabled()}
          onClick={() =>
            canCancel() ? cancelFileSend() : fileInputEl?.click()
          }
        >
          <Show
            when={state.preparingFile}
            fallback={<Paperclip size={20} aria-hidden='true' />}
          >
            <Show when={canCancel()}>
              <X size={14} aria-hidden='true' />
            </Show>
          </Show>
        </button>
        <Show when={state.preparingFile}>
          <div class='pointer-events-none'>
            <Show
              when={compressionPercent() !== null}
              fallback={<Spinner size='28px' label={fileStatus()} />}
            >
              <svg
                class='block size-7 -rotate-90 fill-none stroke-current stroke-[2.8]'
                viewBox='0 0 28 28'
                role='progressbar'
                aria-label={fileStatus()}
                aria-valuenow={compressionPercent() ?? undefined}
              >
                <circle class='opacity-25' cx='14' cy='14' r='12.6' />
                <circle
                  cx='14'
                  cy='14'
                  r='12.6'
                  pathLength='100'
                  stroke-dasharray={`${compressionPercent()} 100`}
                />
              </svg>
            </Show>
          </div>
        </Show>
      </div>
      <textarea
        autofocus
        aria-label={t('message_input.placeholder')}
        ref={(el) => {
          inputTextAreaEl = el;
          props.inputRef?.(el);
        }}
        class={styles.growableTextArea}
        placeholder={
          compressionPercent() !== null
            ? `${fileStatus()} ${compressionPercent()}%`
            : state.preparingFile
              ? fileStatus()
              : t('message_input.placeholder')
        }
        value={state.draft}
        onInput={(e) => setConversationDraft(e.currentTarget.value)}
        onKeyDown={onDraftKeyDown}
      />
      <button
        ref={attachSendButton}
        class={styles.send}
        type='submit'
        disabled={!state.draft.trim() || sendDisabled()}
      >
        {t('conversation.send')}
      </button>
    </form>
  );
}
