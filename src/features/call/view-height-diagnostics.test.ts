import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { captureMessage } from '@sentry/browser';

vi.mock('@sentry/browser', () => ({ captureMessage: vi.fn() }));

const SCREEN_HEIGHT = 844;
let resize: () => void;
let portrait: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.resetModules();
  portrait = true;
  vi.stubGlobal('screen', { height: SCREEN_HEIGHT });
  vi.stubGlobal('matchMedia', () => ({ matches: portrait }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {
        resize();
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'standalone');
});

async function watch(height: number, standalone = true) {
  Object.defineProperty(navigator, 'standalone', {
    value: standalone,
    configurable: true,
  });
  const { watchCallViewHeight } = await import('./view-height-diagnostics');
  const room = document.createElement('div');
  const setHeight = (value: number) => {
    room.getBoundingClientRect = () => ({ height: value }) as DOMRect;
  };
  setHeight(height);
  return { setHeight, stop: watchCallViewHeight(room) };
}

it('reports a persistent full-screen height once', async () => {
  await watch(SCREEN_HEIGHT);
  vi.advanceTimersByTime(1000);
  resize();
  vi.advanceTimersByTime(1000);
  expect(captureMessage).toHaveBeenCalledTimes(1);
  expect(captureMessage).toHaveBeenCalledWith(
    '[call] view taller than screen',
    expect.objectContaining({
      extra: expect.objectContaining({ roomHeight: 844, screenHeight: 844 }),
    }),
  );
});

it('reports a height that becomes wrong during the call', async () => {
  const { setHeight } = await watch(797);
  vi.advanceTimersByTime(1000);
  expect(captureMessage).not.toHaveBeenCalled();
  setHeight(SCREEN_HEIGHT);
  resize();
  vi.advanceTimersByTime(1000);
  expect(captureMessage).toHaveBeenCalledTimes(1);
});

it('ignores a height iOS corrects, landscape, browser tabs and ended calls', async () => {
  const { setHeight, stop } = await watch(SCREEN_HEIGHT);
  vi.advanceTimersByTime(500);
  setHeight(797);
  resize();
  vi.advanceTimersByTime(1000);

  portrait = false;
  setHeight(SCREEN_HEIGHT);
  resize();
  vi.advanceTimersByTime(1000);

  portrait = true;
  resize();
  stop();
  vi.advanceTimersByTime(1000);

  await watch(SCREEN_HEIGHT, false);
  vi.advanceTimersByTime(1000);
  expect(captureMessage).not.toHaveBeenCalled();
});
