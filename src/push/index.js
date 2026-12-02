import {
  dispatchCommand,
  handleCommand,
  subscribe,
} from '@shared/events/index.js';
import {
  consumeNativeRingerUrlMarker,
  markNativeRinger,
} from '@shared/native-ringer-device';
import { createSingleFlightSetup } from '@shared/utils/create-single-flight-setup.js';
import {
  getPushNotifications,
  initPushNotifications,
} from './push-notifications.js';

export {
  PushNotifications,
  getPushNotifications,
  initPushNotifications,
} from './push-notifications.js';

// Self-contained Android ringer pairing helper (optional companion app).
export {
  NATIVE_RINGER_PAIR_PARAM,
  NATIVE_RINGER_SESSION_PATTERN,
  approveNativeRingerPairing,
  getNativeRingerPairingSession,
} from './native-ringer-pairing';

// Re-registers the push subscription so the backend learns this browser now
// sits on a phone with the Android Ringer. Login registration also sends it.
function reRegisterIfEnabled() {
  const push = getPushNotifications();
  if (!push?.isEnabled) return;
  push.enable().catch((e) => {
    console.warn('[Push Notifications] re-register failed:', e);
  });
}

/** Called when Ringer pairing is approved in this browser. */
export function markNativeRingerDevice() {
  if (markNativeRinger()) reRegisterIfEnabled();
}

async function dismissAllNotifications() {
  try {
    await getPushNotifications()?.dismissAllNotifications?.();
  } catch (error) {
    console.warn(
      '[Push Notifications] Failed to dismiss notifications:',
      error,
    );
  }
}

/**
 * Registers app-level command handlers for push notifications.
 * See the setup contract in `createSingleFlightSetup`.
 *
 * @type {() => Promise<() => void>}
 */
export const setup = createSingleFlightSetup({
  label: '[push-notifications]',
  register: (signal) => {
    if (typeof document !== 'undefined') {
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.visibilityState === 'visible') {
            void dismissAllNotifications();
          }
        },
        { signal },
      );
    }

    handleCommand(
      'cmd:push:subscription:disable',
      async () => {
        try {
          await getPushNotifications()?.disable?.();
        } catch (e) {
          console.warn('[PUSH] Failed to disable notifications:', e);
        }
      },
      { signal },
    );

    subscribe(
      'evt:auth:session:logged-in',
      async () => {
        const result = await getPushNotifications()
          ?.ensureEnabledIfGranted()
          ?.catch((e) => {
            console.warn('[Push Notifications] setup failed:', e);
            return { state: 'error' };
          });
        if (result?.state === 'prompt-needed') {
          try {
            dispatchCommand('cmd:app-notifications:show:enable-push');
          } catch (e) {
            console.warn(
              '[Push Notifications] enable-push prompt dispatch failed:',
              e,
            );
          }
        }
      },
      { signal },
    );

    // The SW re-subscribes on pushsubscriptionchange but can't authenticate to the
    // backend itself; it pings us to re-register the new endpoint via enable().
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener(
        'message',
        (event) => {
          if (event.data?.type === 'PUSH_SUBSCRIPTION_CHANGED') {
            getPushNotifications()
              ?.enable()
              ?.catch((e) => {
                console.warn('[Push Notifications] re-register failed:', e);
              });
          } else if (
            event.data?.type === 'PUSH_NOTIFICATION_SHOWN' &&
            document.visibilityState === 'visible'
          ) {
            void dismissAllNotifications();
          }
        },
        { signal },
      );
    }

    // Push reacts to call facts — the call feature doesn't know push exists.
    // Payload is the call's { calleeId, roomId, callerId, callerName }.
    const toSendArgs = (call) => ({
      targetUserId: call.calleeId,
      callInviteId: call.callInviteId,
      roomId: call.roomId,
      joinRoomId: call.joinRoomId,
      callerId: call.callerId,
      callerName: call.callerName,
    });

    subscribe(
      'evt:call:invite:sent',
      (call) => {
        getPushNotifications()
          ?.sendIncomingCall(toSendArgs(call))
          ?.catch((err) =>
            console.error('Error sending incoming call notification:', err),
          );
      },
      { signal },
    );

    subscribe(
      'evt:call:invite:unanswered',
      (call) => {
        getPushNotifications()
          ?.sendMissedCall(toSendArgs(call))
          ?.catch((err) =>
            console.error('Error sending missed call notification:', err),
          );
      },
      { signal },
    );

    subscribe(
      'evt:call:invite:handled',
      (event) => {
        void getPushNotifications()?.sendCallHandled(event);
      },
      { signal },
    );

    subscribe(
      'evt:conversation:message:sent',
      (message) => {
        getPushNotifications()
          ?.sendMessageNotification(message)
          ?.catch((err) =>
            console.error('Error sending message notification:', err),
          );
      },
      { signal },
    );
  },
  start: async () => {
    const markedFromUrl = consumeNativeRingerUrlMarker();
    await initPushNotifications();
    if (markedFromUrl) reRegisterIfEnabled();
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      await dismissAllNotifications();
    }
  },
});
