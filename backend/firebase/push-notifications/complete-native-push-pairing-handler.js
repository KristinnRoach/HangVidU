const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');

const {
  ALLOWED_PLATFORMS,
  buildNativeTokenRegistrationUpdates,
  generateDeviceId,
  generateDeviceSecret,
  hashSecret,
  normalizePairingCode,
  normalizeToken,
} = require('./native-push-device-store');
const { maskSubscriptionKey } = require('./subscription-ownership-store');

async function resolveAccountLabel(getAuthFn, uid) {
  try {
    const userRecord = await getAuthFn().getUser(uid);
    return userRecord?.displayName || userRecord?.email || null;
  } catch (error) {
    console.warn('[Push] Could not resolve account label for paired device:', {
      uid,
      message: error?.message,
    });
    return null;
  }
}

function createCompleteNativePushPairingHandler({
  getDatabase: getDb = getDatabase,
  getAuth: getAuthFn = getAuth,
  generateDeviceId: makeDeviceId = generateDeviceId,
  generateDeviceSecret: makeDeviceSecret = generateDeviceSecret,
  now: getNow = Date.now,
} = {}) {
  return async function handleCompleteNativePushPairing(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const {
        code,
        token,
        platform = 'android',
        deviceInfo = {},
      } = req.body || {};

      const normalizedCode = normalizePairingCode(code);
      if (!normalizedCode) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid pairing code' });
      }

      const normalizedToken = normalizeToken(token);
      if (!normalizedToken) {
        return res.status(400).json({ error: 'Missing or invalid token' });
      }

      if (typeof platform !== 'string' || !ALLOWED_PLATFORMS.has(platform)) {
        return res.status(400).json({ error: 'Unsupported platform' });
      }

      const db = getDb();
      const now = getNow();
      const codeHash = hashSecret(normalizedCode);
      let claimed = null;

      const txResult = await db
        .ref(`nativePushPairingCodes/${codeHash}`)
        .transaction((current) => {
          claimed = null;
          if (current === null) {
            // RTDB runs transaction callbacks with null first before fetching
            // the server value; returning null (not undefined) lets it sync
            // and retry with the real record while keeping claimed null if
            // the node truly does not exist.
            return null;
          }
          if (typeof current !== 'object') {
            return;
          }
          if (typeof current.uid !== 'string' || !current.uid) {
            return;
          }
          if (current.status && current.status !== 'pending') {
            return;
          }
          if (
            typeof current.expiresAt !== 'number' ||
            current.expiresAt <= now
          ) {
            // Clear expired entry while keeping claimed null.
            return null;
          }
          claimed = current;
          return {
            ...current,
            status: 'claiming',
            claimedAt: now,
          };
        });

      if (!txResult?.committed || !claimed) {
        return res
          .status(401)
          .json({ error: 'Pairing code is invalid or expired' });
      }

      const uid = claimed.uid;
      const deviceId = makeDeviceId();
      const deviceSecret = makeDeviceSecret();
      const deviceSecretHash = hashSecret(deviceSecret);

      const { tokenId, updates, removedFromUserIds } =
        await buildNativeTokenRegistrationUpdates(db, {
          uid,
          token: normalizedToken,
          platform,
          deviceInfo,
          now,
          deviceId,
          deviceSecretHash,
        });

      const deviceModel =
        updates[`nativePushDevices/${deviceId}`]?.deviceInfo?.model || null;
      updates[`nativePushPairingCodes/${codeHash}`] = {
        uid,
        status: 'completed',
        createdAt: claimed.createdAt ?? now,
        expiresAt: claimed.expiresAt,
        completedAt: now,
        deviceId,
        ...(deviceModel ? { deviceModel } : {}),
      };

      await db.ref().update(updates);

      if (removedFromUserIds.length > 0) {
        console.warn('[Push] Reassigned native token ownership on pairing', {
          tokenKey: maskSubscriptionKey(tokenId),
          claimedByUserId: uid,
          removedFromUserIds,
        });
      }

      const accountLabel = await resolveAccountLabel(getAuthFn, uid);

      return res.json({
        success: true,
        deviceId,
        deviceSecret,
        tokenId,
        accountLabel,
      });
    } catch (error) {
      console.error('[Push] Failed to complete native pairing:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleCompleteNativePushPairing =
  createCompleteNativePushPairingHandler();

module.exports = {
  createCompleteNativePushPairingHandler,
  handleCompleteNativePushPairing,
};
