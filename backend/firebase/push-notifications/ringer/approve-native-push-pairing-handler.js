const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('../auth');
const {
  ALLOWED_PLATFORMS,
  buildNativeTokenRegistrationUpdates,
  hashSecret,
  normalizeDeviceId,
  normalizePairingSessionId,
  normalizeSecretHash,
  normalizeToken,
} = require('./native-push-device-store');
const { maskSubscriptionKey } = require('../subscription-ownership-store');

function createApproveNativePushPairingHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  now: getNow = Date.now,
} = {}) {
  return async function handleApproveNativePushPairing(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);
      const normalizedSessionId = normalizePairingSessionId(
        req.body?.sessionId,
      );
      if (!normalizedSessionId) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid pairing session' });
      }

      const db = getDb();
      const now = getNow();
      const sessionHash = hashSecret(normalizedSessionId);
      let claimed = null;

      const txResult = await db
        .ref(`nativePushPairingSessions/${sessionHash}`)
        .transaction((current) => {
          claimed = null;
          if (current === null) {
            // RTDB runs transaction callbacks with null first before fetching
            // the server value; returning null (not undefined) lets it sync
            // and retry with the stored record while keeping claimed null if
            // the node truly does not exist.
            return null;
          }
          if (typeof current !== 'object') {
            return;
          }
          if (
            typeof current.expiresAt !== 'number' ||
            current.expiresAt <= now
          ) {
            return null;
          }
          claimed = current;
          return null;
        });

      if (!txResult?.committed || !claimed) {
        return res
          .status(410)
          .json({ error: 'Pairing session is invalid or expired' });
      }

      const token = normalizeToken(claimed.token);
      const deviceId = normalizeDeviceId(claimed.deviceId);
      const deviceSecretHash = normalizeSecretHash(claimed.deviceSecretHash);
      const platform = claimed.platform || 'android';

      if (
        !token ||
        !deviceId ||
        !deviceSecretHash ||
        !ALLOWED_PLATFORMS.has(platform)
      ) {
        return res
          .status(400)
          .json({ error: 'Pairing session payload is invalid' });
      }

      const existingDeviceSnapshot = await db
        .ref(`nativePushDevices/${deviceId}`)
        .once('value');
      const existingDevice = existingDeviceSnapshot.val();
      const previousTokenId =
        existingDevice?.uid === uid &&
        typeof existingDevice?.tokenId === 'string'
          ? existingDevice.tokenId
          : null;

      const { tokenId, updates, removedFromUserIds } =
        await buildNativeTokenRegistrationUpdates(db, {
          uid,
          token,
          platform,
          deviceInfo: claimed.deviceInfo || {},
          now,
          deviceId,
          previousTokenId,
          deviceSecretHash,
        });

      await db.ref().update(updates);

      if (removedFromUserIds.length > 0) {
        console.warn('[Push] Reassigned native token ownership on approval', {
          tokenKey: maskSubscriptionKey(tokenId),
          claimedByUserId: uid,
          removedFromUserIds,
        });
      }

      const deviceModel =
        updates[`nativePushDevices/${deviceId}`]?.deviceInfo?.model || null;

      return res.json({
        success: true,
        deviceId,
        tokenId,
        deviceModel,
      });
    } catch (error) {
      console.error('[Push] Failed to approve native pairing:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleApproveNativePushPairing = createApproveNativePushPairingHandler();

module.exports = {
  createApproveNativePushPairingHandler,
  handleApproveNativePushPairing,
};
