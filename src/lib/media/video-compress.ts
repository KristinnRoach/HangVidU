import {
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  MATROSKA,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  WEBM,
} from 'mediabunny';

// Import this module dynamically: it pulls in Mediabunny, which most sessions
// never need.

const MAX_SHORT_SIDE = 720;
const MAX_FRAME_RATE = 30;
const VIDEO_BITRATE = 1_500_000;
/** Longer videos drop towards this to fit `maxBytes`; below it they look bad. */
const MIN_VIDEO_BITRATE = 750_000;
/** Size budget for audio that has to be converted; AAC is copied as is. */
const AUDIO_BITRATE = 160_000;
/** Headroom for encoders overshooting the bitrate, and for the container. */
const SIZE_MARGIN = 0.9;

type CompressVideoOptions = {
  maxBytes: number;
  signal?: AbortSignal;
  /** Receives 0 to 1. */
  onProgress?: (progress: number) => void;
};

/** The video bitrate that fits `maxBytes`, or null if the video is too long. */
export function videoBitrateFor(
  durationSeconds: number,
  maxBytes: number,
  audioBitrate = AUDIO_BITRATE,
) {
  const available =
    (maxBytes * 8 * SIZE_MARGIN) / durationSeconds - audioBitrate;
  return available >= MIN_VIDEO_BITRATE
    ? Math.min(VIDEO_BITRATE, Math.floor(available))
    : null;
}

/**
 * Convert a video to a smaller MP4 (H.264/AAC) on this device, without its
 * metadata. Resolves null when the original should be used instead: the browser
 * can't convert it, it is too long to fit `maxBytes`, the result isn't smaller,
 * or `signal` aborted.
 */
export async function compressVideo(
  file: File,
  { maxBytes, signal, onProgress }: CompressVideoOptions,
): Promise<File | null> {
  const input = new Input({
    source: new BlobSource(file),
    formats: [MP4, QTFF, WEBM, MATROSKA],
  });
  let conversion: Conversion | undefined;
  const cancel = () => {
    if (conversion) void conversion.cancel();
    else input.dispose();
  };

  try {
    if (signal?.aborted) return null;
    signal?.addEventListener('abort', cancel, { once: true });

    const track = await input.getPrimaryVideoTrack();
    if (!track) return null;

    const audioTrack = await input.getPrimaryAudioTrack();
    const copiedAudioBitrate =
      (await audioTrack?.getCodec()) === 'aac'
        ? (await audioTrack!.computePacketStats(200)).averageBitrate
        : undefined;
    const bitrate = videoBitrateFor(
      await input.computeDuration(),
      maxBytes,
      copiedAudioBitrate,
    );
    if (bitrate === null) return null;

    const width = await track.getDisplayWidth();
    const height = await track.getDisplayHeight();
    const scale = Math.min(1, MAX_SHORT_SIDE / Math.min(width, height));
    // H.264 needs even dimensions.
    const scaled = (size: number) => Math.round((size * scale) / 2) * 2;
    const { averagePacketRate } = await track.computePacketStats(120);

    const target = new BufferTarget();
    conversion = await Conversion.init({
      input,
      output: new Output({
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        target,
      }),
      tracks: 'primary',
      tags: {},
      video: {
        codec: 'avc',
        width: scaled(width),
        height: scaled(height),
        fit: 'fill',
        // Mediabunny passes frames through when the size is unchanged, which
        // leaves HDR colours in an 8-bit file. Cropping to the full frame
        // redraws them as SDR.
        crop: (await track.hasHighDynamicRange())
          ? { left: 0, top: 0, width, height }
          : undefined,
        // Chrome overshoots the bitrate at 60 fps. Setting a rate on slower
        // videos would only duplicate frames.
        frameRate:
          averagePacketRate > MAX_FRAME_RATE + 1 ? MAX_FRAME_RATE : undefined,
        quality: new Quality({ bitrate }),
        forceTranscode: true,
      },
      audio: { codec: 'aac' },
    });
    // A discarded track would silently send the video without sound.
    if (!conversion.isValid || conversion.discardedTracks.length > 0)
      return null;
    if (signal?.aborted) return null;

    conversion.onProgress = onProgress;
    await conversion.execute();

    if (!target.buffer || target.buffer.byteLength >= file.size) return null;
    const name = file.name.replace(/\.[^.]+$/, '') + '.mp4';
    return new File([target.buffer], name, { type: 'video/mp4' });
  } catch (error) {
    if (!signal?.aborted)
      console.warn('[compressVideo] failed, using the original', error);
    return null;
  } finally {
    signal?.removeEventListener('abort', cancel);
    input.dispose();
  }
}
