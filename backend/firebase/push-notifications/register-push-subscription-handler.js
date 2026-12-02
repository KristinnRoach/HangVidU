const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('./auth');
const {
  getExclusiveSubscriptionOwnershipUpdates,
  getSubscriptionId,
  maskSubscriptionKey,
} = require('./subscription-ownership-store');

const MAX_PLATFORM_LENGTH = 100;
const MAX_LANGUAGE_LENGTH = 32;
const MAX_USER_AGENT_LENGTH = 512;
const MAX_ORIGIN_LENGTH = 256;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isValidHttpsUrl(value) {
  if (!isNonEmptyString(value)) {
    return false;
  }

  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeString(value, maxLength) {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed.slice(0, maxLength);
}

function sanitizeDeviceInfo(deviceInfo) {
  if (
    !deviceInfo ||
    typeof deviceInfo !== 'object' ||
    Array.isArray(deviceInfo)
  ) {
    return {};
  }

  const sanitized = {
    platform: sanitizeString(deviceInfo.platform, MAX_PLATFORM_LENGTH),
    userAgent: sanitizeString(deviceInfo.userAgent, MAX_USER_AGENT_LENGTH),
    language: sanitizeString(deviceInfo.language, MAX_LANGUAGE_LENGTH),
    origin: sanitizeString(deviceInfo.origin, MAX_ORIGIN_LENGTH),
    // This browser's phone has the Android Ringer; see web-push-delivery.js.
    nativeRinger: deviceInfo.nativeRinger === true ? true : undefined,
  };

  return Object.fromEntries(
    Object.entries(sanitized).filter(([, value]) => value !== undefined),
  );
}

function isValidSubscription(subscription) {
  return (
    subscription &&
    typeof subscription === 'object' &&
    !Array.isArray(subscription) &&
    isValidHttpsUrl(subscription.endpoint) &&
    subscription.keys &&
    typeof subscription.keys === 'object' &&
    !Array.isArray(subscription.keys) &&
    isNonEmptyString(subscription.keys.p256dh) &&
    isNonEmptyString(subscription.keys.auth)
  );
}

function createRegisterPushSubscriptionHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
} = {}) {
  /**
   * Registers the current browser push subscription for the authenticated user.
   * Responds with `nativeRinger`: whether this user still has a paired Android
   * Ringer, so a browser marked as a Ringer phone can clear its stale flag.
   */
  return async function handleRegisterPushSubscription(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);
      const { subscription, deviceInfo = {} } = req.body || {};

      if (!isValidSubscription(subscription)) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid subscription' });
      }

      const subscriptionId = getSubscriptionId(subscription.endpoint);
      const sanitizedDeviceInfo = sanitizeDeviceInfo(deviceInfo);
      const now = Date.now();
      const db = getDb();
      const nativeTokensSnapshot = await db
        .ref(`users/${uid}/nativePushTokens`)
        .once('value');
      const nativeRinger = nativeTokensSnapshot.val() != null;
      if (!nativeRinger) delete sanitizedDeviceInfo.nativeRinger;

      const { updates, removedFromUserIds } =
        await getExclusiveSubscriptionOwnershipUpdates(db, uid, subscriptionId);

      updates[`users/${uid}/pushSubscriptions/${subscriptionId}`] = {
        subscription,
        endpoint: subscription.endpoint,
        keys: subscription.keys,
        createdAt: now,
        lastUsed: now,
        deviceInfo: sanitizedDeviceInfo,
      };

      await db.ref().update(updates);

      if (removedFromUserIds.length > 0) {
        console.warn('[Push] Reassigned subscription ownership', {
          subscriptionKey: maskSubscriptionKey(subscriptionId),
          claimedByUserId: uid,
          removedFromUserIds,
        });
      }

      return res.json({ success: true, subscriptionId, nativeRinger });
    } catch (error) {
      console.error('[Push] Failed to register subscription:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleRegisterPushSubscription = createRegisterPushSubscriptionHandler();

module.exports = {
  createRegisterPushSubscriptionHandler,
  handleRegisterPushSubscription,
};
