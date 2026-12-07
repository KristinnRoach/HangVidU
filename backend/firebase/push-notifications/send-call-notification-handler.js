const { verifyAuthHeader } = require('./auth');
const { sendFcmCallToUser } = require('./ringer/fcm-delivery');
const {
  buildCallPayload,
  isRingerStopType,
} = require('./notification-payload-builder');
const { sendWebPushToUser } = require('./web-push-delivery');

function normalizeChannelResult(settled, channel, totalKey) {
  if (settled.status === 'fulfilled') {
    const value = settled.value;
    return {
      total: value[totalKey] || 0,
      successCount: value.successCount || 0,
      failureCount: value.failureCount || 0,
      failures: value.failures || [],
      errored: false,
    };
  }

  console.warn(
    `[Push] ${channel} delivery failed unexpectedly:`,
    settled.reason,
  );
  return {
    total: 0,
    successCount: 0,
    failureCount: 1,
    failures: [
      {
        channel,
        message: settled.reason?.message || `${channel} delivery failed`,
      },
    ],
    errored: true,
  };
}

function createSendCallNotificationHandler({
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  buildCallPayload: buildPayload = buildCallPayload,
  sendWebPushToUser: sendWebPush = sendWebPushToUser,
  sendFcmCallToUser: sendFcmCall = sendFcmCallToUser,
} = {}) {
  /**
   * Authenticated HTTP handler for direct call-related push sends.
   * Missing subscriptions are a normal best-effort non-delivery, not a request
   * failure: the in-app call invite may still succeed without push delivery.
   */
  return async function handleSendCallNotification(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);

      const { targetUserId, callData } = req.body || {};
      if (!targetUserId || !callData) {
        return res
          .status(400)
          .json({ error: 'Missing targetUserId or callData' });
      }

      const payload = buildPayload({
        ...callData,
        targetUserId,
      });

      if (isRingerStopType(payload.data.type)) {
        // Only the callee may stop their own Ringer.
        if (targetUserId !== uid) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        const fcm = await sendFcmCall(targetUserId, payload);
        return res.json({
          success: fcm.successCount > 0,
          delivered: fcm.successCount > 0,
          successCount: fcm.successCount || 0,
          failureCount: fcm.failureCount || 0,
        });
      }

      const fcmPromise = sendFcmCall(targetUserId, payload);
      const [webSettled, fcmSettled] = await Promise.allSettled([
        sendWebPush(targetUserId, payload, {
          // Results aren't tied to a phone, so any failed Ringer keeps Web Push
          // on all Ringer phones: a duplicate alert beats a missed call.
          skipNativeRingerDevices: fcmPromise.then(
            (result) =>
              (result?.successCount || 0) > 0 && !result?.failureCount,
            () => false,
          ),
        }),
        fcmPromise,
      ]);

      const web = normalizeChannelResult(
        webSettled,
        'web-push',
        'totalSubscriptions',
      );
      const fcm = normalizeChannelResult(fcmSettled, 'fcm', 'totalTokens');

      const totalSubscriptions = web.total + fcm.total;
      const successCount = web.successCount + fcm.successCount;
      const failureCount = web.failureCount + fcm.failureCount;
      const failures = [...web.failures, ...fcm.failures];

      if (successCount === 0) {
        const hasNoUsableTargets =
          totalSubscriptions === 0 && !web.errored && !fcm.errored;

        if (hasNoUsableTargets) {
          console.info(
            '[Push] No push subscriptions for user when sending call notification:',
            targetUserId,
          );
          return res.json({
            success: false,
            delivered: false,
            reason: 'no-subscriptions',
            totalSubscriptions: 0,
            successCount: 0,
            failureCount: 0,
            failures: [],
          });
        }

        console.warn('[Push] All push delivery attempts failed', {
          targetUserId,
          totalSubscriptions,
          failureCount,
          failures,
        });
        return res.status(502).json({
          error: 'All push delivery attempts failed',
          reason: 'all-deliveries-failed',
          totalSubscriptions,
          successCount,
          failureCount,
          failures,
        });
      }

      return res.json({
        success: true,
        delivered: true,
        successCount,
        failureCount,
        failures,
      });
    } catch (error) {
      console.error('[Push] Error sending call notification:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleSendCallNotification = createSendCallNotificationHandler();

module.exports = {
  createSendCallNotificationHandler,
  handleSendCallNotification,
};
