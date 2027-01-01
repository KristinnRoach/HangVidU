import { captureMessage } from '@sentry/browser';

// iOS corrects the viewport shortly after launch; only report what persists.
const SETTLE_MS = 1000;

let reported = false;

/**
 * Temporary diagnostic for #889: the installed iOS app sometimes lays out a
 * call as tall as the whole screen, although it starts below the status bar,
 * so the call controls end up off screen. Reports once per page load.
 */
export function watchCallViewHeight(room: HTMLElement): () => void {
  // `standalone` exists only on iOS. Landscape iPhones have no status bar.
  if (reported || !(navigator as { standalone?: boolean }).standalone) {
    return () => {};
  }

  let timer: number | undefined;
  const check = () => {
    const roomHeight = room.getBoundingClientRect().height;
    if (
      reported ||
      !matchMedia('(orientation: portrait)').matches ||
      roomHeight < screen.height
    ) {
      return;
    }
    reported = true;
    captureMessage('[call] view taller than screen', {
      level: 'warning',
      extra: {
        // Which of these are wrong decides the fix.
        roomHeight, // follows 100svh
        rootHeight: document.getElementById('root')?.clientHeight, // fixed, inset 0
        clientHeight: document.documentElement.clientHeight,
        innerHeight,
        visualViewportHeight: window.visualViewport?.height,
        visualViewportOffsetTop: window.visualViewport?.offsetTop,
        scrollY,
        screenHeight: screen.height,
        msSinceLoad: Math.round(performance.now()),
      },
    });
  };
  const observer = new ResizeObserver(() => {
    clearTimeout(timer);
    timer = window.setTimeout(check, SETTLE_MS);
  });
  observer.observe(room);

  return () => {
    observer.disconnect();
    clearTimeout(timer);
  };
}
