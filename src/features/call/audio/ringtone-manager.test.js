import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const audioPlayerMocks = vi.hoisted(() => ({
  constructor: vi.fn(),
}));

vi.mock('./audio-player.js', () => ({
  AudioPlayer: class {
    constructor(src, options) {
      audioPlayerMocks.constructor(src, options);
    }

    play = vi.fn().mockResolvedValue(true);
    stop = vi.fn();
    dispose = vi.fn();
    isPlaying = false;
  },
}));

describe('ringtoneManager', () => {
  beforeEach(() => {
    vi.resetModules();
    audioPlayerMocks.constructor.mockClear();
  });

  it('uses the local default busy tone by default', async () => {
    const { ringtoneManager } = await import('./ringtone-manager.js');

    await ringtoneManager.playBusy();

    expect(audioPlayerMocks.constructor).toHaveBeenCalledWith(
      '/sounds/busy.default.opus',
      expect.objectContaining({
        loop: false,
        volume: expect.any(Number),
      }),
    );
  });
});
