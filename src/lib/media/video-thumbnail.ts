import {
  BlobSource,
  CanvasSink,
  Input,
  MATROSKA,
  MP4,
  QTFF,
  WEBM,
  type InputVideoTrack,
} from 'mediabunny';

// Import through video-tools.ts, which loads on demand.

const THUMBNAIL_WIDTH = 480;

async function withVideoTrack<T>(
  file: Blob,
  read: (track: InputVideoTrack) => Promise<T>,
): Promise<T | null> {
  const input = new Input({
    source: new BlobSource(file),
    formats: [MP4, QTFF, WEBM, MATROSKA],
  });
  try {
    const track = await input.getPrimaryVideoTrack();
    return track && (await read(track));
  } catch {
    return null;
  } finally {
    input.dispose();
  }
}

/** Display size of a video, or null if it can't be read. */
export function readVideoDimensions(file: Blob) {
  return withVideoTrack(file, async (track) => ({
    width: await track.getDisplayWidth(),
    height: await track.getDisplayHeight(),
  }));
}

/**
 * JPEG of the first frame. `file` may be only the start of a video, as long as
 * its index comes first (true for our compressed videos). Resolves null when
 * the frame can't be read or decoded.
 */
export function createVideoThumbnail(file: Blob): Promise<Blob | null> {
  return withVideoTrack(file, async (track) => {
    if (!(await track.canDecode())) return null;
    const sink = new CanvasSink(track, { width: THUMBNAIL_WIDTH });
    const frame = await sink.getCanvas(await track.getFirstTimestamp());
    if (!frame) return null;
    const { canvas } = frame;
    if (canvas instanceof HTMLCanvasElement) {
      return new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.7),
      );
    }
    return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
  });
}
