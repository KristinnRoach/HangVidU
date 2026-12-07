const { onRequest } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');

const { REGION } = require('./push-notifications/config');
const {
  handleHealthCheck,
} = require('./push-notifications/health-check-handler');
const {
  handleRegisterPushSubscription,
} = require('./push-notifications/register-push-subscription-handler');
const {
  handleRemovePushSubscription,
} = require('./push-notifications/remove-push-subscription-handler');
const {
  handleRegisterNativePushToken,
} = require('./push-notifications/ringer/register-native-push-token-handler');
const {
  handleRemoveNativePushToken,
} = require('./push-notifications/ringer/remove-native-push-token-handler');
const {
  handleStartNativePushPairing,
} = require('./push-notifications/ringer/start-native-push-pairing-handler');
const {
  handleGetNativePushPairingSession,
} = require('./push-notifications/ringer/get-native-push-pairing-session-handler');
const {
  handleApproveNativePushPairing,
} = require('./push-notifications/ringer/approve-native-push-pairing-handler');
const {
  handleDeclineNativeCall,
} = require('./push-notifications/ringer/decline-native-call-handler');
const {
  handleSendCallNotification,
} = require('./push-notifications/send-call-notification-handler');
const {
  handleSendMessageNotification,
} = require('./push-notifications/send-message-notification-handler');

initializeApp();

exports.registerPushSubscription = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleRegisterPushSubscription,
);

exports.removePushSubscription = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleRemovePushSubscription,
);

exports.registerNativePushToken = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleRegisterNativePushToken,
);

exports.removeNativePushToken = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleRemoveNativePushToken,
);

exports.declineNativeCall = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleDeclineNativeCall,
);

exports.startNativePushPairing = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleStartNativePushPairing,
);

exports.getNativePushPairingSession = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleGetNativePushPairingSession,
);

exports.approveNativePushPairing = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleApproveNativePushPairing,
);

exports.sendCallNotification = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleSendCallNotification,
);

exports.healthCheck = onRequest(handleHealthCheck);

exports.sendMessageNotification = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleSendMessageNotification,
);
