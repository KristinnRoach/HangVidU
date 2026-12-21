import { describe, expect, it, vi } from 'vite-plus/test';
import { attachReactions } from './attachReactions.js';

describe('attachReactions', () => {
  it('ignores gestures on icons inside download links and buttons', () => {
    const element = document.createElement('div');
    element.innerHTML =
      '<a download><svg><path/></svg></a><button><span>Retry</span></button>';
    const onChange = vi.fn();
    const cleanup = attachReactions(element, 'attachment', 'user-1', onChange);
    for (const target of element.querySelectorAll('path, span')) {
      const type = 'ontouchstart' in window ? 'touchend' : 'click';
      target.dispatchEvent(new Event(type, { bubbles: true }));
      target.dispatchEvent(new Event(type, { bubbles: true }));
    }
    cleanup();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('toggles the default reaction on double click', () => {
    const element = document.createElement('div');
    const onChange = vi.fn();
    attachReactions(element, 'message-1', 'user-1', onChange);
    const tap = () =>
      element.dispatchEvent(
        new Event('ontouchstart' in window ? 'touchend' : 'click', {
          bubbles: true,
          cancelable: true,
        }),
      );

    tap();
    tap();
    expect(element.querySelector('.reaction-badge')?.textContent).toBe('❤️');
    expect(onChange).toHaveBeenLastCalledWith({
      messageId: 'message-1',
      userId: 'user-1',
      reactionKey: 'heart',
    });

    tap();
    tap();
    expect(element.querySelector('.message-reactions')?.hidden).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith({
      messageId: 'message-1',
      userId: 'user-1',
      reactionKey: null,
    });
  });
});
