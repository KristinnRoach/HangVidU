import { VIBRATION_PATTERNS } from '../haptic/vibration-patterns.js';

const NOTIFICATION_ICON_PATH = 'icons/play-arrows-v1/icon-192.png';

/**
 * Call pushes that should behave like active ringing notifications.
 */
export function isIncomingCallType(type) {
  return type === 'incoming_call';
}

/** The call was answered or declined on another of the user's devices. */
function isCallHandledType(type) {
  return type === 'call_answered' || type === 'call_declined';
}

function isCallLifecycleType(type) {
  return (
    isIncomingCallType(type) ||
    type === 'missed_call' ||
    isCallHandledType(type)
  );
}

/**
 * Returns the action buttons shown on the native notification.
 */
export function getNotificationActions(type) {
  if (isIncomingCallType(type)) {
    return [
      {
        action: 'accept',
        title: 'Accept',
      },
    ];
  }

  if (type === 'message') {
    return [
      {
        action: 'view',
        title: 'View',
      },
    ];
  }

  return [];
}

/**
 * Stable notification tag used for replacement and deduplication.
 */
export function getNotificationTag(data) {
  if (isCallLifecycleType(data?.type) && data?.notificationId) {
    return `call_${data.notificationId}`;
  }

  if (isCallLifecycleType(data?.type) && data?.roomId) {
    return `call_${data.roomId}`;
  }

  if (data?.type === 'message' && data?.senderId) {
    return `message_${data.senderId}`;
  }

  return undefined;
}

/**
 * Maps notification kind to haptic behavior.
 */
export function getVibrationPattern(type) {
  return VIBRATION_PATTERNS[type] || VIBRATION_PATTERNS.default;
}

/**
 * Converts a normalized push payload into Notification API presentation options.
 */
export function buildNotificationPresentation(payload, baseUrl) {
  const data = payload?.data || {};
  const title = payload?.title || 'Notification';
  const tag = getNotificationTag(data);
  const actions = getNotificationActions(data.type);
  const iconUrl = `${baseUrl}${NOTIFICATION_ICON_PATH}`;

  return {
    title,
    tag,
    actions,
    options: {
      body: payload?.body || 'Tap to open HangVidU',
      icon: iconUrl,
      badge: iconUrl,
      data,
      ...(tag ? { tag } : {}),
      requireInteraction: false,
      // isIncomingCallType(data.type) || data.type === 'message', // TEMP requireInteraction on 'message' until Android issues resolved - Reconsider when working
      // Re-alert (sound/vibrate/heads-up) when a tagged notification is replaced.
      // Without this, the 2nd+ message from the same sender (same tag) updates
      // silently on Android even on an Alerting channel.
      renotify: data.type === 'message' && Boolean(tag),
      actions,
      // `silent` and `vibrate` together make showNotification() throw.
      ...(isCallHandledType(data.type)
        ? { silent: true }
        : { vibrate: getVibrationPattern(data.type) }),
    },
  };
}
