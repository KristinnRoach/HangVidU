import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  useContext,
  type Accessor,
  type ParentProps,
} from 'solid-js';

import { getAuthProviderProfileSeed, useAuth } from '@auth';
import { useP2PContext } from '@shared/p2p-context.js';
import { createRoomSignaling, onRoomMembershipLost } from '@realtime';
import { subscribe } from '@shared/events/index.js';
import {
  getAppReloadAllowed,
  holdAppReload,
} from '@shared/app-reload/index.js';
import { createScreenWakeLock } from '@shared/createScreenWakeLock';
import { NATIVE_RINGER_URL_PARAM } from '@shared/native-ringer-device';
import { getLoggedInUserProfile } from '../../stores/user-profile-store.js';
import type { MailboxInvite } from '../../../shared/user-mailbox/protocol';
import { ROOM_MEMBER_LIMIT } from '../../../shared/signaling/protocol';
import {
  CallHandshakeController,
  type IncomingCallNotificationDetails,
} from './call-handshake-controller.js';
import { createCallMedia, type CallMedia } from './call-media';
import type {
  CallHandshakeState,
  CallReconnectStatus,
  InviteOutcome,
  OutgoingCall,
  StartCallDetails,
} from './call-types.js';

type CallHandshakeContextValue = {
  startCall: (details: StartCallDetails) => Promise<void>;
  joinRoomLink: (
    roomId: string,
    localUID: string,
    localStream: MediaStream,
  ) => Promise<void>;
  hangUp: () => void;

  /** True while an app load opened from an Answer action is still joining the
   * call, so the normal UI doesn't flash first. */
  answeringOnLoad: Accessor<boolean>;
  /** Local media for the active call; undefined while idle or connecting. */
  media: Accessor<CallMedia | undefined>;
  callConversationId: Accessor<string | undefined>;
  inviteOutcome: Accessor<InviteOutcome | null>;
  reconnectStatus: Accessor<CallReconnectStatus>;
  incomingCall: Accessor<MailboxInvite | null>;
  outgoingCall: Accessor<OutgoingCall | null>;
  /** Calling this contact can't work: they're in the call, an add-invite is
   * already ringing, or the room is full. */
  isCallDisabled: (uid: string) => boolean;
  cancelOutgoing: () => void;
  acceptIncoming: () => void;
  declineIncoming: () => void;
};

const CallHandshakeContext = createContext<CallHandshakeContextValue>();
// Fallback if the answered invite never arrives (expired or already handled).
const ANSWER_ON_LOAD_TIMEOUT_MS = 10_000;

type IncomingCallNotificationOpenedPayload = IncomingCallNotificationDetails & {
  accept?: boolean;
  fromRinger?: boolean;
};

function optionalTimestamp(params: URLSearchParams): number | undefined {
  const rawTimestamp = params.get('timestamp');
  if (rawTimestamp == null) return undefined;
  const timestamp = Number(rawTimestamp);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function incomingCallNotificationDetailsFromParams(
  params: URLSearchParams,
): IncomingCallNotificationDetails | null {
  // call=1 marks an incoming-call link; without it, conversationId is a
  // plain open-conversation link handled by SWNavigation.
  if (params.get('call') !== '1') return null;
  const roomId = params.get('conversationId');
  const callInviteId = params.get('callInviteId');
  const callerId = params.get('callerId');
  if (!callInviteId || !roomId || !callerId) {
    console.warn('[call] ignored invalid incoming-call notification', {
      source: 'url',
      missing: [
        ...(!callInviteId ? ['callInviteId'] : []),
        ...(!roomId ? ['conversationId'] : []),
        ...(!callerId ? ['callerId'] : []),
      ],
    });
    return null;
  }

  return {
    callInviteId,
    roomId,
    callerId,
    joinRoomId: params.get('joinRoomId') || undefined,
    callerName: params.get('callerName') || undefined,
    audioOnly: params.get('audioOnly') === '1',
    startedAt: optionalTimestamp(params),
  };
}

function incomingCallNotificationDetailsFromPayload(
  payload: IncomingCallNotificationOpenedPayload,
): IncomingCallNotificationDetails | null {
  const callInviteId =
    typeof payload.callInviteId === 'string' ? payload.callInviteId : undefined;
  const roomId =
    typeof payload.roomId === 'string' ? payload.roomId : undefined;
  const callerId =
    typeof payload.callerId === 'string' ? payload.callerId : undefined;
  if (!callInviteId || !roomId || !callerId) {
    console.warn('[call] ignored invalid incoming-call notification', {
      source: 'event',
      missing: [
        ...(!callInviteId ? ['callInviteId'] : []),
        ...(!roomId ? ['roomId'] : []),
        ...(!callerId ? ['callerId'] : []),
      ],
    });
    return null;
  }
  return {
    callInviteId,
    roomId,
    callerId,
    joinRoomId:
      typeof payload.joinRoomId === 'string' ? payload.joinRoomId : undefined,
    callerName:
      typeof payload.callerName === 'string' ? payload.callerName : undefined,
    audioOnly: payload.audioOnly === true,
    startedAt:
      typeof payload.startedAt === 'number' ? payload.startedAt : undefined,
  };
}

export function CallHandshakeProvider(props: ParentProps) {
  const p2p = useP2PContext();
  const auth = useAuth();
  const [handshakeState, setHandshakeState] =
    createSignal<CallHandshakeState>(null);
  const [inviteOutcome, setInviteOutcome] = createSignal<InviteOutcome | null>(
    null,
  );
  const [reconnectStatus, setReconnectStatus] =
    createSignal<CallReconnectStatus>('connected');
  const [answeringOnLoad, setAnsweringOnLoad] = createSignal(false);
  const [callConversationId, setCallConversationId] = createSignal<string>();
  let releaseReloadHold: (() => void) | undefined;

  createScreenWakeLock(
    () => handshakeState() !== null || p2p.state() !== 'idle',
  );

  createEffect(() => {
    const isReloadBlockedByCall =
      handshakeState() !== null || p2p.state() !== 'idle';

    if (isReloadBlockedByCall && !releaseReloadHold) {
      releaseReloadHold = holdAppReload();
    } else if (!isReloadBlockedByCall && releaseReloadHold) {
      releaseReloadHold();
      releaseReloadHold = undefined;
    }
  });

  onCleanup(() => releaseReloadHold?.());

  createEffect(() => {
    document.documentElement.toggleAttribute(
      'data-call-active',
      p2p.state() !== 'idle',
    );
  });
  onCleanup(() => document.documentElement.removeAttribute('data-call-active'));

  // Call media belongs to the active call, not to the view showing it, so call
  // views can unmount and remount without stopping owned tracks. Active means
  // past connecting (including room-full/error states, which the call view
  // shows). The memo owns the media's effects: leaving that phase or unmounting
  // the provider disposes them, stopping owned tracks.
  const callActive = createMemo(() => {
    const state = p2p.state();
    return (
      state !== 'idle' &&
      state !== 'creating' &&
      state !== 'watching' &&
      state !== 'joining'
    );
  });
  const media = createMemo(() =>
    callActive() ? untrack(() => createCallMedia(p2p)) : undefined,
  );

  const controller = new CallHandshakeController({
    p2p,
    createSignaling: createRoomSignaling,
    getCallerName: () => {
      const profile = getLoggedInUserProfile();
      const seed = getAuthProviderProfileSeed();
      return (
        profile?.displayName ||
        profile?.username ||
        seed?.displayName ||
        seed?.username ||
        'Unknown'
      );
    },
    onStateChange: setHandshakeState,
    onInviteOutcome: setInviteOutcome,
    onReconnectStatus: setReconnectStatus,
    onCallConversationChange: setCallConversationId,
  });

  onCleanup(
    onRoomMembershipLost((roomId) => {
      if (p2p.room()?.roomId === roomId) controller.hangUp('membership-lost');
    }),
  );

  const incomingCall = (): MailboxInvite | null => {
    const state = handshakeState();
    return state && state.direction === 'incoming' ? state.call : null;
  };

  const outgoingCall = (): OutgoingCall | null => {
    const state = handshakeState();
    return state && state.direction === 'outgoing' ? state.call : null;
  };

  const value: CallHandshakeContextValue = {
    startCall: controller.startCall,
    joinRoomLink: controller.joinRoomLink,
    // Wrap so a click handler's MouseEvent can't leak in as the hangUp reason.
    hangUp: () => controller.hangUp('user'),
    answeringOnLoad,
    media,
    callConversationId,
    inviteOutcome,
    reconnectStatus,
    incomingCall,
    outgoingCall,
    isCallDisabled: (uid) => {
      const members = p2p.members();
      // Peer IDs are `uid:uuid` endpoints (endpointPeerId).
      if (members.some((id) => id.startsWith(`${uid}:`))) return true;
      return (
        p2p.state() !== 'idle' &&
        (handshakeState() !== null || members.length >= ROOM_MEMBER_LIMIT)
      );
    },
    cancelOutgoing: controller.cancelOutgoing,
    acceptIncoming: controller.acceptIncoming,
    declineIncoming: controller.declineIncoming,
  };

  // Re-attach the incoming-call listener whenever the logged-in user changes.
  // A one-shot init at mount missed the common case where login completes
  // AFTER mount (the listener never attached → no incoming-call dialog until a
  // reload). Keying on the uid avoids tearing down an active call on unrelated
  // auth-state updates (e.g. token refresh) that don't change the user.
  // Registered before notification auto-accept so controller.init() runs first.
  let attachedUid: string | null | undefined;
  createEffect(() => {
    const uid = auth.user()?.uid ?? null;
    if (uid === attachedUid) return;

    attachedUid = uid;
    if (uid) {
      controller.init();
    } else {
      controller.cleanup();
    }
  });

  // Auto-answer when the app was opened from an explicit "Accept"/"Answer"
  // action (SW or native Android ringer appends ?accept=1). No-ops on a plain
  // body click or if no matching invite arrives, falling back to the in-app
  // dialog.
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const hasAcceptMarker = params.get('accept') === '1';
    const initialNotificationDetails =
      incomingCallNotificationDetailsFromParams(params);
    // Ringer links don't say whether the call is audio-only, so their copy of
    // the invite would answer with the camera on. Answer the live invite instead.
    const [queuedNotificationDetails, setQueuedNotificationDetails] =
      createSignal<IncomingCallNotificationDetails | null>(
        params.get(NATIVE_RINGER_URL_PARAM) === '1'
          ? null
          : initialNotificationDetails,
      );
    const [wantAcceptCallInviteId, setWantAcceptCallInviteId] = createSignal<
      string | null
    >(
      hasAcceptMarker
        ? (initialNotificationDetails?.callInviteId ?? null)
        : null,
    );
    const initialAcceptCallInviteId = wantAcceptCallInviteId();
    if (initialAcceptCallInviteId) {
      setAnsweringOnLoad(true);
      const timeoutId = setTimeout(
        () => setAnsweringOnLoad(false),
        ANSWER_ON_LOAD_TIMEOUT_MS,
      );
      onCleanup(() => clearTimeout(timeoutId));
      createEffect(() => {
        if (!answeringOnLoad()) return;
        const signedOut =
          auth.isAuthInitialized() && !auth.isLoggedIn() && !auth.isLoggingIn();
        const stillAnswering =
          wantAcceptCallInviteId() === initialAcceptCallInviteId ||
          handshakeState()?.direction === 'accepting';
        if (signedOut || p2p.state() !== 'idle' || !stillAnswering) {
          setAnsweringOnLoad(false);
        }
      });
    }
    if (hasAcceptMarker) {
      // Strip the marker so a reload/back doesn't re-trigger the accept.
      params.delete('accept');
      const query = params.toString();
      window.history.replaceState(
        null,
        '',
        query
          ? `${window.location.pathname}?${query}`
          : window.location.pathname,
      );
    }

    const unsubscribeIncomingCallNotification = subscribe(
      'evt:call:notification:opened',
      (payload: IncomingCallNotificationOpenedPayload) => {
        const notificationDetails =
          incomingCallNotificationDetailsFromPayload(payload);
        if (!notificationDetails) return;
        batch(() => {
          if (!payload.fromRinger) {
            setQueuedNotificationDetails(notificationDetails);
          }
          if (payload.accept) {
            setWantAcceptCallInviteId(notificationDetails.callInviteId);
          }
        });
      },
    );
    onCleanup(() => unsubscribeIncomingCallNotification());

    createEffect(() => {
      if (!auth.user()?.uid) return;
      const notificationDetails = queuedNotificationDetails();
      if (!notificationDetails) return;
      setQueuedNotificationDetails(null);
      // Batch show + auto-accept so CallDialogs never mounts an incoming-call
      // prompt or starts the in-app ringtone before transitioning to accepting.
      batch(() => {
        controller.showIncomingCallFromNotification(notificationDetails);
        if (
          untrack(wantAcceptCallInviteId) ===
            notificationDetails.callInviteId &&
          untrack(incomingCall)?.callInviteId ===
            notificationDetails.callInviteId
        ) {
          setWantAcceptCallInviteId(null);
          controller.acceptIncoming();
        }
      });
    });

    createEffect(() => {
      const call = incomingCall();
      const callInviteId = wantAcceptCallInviteId();
      if (callInviteId && call?.callInviteId === callInviteId) {
        setWantAcceptCallInviteId(null);
        controller.acceptIncoming();
      }
    });
  }

  if (typeof window !== 'undefined') {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (p2p.state() === 'idle' || getAppReloadAllowed()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const handlePageHide = () => controller.cleanup();
    createEffect(() => {
      if (p2p.state() === 'idle') return;
      window.addEventListener('beforeunload', handleBeforeUnload);
      onCleanup(() =>
        window.removeEventListener('beforeunload', handleBeforeUnload),
      );
    });
    window.addEventListener('pagehide', handlePageHide);
    onCleanup(() => {
      window.removeEventListener('pagehide', handlePageHide);
      controller.cleanup();
    });
  } else {
    onCleanup(() => controller.cleanup());
  }

  return (
    <CallHandshakeContext.Provider value={value}>
      {props.children}
    </CallHandshakeContext.Provider>
  );
}

export function useCallHandshake(): CallHandshakeContextValue {
  const ctx = useContext(CallHandshakeContext);
  if (!ctx) {
    throw new Error(
      'useCallHandshake must be used inside CallHandshakeProvider',
    );
  }
  return ctx;
}
