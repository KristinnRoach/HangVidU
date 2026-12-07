const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('../auth');
const {
  ALLOWED_PLATFORMS,
  authenticateNativePushRequest,
  buildNativeTokenRegistrationUpdates,
  normalizeToken,
  resolveAccountLabel,
} = require('./native-push-device-store');
const { maskSubscriptionKey } = require('../subscription-ownership-store');

function createRegisterNativePushTokenHandler({
  getDatabase: getDb = getDatabase,
  getAuth: getAuthFn = getAuth,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  now: getNow = Date.now,
} = {}) {
  return async function handleRegisterNativePushToken(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const auth = await authenticateNativePushRequest(req, {
        getDatabase: getDb,
        verifyAuthHeader: verifyAuth,
      });
      const { token, platform = 'android', deviceInfo = {} } = req.body || {};

      const normalizedToken = normalizeToken(token);
      if (!normalizedToken) {
        return res.status(400).json({ error: 'Missing or invalid token' });
      }

      if (typeof platform !== 'string' || !ALLOWED_PLATFORMS.has(platform)) {
        return res.status(400).json({ error: 'Unsupported platform' });
      }

      const db = getDb();
      const now = getNow();
      const { tokenId, updates, removedFromUserIds } =
        await buildNativeTokenRegistrationUpdates(db, {
          uid: auth.uid,
          token: normalizedToken,
          platform,
          deviceInfo,
          now,
          deviceId: auth.deviceId,
          previousTokenId: auth.deviceRecord?.tokenId || null,
        });

      await db.ref().update(updates);

      if (removedFromUserIds.length > 0) {
        console.warn('[Push] Reassigned native token ownership', {
          tokenKey: maskSubscriptionKey(tokenId),
          claimedByUserId: auth.uid,
          removedFromUserIds,
        });
      }

      if (auth.authType === 'device') {
        const accountLabel = await resolveAccountLabel(getAuthFn, auth.uid);
        return res.json({ success: true, tokenId, accountLabel });
      }

      return res.json({ success: true, tokenId });
    } catch (error) {
      console.error('[Push] Failed to register native token:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleRegisterNativePushToken = createRegisterNativePushTokenHandler();

module.exports = {
  createRegisterNativePushTokenHandler,
  handleRegisterNativePushToken,
};
