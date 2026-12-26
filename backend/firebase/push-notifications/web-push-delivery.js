const { getDatabase } = require('firebase-admin/database');

const { ensureWebPushConfigured, webpush } = require('./config');
const { buildPushTopic } = require('./notification-payload-builder');
const { maskSubscriptionKey } = require('./subscription-ownership-store');

const PUSH_TTL_SECONDS = {
  incoming_call: 30,
  missed_call: 300,
  call_answered: 300,
  call_declined: 300,
  message: 3600,
  default: 60,
};

// User-visible, time-sensitive pushes that must wake the device immediately even
// in Doze. Normal-urgency pushes are deferred to a Doze maintenance window (or
// dropped past TTL), which is why messages were unreliable on Android while calls
// were fine. missed_call is a deferrable follow-up, so it stays normal.
const HIGH_URGENCY_TYPES = new Set([
  'incoming_call',
  'call_answered',
  'call_declined',
  'message',
]);

function getPushTtlSeconds(type) {
  return PUSH_TTL_SECONDS[type] || PUSH_TTL_SECONDS.default;
}

function getPushUrgency(type) {
  return HIGH_URGENCY_TYPES.has(type) ? 'high' : 'normal';
}

/**
 * Sends a normalized push payload to all stored subscriptions for one user.
 *
 * `skipNativeRingerDevices` (a promise, so other subscriptions don't wait on
 * it) resolves true once every Android Ringer has taken the call push. Browsers
 * on Ringer phones (`deviceInfo.nativeRinger`) are then skipped so they don't
 * show a second call alert; if any Ringer push failed they still get it.
 *
 * `excludeEndpoint` is the browser that sent the push about its own action.
 */
async function sendWebPushToUser(
  userId,
  payload,
  { skipNativeRingerDevices = Promise.resolve(false), excludeEndpoint } = {},
) {
  ensureWebPushConfigured();

  const db = getDatabase();
  const subscriptionsSnapshot = await db
    .ref(`users/${userId}/pushSubscriptions`)
    .once('value');
  const subscriptionsData = subscriptionsSnapshot.val();

  if (!subscriptionsData) {
    console.log(`[Push] No subscriptions for user ${userId}, skipping`);
    return {
      sent: false,
      reason: 'no-subscriptions',
      totalSubscriptions: 0,
      successCount: 0,
      failureCount: 0,
      failures: [],
    };
  }

  const entries = Object.entries(subscriptionsData).filter(
    ([, value]) =>
      value?.subscription?.endpoint &&
      value.subscription.endpoint !== excludeEndpoint,
  );

  if (entries.length === 0) {
    console.log(`[Push] No valid subscriptions for user ${userId}, skipping`);
    return {
      sent: false,
      reason: 'no-valid-subscriptions',
      totalSubscriptions: 0,
      successCount: 0,
      failureCount: 0,
      failures: [],
    };
  }

  const payloadJson = JSON.stringify(payload);
  const successKeys = [];
  const staleKeys = [];
  const skippedKeys = [];
  const failureDetails = [];

  await Promise.all(
    entries.map(async ([key, value]) => {
      if (
        value.deviceInfo?.nativeRinger === true &&
        (await skipNativeRingerDevices)
      ) {
        skippedKeys.push(key);
        return;
      }
      try {
        await webpush.sendNotification(value.subscription, payloadJson, {
          TTL: getPushTtlSeconds(payload.data?.type),
          urgency: getPushUrgency(payload.data?.type),
          // An undelivered push about the same call is replaced, not queued.
          topic: buildPushTopic(payload.data?.notificationId),
        });
        successKeys.push(key);
      } catch (error) {
        const statusCode = error.statusCode || error.status;
        failureDetails.push({
          key,
          statusCode,
          body: error.body,
          message: error.message,
        });

        if (statusCode === 404 || statusCode === 410) {
          staleKeys.push(key);
        }
      }
    }),
  );

  const updates = {};
  successKeys.forEach((key) => {
    updates[`users/${userId}/pushSubscriptions/${key}/lastUsed`] = Date.now();
  });
  staleKeys.forEach((key) => {
    updates[`users/${userId}/pushSubscriptions/${key}`] = null;
  });

  if (Object.keys(updates).length > 0) {
    await db.ref().update(updates);
  }

  if (staleKeys.length > 0) {
    console.log(`[Push] Removed ${staleKeys.length} stale subscriptions`);
  }

  const successCount = successKeys.length;
  const failureCount = failureDetails.length;

  console.log(
    `[Push] Sent to ${userId} — success: ${successCount}, failed: ${failureCount}, skipped for Ringer: ${skippedKeys.length}`,
  );
  if (failureDetails.length > 0) {
    console.warn('[Push] Delivery failure details:', {
      userId,
      payloadType: payload?.data?.type || 'unknown',
      roomId: payload?.data?.roomId || null,
      failures: failureDetails.map((failure) => ({
        subscriptionKey: maskSubscriptionKey(failure.key),
        statusCode: failure.statusCode || null,
        message: failure.message || null,
        body: failure.body || null,
      })),
    });
  }

  return {
    sent: successCount > 0,
    reason: successCount > 0 ? 'sent' : 'all-deliveries-failed',
    totalSubscriptions: entries.length,
    successCount,
    failureCount,
    skippedCount: skippedKeys.length,
    failures: failureDetails.map((failure) => ({
      subscriptionKey: maskSubscriptionKey(failure.key),
      statusCode: failure.statusCode || null,
      message: failure.message || null,
      body: failure.body || null,
    })),
  };
}

module.exports = {
  getPushTtlSeconds,
  sendWebPushToUser,
};
