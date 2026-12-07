// These links are built by installed HangVidU Ringer apps (HangViduUrlBuilder).
// Changing the params they use breaks phones that can't easily be updated; add
// new names alongside old ones instead. call-handshake.test.jsx and
// SWNavigation.test.jsx pin how the call and missed-call links are opened.
import { beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  consumeNativeRingerUrlMarker,
  hasNativeRinger,
} from '@shared/native-ringer-device';
import {
  NATIVE_RINGER_PAIR_PARAM,
  NATIVE_RINGER_SESSION_PATTERN,
} from './native-ringer-pairing';

const ringerSessionId = 'Ab9-_'.repeat(8) + 'xyz';
const ringerLinks = {
  pair: `/?pairRinger=${ringerSessionId}`,
  answer:
    '/?call=1&conversationId=room-1&callInviteId=invite-1&joinRoomId=join-1&callerId=kid-uid&callerName=Kid%20Name&timestamp=1700000000000&accept=1&ringer=1',
  missedInRoom: '/?conversationId=room-1&ringer=1',
  missedFromContact: '/?contact=kid-uid&ringer=1',
};

describe('Ringer links', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('reads the pairing session from ?pairRinger=', () => {
    const params = new URLSearchParams(ringerLinks.pair.slice(1));
    const sessionId = params.get(NATIVE_RINGER_PAIR_PARAM);
    expect(sessionId).toBe(ringerSessionId);
    expect(NATIVE_RINGER_SESSION_PATTERN.test(sessionId ?? '')).toBe(true);
  });

  it.each([
    ringerLinks.answer,
    ringerLinks.missedInRoom,
    ringerLinks.missedFromContact,
  ])('marks this browser as a Ringer phone from %s', (link) => {
    window.history.replaceState(null, '', link);

    expect(consumeNativeRingerUrlMarker()).toBe(true);
    expect(hasNativeRinger()).toBe(true);
    expect(new URLSearchParams(window.location.search).has('ringer')).toBe(
      false,
    );
  });
});
