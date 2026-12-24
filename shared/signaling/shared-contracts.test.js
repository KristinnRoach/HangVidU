import { describe, expect, it } from 'vite-plus/test';
import { classifyMessageActivity } from '../../shared/conversation-channel/protocol';
import { isMailboxEnvelope } from '../../shared/user-mailbox/protocol';
import { isClientMessage } from '../../shared/signaling/protocol';
import { convertToEnglishLetters } from '../../shared/utils/transliteration';

describe('shared contracts', () => {
  it('folds decomposed accents like precomposed accents', () => {
    expect(convertToEnglishLetters('a\u0301o\u0308')).toBe('ao');
    expect(convertToEnglishLetters('áö')).toBe('ao');
  });

  it('rejects contact request envelopes with malformed fromName', () => {
    expect(
      isMailboxEnvelope({
        t: 'contact_request',
        fromId: 'alice',
        fromName: 42,
        createdAt: 1,
      }),
    ).toBe(false);
  });

  it('classifies messages and call events with silent default', () => {
    expect(classifyMessageActivity('text')).toBe('message');
    expect(classifyMessageActivity('file')).toBe('message');
    expect(classifyMessageActivity('system', 'call.unanswered')).toBe(
      'missed_call',
    );
    expect(classifyMessageActivity('system', 'call.busy')).toBe('missed_call');
    expect(classifyMessageActivity('system', 'call.completed')).toBe('silent');
    expect(classifyMessageActivity('system', 'call.declined')).toBe('silent');
    expect(classifyMessageActivity('system', null)).toBe('silent');
  });

  it('validates mailbox activity envelopes by category', () => {
    expect(
      isMailboxEnvelope({
        t: 'activity',
        conversationId: 'c1',
        category: 'missed_call',
        sentAt: 1000,
      }),
    ).toBe(true);
    expect(
      isMailboxEnvelope({
        t: 'activity',
        conversationId: 'c1',
        category: 'other',
        sentAt: 1000,
      }),
    ).toBe(false);
    expect(
      isMailboxEnvelope({
        t: 'activity',
        conversationId: 'c1',
        senderId: 'alice',
        sentAt: 1000,
      }),
    ).toBe(false);
  });

  it('accepts addressed ICE-restart relay messages', () => {
    expect(
      isClientMessage({
        t: 'relay',
        to: 'peer-b',
        channel: 'ice-restart',
        data: { requestId: 'restart-1' },
      }),
    ).toBe(true);
  });
});
