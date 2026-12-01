const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('./auth');
const {
  getExclusiveNativeTokenOwnershipUpdates,
  getTokenId,
  maskSubscriptionKey,
} = require('./subscription-ownership-store');

const MAX_TOKEN_LENGTH = 4096;
const MAX_FIELD_LENGTH = 100;
const ALLOWED_PLATFORMS = new Set(['android']);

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

function normalizeToken(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH || /\s/.test(trimmed)) {
    return null;
  }

  return trimmed;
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
    model: sanitizeString(deviceInfo.model, MAX_FIELD_LENGTH),
    osVersion: sanitizeString(deviceInfo.osVersion, MAX_FIELD_LENGTH),
    appVersion: sanitizeString(deviceInfo.appVersion, MAX_FIELD_LENGTH),
  };

  return Object.fromEntries(
    Object.entries(sanitized).filter(([, value]) => value !== undefined),
  );
}

function createRegisterNativePushTokenHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  now: getNow = Date.now,
} = {}) {
  return async function handleRegisterNativePushToken(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);
      const { token, platform = 'android', deviceInfo = {} } = req.body || {};

      const normalizedToken = normalizeToken(token);
      if (!normalizedToken) {
        return res.status(400).json({ error: 'Missing or invalid token' });
      }

      if (typeof platform !== 'string' || !ALLOWED_PLATFORMS.has(platform)) {
        return res.status(400).json({ error: 'Unsupported platform' });
      }

      const tokenId = getTokenId(normalizedToken);
      const sanitizedDeviceInfo = sanitizeDeviceInfo(deviceInfo);
      const now = getNow();
      const db = getDb();
      const { updates, removedFromUserIds } =
        await getExclusiveNativeTokenOwnershipUpdates(db, uid, tokenId);

      updates[`users/${uid}/nativePushTokens/${tokenId}`] = {
        token: normalizedToken,
        platform,
        createdAt: now,
        lastUsed: now,
        deviceInfo: sanitizedDeviceInfo,
      };

      await db.ref().update(updates);

      if (removedFromUserIds.length > 0) {
        console.warn('[Push] Reassigned native token ownership', {
          tokenKey: maskSubscriptionKey(tokenId),
          claimedByUserId: uid,
          removedFromUserIds,
        });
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
