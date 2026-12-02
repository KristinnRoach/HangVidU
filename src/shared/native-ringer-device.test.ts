import { beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  clearNativeRinger,
  consumeNativeRingerUrlMarker,
  hasNativeRinger,
  markNativeRinger,
} from './native-ringer-device';

describe('native ringer device flag', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('is unset by default and set once', () => {
    expect(hasNativeRinger()).toBe(false);
    expect(markNativeRinger()).toBe(true);
    expect(markNativeRinger()).toBe(false);
    expect(hasNativeRinger()).toBe(true);
    clearNativeRinger();
    expect(hasNativeRinger()).toBe(false);
  });

  it('consumes the Ringer URL marker and keeps other params', () => {
    window.history.replaceState(
      null,
      '',
      '/?call=1&ringer=1&conversationId=room-1#x',
    );

    expect(consumeNativeRingerUrlMarker()).toBe(true);
    expect(hasNativeRinger()).toBe(true);
    expect(window.location.search).toBe('?call=1&conversationId=room-1');
    expect(window.location.hash).toBe('#x');
  });

  it('ignores URLs without the marker', () => {
    window.history.replaceState(null, '', '/?call=1');

    expect(consumeNativeRingerUrlMarker()).toBe(false);
    expect(hasNativeRinger()).toBe(false);
    expect(window.location.search).toBe('?call=1');
  });
});
