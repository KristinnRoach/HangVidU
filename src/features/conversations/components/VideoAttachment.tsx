import { Show, createSignal, onCleanup } from 'solid-js';
import { Play } from 'lucide-solid';
import { useI18n } from '@shared/i18n';
import { Spinner } from '@components/Spinner';
import { getConversationState } from '@stores/conversation/conversation-store';
import type { MessageAttachment } from '@stores/conversation/types.js';
import { createConversationFileObjectUrl } from '@stores/files-store';

/** A thumbnail that loads the whole video when pressed and plays it in place. */
export function VideoAttachment(props: {
  file: MessageAttachment;
  thumbnailUrl: string | null;
  onContentGrow: () => void;
}) {
  const state = getConversationState();
  const { t } = useI18n();
  const lifetime = new AbortController();
  let playButton: HTMLButtonElement | undefined;

  const [videoUrl, setVideoUrl] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [problem, setProblem] = createSignal<'load' | 'play' | null>(null);

  const ratio = () =>
    props.file.width && props.file.height
      ? props.file.width / props.file.height
      : 16 / 9;

  function releaseVideo() {
    const url = videoUrl();
    if (url) URL.revokeObjectURL(url);
    setVideoUrl(null);
  }

  onCleanup(() => {
    lifetime.abort();
    releaseVideo();
  });

  async function play() {
    const { conversationId } = state;
    if (!conversationId || loading()) return;
    setProblem(null);
    setLoading(true);
    try {
      const url = await createConversationFileObjectUrl(
        conversationId,
        props.file.storage,
        lifetime.signal,
      );
      if (lifetime.signal.aborted) URL.revokeObjectURL(url);
      else setVideoUrl(url);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn('[conversation] failed to load video', error);
      setProblem('load');
    } finally {
      setLoading(false);
    }
  }

  function keepFocus(video: HTMLVideoElement) {
    if (document.activeElement !== playButton) return;
    queueMicrotask(() => video.focus({ preventScroll: true }));
  }

  return (
    <>
      <div
        data-video-preview
        class='relative max-w-full overflow-hidden rounded-md bg-black'
        style={{
          'aspect-ratio': ratio(),
          width: `min(18rem, ${25 * ratio()}rem)`,
        }}
      >
        <Show
          when={videoUrl()}
          fallback={
            <button
              ref={playButton}
              type='button'
              class='absolute inset-0 grid size-full cursor-pointer place-items-center p-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'
              aria-label={t('conversation.play_video', {
                name: props.file.fileName,
              })}
              aria-busy={loading() || undefined}
              onClick={() => void play()}
            >
              <Show when={props.thumbnailUrl}>
                {(url) => (
                  <img
                    class='absolute inset-0 size-full object-contain'
                    src={url()}
                    alt=''
                  />
                )}
              </Show>
              <span class='relative grid size-12 place-items-center rounded-full bg-black/60 text-white'>
                <Show
                  when={loading()}
                  fallback={
                    <Play
                      size={22}
                      aria-hidden='true'
                      class='translate-x-px fill-current'
                    />
                  }
                >
                  <Spinner size='24px' label={t('shared.loading')} />
                </Show>
              </span>
            </button>
          }
        >
          {(url) => (
            <video
              ref={keepFocus}
              class='absolute inset-0 size-full'
              src={url()}
              poster={props.thumbnailUrl ?? undefined}
              aria-label={props.file.fileName}
              controls
              autoplay
              playsinline
              onError={() => {
                releaseVideo();
                setProblem('play');
              }}
            />
          )}
        </Show>
      </div>
      <Show when={problem()}>
        <span ref={() => props.onContentGrow()} role='alert' class='text-sm'>
          {problem() === 'load'
            ? t('conversation.video_load_failed')
            : t('conversation.video_play_failed')}
        </span>
      </Show>
    </>
  );
}
