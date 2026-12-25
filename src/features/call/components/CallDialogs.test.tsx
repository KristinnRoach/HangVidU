import { render, screen } from '@solidjs/testing-library';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { markNativeRinger } from '@shared/native-ringer-device';
import type { InviteOutcome } from '../call-types';
import { CallDialogs } from './CallDialogs';

const mocks = vi.hoisted(() => ({
  playIncoming: vi.fn(),
  playBusy: vi.fn(),
  inviteOutcome: null as InviteOutcome | null,
  incomingCall: null as object | null,
}));

const incomingCall = {
  callInviteId: 'invite-1',
  roomId: 'room-1',
  callerId: 'caller-id',
  calleeId: 'callee-id',
  callerName: 'Alice',
  startedAt: 0,
};

vi.mock('../audio/ringtone-manager', () => ({
  ringtoneManager: {
    playIncoming: mocks.playIncoming,
    playOutgoing: vi.fn(),
    playBusy: mocks.playBusy,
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
    inviteOutcome: () => mocks.inviteOutcome,
    incomingCall: () => mocks.incomingCall,
    acceptIncoming: vi.fn(),
    declineIncoming: vi.fn(),
    cancelOutgoing: vi.fn(),
  }),
}));

beforeEach(() => {
  localStorage.clear();
  mocks.playIncoming.mockReset();
  mocks.playBusy.mockReset();
  mocks.inviteOutcome = null;
  mocks.incomingCall = null;
});

describe('CallDialogs incoming call', () => {
  beforeEach(() => {
    mocks.incomingCall = incomingCall;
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

describe('CallDialogs invite outcome', () => {
  it.each([
    ['declined', 'Bob declined', 0],
    ['unanswered', 'No answer from Bob', 0],
    ['busy', 'Contact is busy', 1],
  ] as const)('tells the caller about %s', (result, title, busyTones) => {
    mocks.inviteOutcome = { call: { calleeName: 'Bob' }, result };

    render(() => <CallDialogs />);

    expect(screen.getByRole('alertdialog', { name: title })).toBeTruthy();
    expect(mocks.playBusy).toHaveBeenCalledTimes(busyTones);
  });

  it('leaves add-to-call outcomes to the call view', () => {
    mocks.inviteOutcome = {
      call: { calleeName: 'Bob', joinRoomId: 'room-1' },
      result: 'declined',
    };

    render(() => <CallDialogs />);

    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('gives way to an incoming call', () => {
    mocks.inviteOutcome = { call: { calleeName: 'Bob' }, result: 'unanswered' };
    mocks.incomingCall = incomingCall;

    render(() => <CallDialogs />);

    expect(screen.getByRole('alertdialog').textContent).toContain('Alice');
  });
});
