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
} = require('./push-notifications/register-native-push-token-handler');
const {
  handleRemoveNativePushToken,
} = require('./push-notifications/remove-native-push-token-handler');
const {
  handleCreateNativePushPairingCode,
} = require('./push-notifications/create-native-push-pairing-code-handler');
const {
  handleCompleteNativePushPairing,
} = require('./push-notifications/complete-native-push-pairing-handler');
const {
  handleGetNativePushPairingStatus,
} = require('./push-notifications/get-native-push-pairing-status-handler');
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

exports.createNativePushPairingCode = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleCreateNativePushPairingCode,
);

exports.completeNativePushPairing = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleCompleteNativePushPairing,
);

exports.getNativePushPairingStatus = onRequest(
  {
    cors: true,
    region: REGION,
  },
  handleGetNativePushPairingStatus,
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
