const crypto = require('node:crypto');

/**
 * Builds a Web Push-safe topic from a notification identity.
 */
function buildPushTopic(notificationId) {
  if (!notificationId) return undefined;
  return crypto
    .createHash('sha256')
    .update(notificationId)
    .digest('base64url')
    .slice(0, 32);
}

// Sent by the callee's own client after answering or declining, so their
// Android Ringer stops ringing. FCM-only: Web Push would show a notification.
const RINGER_STOP_TYPES = new Set(['call_answered', 'call_declined']);

function isRingerStopType(type) {
  return RINGER_STOP_TYPES.has(type);
}

function resolveCallNotificationType(type) {
  if (!type) {
    return 'incoming_call';
  }

  if (
    type === 'incoming_call' ||
    type === 'missed_call' ||
    isRingerStopType(type)
  ) {
    return type;
  }

  const error = new Error(`Unsupported call notification type: ${type}`);
  error.statusCode = 400;
  throw error;
}

function isIncomingCallType(type) {
  return type === 'incoming_call';
}

/**
 * Normalizes call-like input into the payload shape expected by the service worker.
 */
function buildCallPayload(callData = {}) {
  const type = resolveCallNotificationType(callData.type);
  if (isRingerStopType(type)) {
    return {
      title: '',
      body: '',
      data: {
        type,
        ...(callData.callInviteId
          ? { callInviteId: callData.callInviteId }
          : {}),
        roomId: callData.roomId || '',
        callerId: callData.callerId || '',
        targetUserId: callData.targetUserId || '',
        timestamp: Date.now().toString(),
      },
    };
  }
  const notificationId =
    callData.notificationId ||
    `${callData.roomId || 'call'}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
  const title =
    type === 'missed_call'
      ? `Missed call from ${callData.callerName || 'Someone'}`
      : `Incoming call from ${callData.callerName || 'Someone'}`;
  const body = type === 'missed_call' ? 'Tap to call back' : 'Tap to answer';

  return {
    title,
    body,
    data: {
      type,
      ...(type === 'incoming_call' && callData.callInviteId
        ? { callInviteId: callData.callInviteId }
        : {}),
      ...(type === 'incoming_call' && callData.joinRoomId
        ? { joinRoomId: callData.joinRoomId }
        : {}),
      roomId: callData.roomId || '',
      callerId: callData.callerId || '',
      callerName: callData.callerName || 'Unknown caller',
      targetUserId: callData.targetUserId || '',
      notificationId,
      timestamp: Date.now().toString(),
    },
  };
}

/**
 * Builds the message notification payload sent from the RTDB trigger.
 */
function buildMessagePayload(messageData = {}) {
  return {
    title: messageData.senderName || 'Someone',
    body: messageData.messagePreview || 'Sent you a message',
    data: {
      type: 'message',
      senderId: messageData.senderId || '',
      senderName: messageData.senderName || 'Someone',
      messagePreview: messageData.messagePreview || '',
      conversationId: messageData.conversationId || '',
      conversationKind: messageData.conversationKind || '',
      timestamp: Date.now().toString(),
    },
  };
}

module.exports = {
  buildCallPayload,
  buildMessagePayload,
  buildPushTopic,
  isIncomingCallType,
  isRingerStopType,
};
