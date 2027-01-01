import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Input,
  Output,
  Quality,
  WebMOutputFormat,
  canEncodeVideo,
} from 'mediabunny';
import { describe, expect, it } from 'vite-plus/test';
import {
  createVideoThumbnail,
  readVideoDimensions,
} from '../../src/lib/media/video-thumbnail';
import {
  compressVideo,
  videoBitrateFor,
} from '../../src/lib/media/video-compress';

const MAX_BYTES = 20 * 1024 * 1024;

// Linux WebKit and some Chromium builds ship without these encoders.
const canConvert =
  (await canEncodeVideo('vp8', { width: 1920, height: 1080 })) &&
  (await canEncodeVideo('avc', { width: 1280, height: 720 }));

/** Half a second of noisy 1080p60 video, so it compresses to a real size. */
async function createTestVideo() {
  const canvas = new OffscreenCanvas(1920, 1080);
  const ctx = canvas.getContext('2d')!;
  const target = new BufferTarget();
  const output = new Output({ format: new WebMOutputFormat(), target });
  const source = new CanvasSource(canvas, {
    codec: 'vp8',
    quality: new Quality({ bitrate: 20_000_000 }),
  });
  output.addVideoTrack(source);
  await output.start();
  for (let frame = 0; frame < 30; frame++) {
    for (let i = 0; i < 100; i++) {
      ctx.fillStyle = `hsl(${Math.random() * 360} 80% 50%)`;
      ctx.fillRect(Math.random() * 1920, Math.random() * 1080, 80, 80);
    }
    await source.add(frame / 60, 1 / 60);
  }
  await output.finalize();
  return new File([target.buffer!], 'clip.webm', { type: 'video/webm' });
}

describe('videoBitrateFor', () => {
  it('lowers the bitrate for long videos and refuses ones that cannot fit', () => {
    const short = videoBitrateFor(30, MAX_BYTES)!;
    const long = videoBitrateFor(150, MAX_BYTES)!;

    expect(videoBitrateFor(60, MAX_BYTES)).toBe(short);
    expect(long).toBeLessThan(short);
    expect((long * 150) / 8).toBeLessThan(MAX_BYTES);
    expect(videoBitrateFor(180, MAX_BYTES)).toBeNull();
    expect(videoBitrateFor(150, MAX_BYTES, 220_000)).toBe(long - 60_000);
  });
});

// Firefox encodes in software, which is slow on CI.
describe('compressVideo', { timeout: 60_000 }, () => {
  it('resolves null for a file it cannot read', async () => {
    const file = new File(['not a video'], 'clip.mp4', { type: 'video/mp4' });
    expect(await compressVideo(file, { maxBytes: MAX_BYTES })).toBeNull();
  });

  it.skipIf(!canConvert)('converts to a smaller 720p30 MP4', async () => {
    const file = await createTestVideo();
    const progress: number[] = [];
    const result = await compressVideo(file, {
      maxBytes: MAX_BYTES,
      onProgress: (value) => progress.push(value),
    });

    expect(result?.name).toBe('clip.mp4');
    expect(result?.type).toBe('video/mp4');
    expect(result!.size).toBeLessThan(file.size);
    expect(progress.length).toBeGreaterThan(0);

    const input = new Input({
      source: new BlobSource(result!),
      formats: ALL_FORMATS,
    });
    const track = (await input.getPrimaryVideoTrack())!;
    expect(await track.getDisplayWidth()).toBe(1280);
    expect(await track.getDisplayHeight()).toBe(720);
    expect((await track.computePacketStats()).packetCount).toBeLessThan(20);
    expect(await input.computeDuration()).toBeCloseTo(0.5, 1);
    input.dispose();

    expect(await readVideoDimensions(result!)).toEqual({
      width: 1280,
      height: 720,
    });
    // Chat thumbnails are made from only the start of the file.
    const start = result!.slice(0, Math.floor(result!.size * 0.8));
    const thumbnail = await createVideoThumbnail(start);
    expect(thumbnail?.type).toBe('image/jpeg');
  });

  it.skipIf(!canConvert)('stops when aborted before converting', async () => {
    const abort = new AbortController();
    const progress: number[] = [];
    const result = compressVideo(await createTestVideo(), {
      maxBytes: MAX_BYTES,
      signal: abort.signal,
      onProgress: (value) => progress.push(value),
    });
    abort.abort();
    expect(await result).toBeNull();
    expect(progress).toEqual([]);
  });

  it.skipIf(!canConvert)('resolves null when aborted midway', async () => {
    const abort = new AbortController();
    const result = await compressVideo(await createTestVideo(), {
      maxBytes: MAX_BYTES,
      signal: abort.signal,
      onProgress: () => abort.abort(),
    });
    expect(result).toBeNull();
  });
});
