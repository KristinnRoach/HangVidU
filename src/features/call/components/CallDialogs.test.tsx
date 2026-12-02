import { render, screen } from '@solidjs/testing-library';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { markNativeRinger } from '@shared/native-ringer-device';
import { CallDialogs } from './CallDialogs';

const mocks = vi.hoisted(() => ({
  playIncoming: vi.fn(),
}));

vi.mock('../audio/ringtone-manager', () => ({
  ringtoneManager: {
    playIncoming: mocks.playIncoming,
    playOutgoing: vi.fn(),
    playBusy: vi.fn(),
    stop: vi.fn(),
  },
}));

vi.mock('@shared/utils/ui-utils/call-indicators', () => ({
  callIndicators: {
    startCallIndicators: vi.fn(),
    stopCallIndicators: vi.fn(),
  },
}));

vi.mock('../call-handshake.js', () => ({
  useCallHandshake: () => ({
    outgoingCall: () => null,
    inviteOutcome: () => null,
    incomingCall: () => ({
      callInviteId: 'invite-1',
      roomId: 'room-1',
      callerId: 'caller-id',
      calleeId: 'callee-id',
      callerName: 'Alice',
      startedAt: 0,
    }),
    acceptIncoming: vi.fn(),
    declineIncoming: vi.fn(),
    cancelOutgoing: vi.fn(),
  }),
}));

describe('CallDialogs incoming call', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.playIncoming.mockReset();
  });

  it('rings and prompts in the app by default', () => {
    render(() => <CallDialogs />);

    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(mocks.playIncoming).toHaveBeenCalledTimes(1);
  });

  it('leaves ringing to the Android Ringer on a phone that has it', () => {
    markNativeRinger();

    render(() => <CallDialogs />);

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mocks.playIncoming).not.toHaveBeenCalled();
  });
});
