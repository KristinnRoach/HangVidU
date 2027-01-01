import {
  createConversationFileObjectUrl,
  readConversationFileStart,
} from '@stores/files-store';
import {
  isImageAttachment,
  isR2FileAttachment,
  isVideoAttachment,
} from '@stores/conversation/attachments';
import type {
  ConversationId,
  MessageAttachment,
} from '@stores/conversation/types';

// Loading more history or allowing larger uploads must not raise preview costs.
const MAX_PREVIEWS = 40;
const MAX_PREVIEW_BYTES = 1.5 * 1024 * 1024;
const MAX_CONCURRENT_LOADS = 3;
// Enough for the index and first frame of a compressed video.
const VIDEO_START_BYTES = 512 * 1024;

export function attachmentPreviewKey(
  conversationId: ConversationId,
  storage: MessageAttachment['storage'],
) {
  return JSON.stringify([
    conversationId,
    storage.provider,
    storage.bucket,
    storage.key,
  ]);
}

type Preview = {
  conversationId: ConversationId;
  storage: MessageAttachment['storage'];
  isVideo: boolean;
  controller: AbortController;
  started: boolean;
  url?: string;
};

/** Resolves null for videos whose first frame can't be shown. */
async function loadPreview({
  conversationId,
  storage,
  isVideo,
  controller: { signal },
}: Preview): Promise<string | null> {
  if (!isVideo)
    return createConversationFileObjectUrl(
      conversationId,
      storage,
      signal,
      MAX_PREVIEW_BYTES,
    );
  const start = await readConversationFileStart(
    conversationId,
    storage,
    VIDEO_START_BYTES,
    signal,
  );
  const { createVideoThumbnail } = await import('@lib/media/video-tools');
  const thumbnail = await createVideoThumbnail(start);
  return thumbnail && URL.createObjectURL(thumbnail);
}

/** One component's shared previews; ownership ends at eviction or unmount. */
export function createAttachmentPreviews(
  onChange: (urls: Record<string, string>) => void,
) {
  const entries = new Map<string, Preview>();
  let active = 0;
  let disposed = false;
  const notify = () =>
    onChange(
      Object.fromEntries(
        [...entries].flatMap(([key, entry]) =>
          entry.url ? [[key, entry.url]] : [],
        ),
      ),
    );

  function release(entry: Preview) {
    entry.controller.abort();
    if (entry.url) URL.revokeObjectURL(entry.url);
  }

  function pump() {
    if (disposed) return;
    for (const entry of entries.values()) {
      if (active >= MAX_CONCURRENT_LOADS) break;
      if (entry.started) continue;
      entry.started = true;
      active++;
      void loadPreview(entry)
        .then((url) => {
          if (!url) return;
          // Releasing an entry also invalidates any result still in flight.
          if (entry.controller.signal.aborted) {
            URL.revokeObjectURL(url);
            return;
          }
          entry.url = url;
          notify();
        })
        .catch((error) => {
          if (!entry.controller.signal.aborted) {
            console.warn('[conversation] failed to load R2 preview', error);
          }
        })
        .finally(() => {
          active--;
          pump();
        });
    }
  }

  return {
    update(
      conversationId: ConversationId | null,
      attachments: MessageAttachment[],
    ) {
      if (disposed) return;
      const needed = new Map<string, MessageAttachment>();
      // Prefer newer messages. The count and per-preview byte limits also cover
      // local failed sends that intentionally outlive the recent message window.
      if (conversationId)
        for (const attachment of [...attachments].reverse()) {
          if (
            !isR2FileAttachment(attachment) ||
            !(
              isVideoAttachment(attachment) ||
              (isImageAttachment(attachment) &&
                attachment.fileSize <= MAX_PREVIEW_BYTES)
            ) ||
            !Number.isFinite(attachment.fileSize) ||
            attachment.fileSize <= 0
          )
            continue;
          needed.set(
            attachmentPreviewKey(conversationId, attachment.storage),
            attachment,
          );
          if (needed.size >= MAX_PREVIEWS) break;
        }
      for (const [key, entry] of entries) {
        if (needed.has(key)) continue;
        release(entry);
        entries.delete(key);
      }
      for (const [key, attachment] of needed) {
        // Map order drives the queue; retain owners but refresh their priority.
        const existing = entries.get(key);
        entries.delete(key);
        entries.set(
          key,
          existing ?? {
            conversationId: conversationId!,
            storage: attachment.storage,
            isVideo: isVideoAttachment(attachment),
            controller: new AbortController(),
            started: false,
          },
        );
      }
      notify();
      pump();
    },
    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        release(entry);
      }
      entries.clear();
    },
  };
}
