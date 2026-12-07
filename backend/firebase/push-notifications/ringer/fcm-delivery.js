const { getDatabase } = require('firebase-admin/database');
const { getMessaging } = require('firebase-admin/messaging');

const { buildPushTopic } = require('../notification-payload-builder');
const { maskSubscriptionKey } = require('../subscription-ownership-store');

const FCM_TTL_MS = {
  incoming_call: 30 * 1000,
  missed_call: 300 * 1000,
  default: 60 * 1000,
};

const FCM_MULTICAST_LIMIT = 500;

const STALE_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

function getFcmTtlMs(type) {
  return FCM_TTL_MS[type] || FCM_TTL_MS.default;
}

/**
 * Serializes a normalized call payload into FCM's all-string data map.
 * Sending data-only messages lets Android's FirebaseMessagingService wake
 * immediately in the background to start or cancel call ringing.
 */
function buildFcmDataMap(payload) {
  const result = {};

  if (payload?.title != null) {
    result.title = String(payload.title);
  }
  if (payload?.body != null) {
    result.body = String(payload.body);
  }

  for (const [key, value] of Object.entries(payload?.data || {})) {
    if (value !== undefined && value !== null) {
      result[key] = String(value);
    }
  }

  return result;
}

/**
 * Builds Android FCM delivery options. Both incoming_call and missed_call use
 * high priority so ring cancellation is not deferred while the phone is in Doze.
 */
function buildAndroidCallConfig(payload) {
  const collapseKey = payload?.data?.notificationId
    ? buildPushTopic(payload.data.notificationId)
    : undefined;

  return {
    priority: 'high',
    ttl: getFcmTtlMs(payload?.data?.type),
    ...(collapseKey ? { collapseKey } : {}),
  };
}

function createFcmCallSender({
  getDatabase: getDb = getDatabase,
  getMessaging: getMsg = getMessaging,
  now: getNow = Date.now,
} = {}) {
  return async function sendFcmCallToUser(userId, payload) {
    const db = getDb();
    const tokensSnapshot = await db
      .ref(`users/${userId}/nativePushTokens`)
      .once('value');
    const tokensData = tokensSnapshot.val();

    if (!tokensData) {
      return {
        sent: false,
        reason: 'no-tokens',
        totalTokens: 0,
        successCount: 0,
        failureCount: 0,
        failures: [],
      };
    }

    const entries = Object.entries(tokensData).filter(
      ([, value]) =>
        typeof value?.token === 'string' && value.token.trim() !== '',
    );

    if (entries.length === 0) {
      return {
        sent: false,
        reason: 'no-tokens',
        totalTokens: 0,
        successCount: 0,
        failureCount: 0,
        failures: [],
      };
    }

    const messaging = getMsg();
    const data = buildFcmDataMap(payload);
    const android = buildAndroidCallConfig(payload);
    const successKeys = [];
    const staleKeys = [];
    const failureDetails = [];

    for (
      let offset = 0;
      offset < entries.length;
      offset += FCM_MULTICAST_LIMIT
    ) {
      const batch = entries.slice(offset, offset + FCM_MULTICAST_LIMIT);
      const tokens = batch.map(([, value]) => value.token.trim());

      try {
        const batchResponse = await messaging.sendEachForMulticast({
          tokens,
          data,
          android,
        });

        batchResponse.responses.forEach((response, index) => {
          const [key] = batch[index];
          if (response.success) {
            successKeys.push(key);
            return;
          }

          const code = response.error?.code || null;
          const message = response.error?.message || null;
          failureDetails.push({ key, code, message });

          if (code && STALE_TOKEN_ERROR_CODES.has(code)) {
            staleKeys.push(key);
          }
        });
      } catch (error) {
        for (const [key] of batch) {
          failureDetails.push({
            key,
            code: error?.code || null,
            message: error?.message || 'FCM batch delivery failed',
          });
        }
      }
    }

    const updates = {};
    const now = getNow();
    successKeys.forEach((key) => {
      updates[`users/${userId}/nativePushTokens/${key}/lastUsed`] = now;
    });

    if (staleKeys.length > 0) {
      const ownerSnapshots = await Promise.all(
        staleKeys.map((key) =>
          db.ref(`nativePushTokenOwners/${key}`).once('value'),
        ),
      );
      staleKeys.forEach((key, index) => {
        updates[`users/${userId}/nativePushTokens/${key}`] = null;
        if (ownerSnapshots[index].val() === userId) {
          updates[`nativePushTokenOwners/${key}`] = null;
        }
      });
    }

    if (Object.keys(updates).length > 0) {
      await db.ref().update(updates);
    }

    if (staleKeys.length > 0) {
      console.log(`[Push] Removed ${staleKeys.length} stale native tokens`);
    }

    const successCount = successKeys.length;
    const failureCount = failureDetails.length;
    const failures = failureDetails.map((failure) => ({
      channel: 'fcm',
      tokenKey: maskSubscriptionKey(failure.key),
      code: failure.code,
      message: failure.message,
    }));

    console.log(
      `[Push] FCM call sent to ${userId} — success: ${successCount}, failed: ${failureCount}`,
    );
    if (failures.length > 0) {
      console.warn('[Push] FCM delivery failure details:', {
        userId,
        payloadType: payload?.data?.type || 'unknown',
        roomId: payload?.data?.roomId || null,
        failures,
      });
    }

    return {
      sent: successCount > 0,
      reason: successCount > 0 ? 'sent' : 'all-deliveries-failed',
      totalTokens: entries.length,
      successCount,
      failureCount,
      failures,
    };
  };
}

const sendFcmCallToUser = createFcmCallSender();

module.exports = {
  buildAndroidCallConfig,
  buildFcmDataMap,
  createFcmCallSender,
  getFcmTtlMs,
  sendFcmCallToUser,
};
