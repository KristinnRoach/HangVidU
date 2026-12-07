const { getDatabase } = require('firebase-admin/database');

const {
  ALLOWED_PLATFORMS,
  PAIRING_SESSION_TTL_MS,
  generatePairingSessionId,
  hashSecret,
  normalizeDeviceId,
  normalizeSecretHash,
  normalizeToken,
  sanitizeDeviceInfo,
} = require('./native-push-device-store');

function createStartNativePushPairingHandler({
  getDatabase: getDb = getDatabase,
  generateSessionId = generatePairingSessionId,
  now: getNow = Date.now,
} = {}) {
  return async function handleStartNativePushPairing(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const {
        token,
        platform = 'android',
        deviceId,
        deviceSecretHash,
        deviceInfo = {},
      } = req.body || {};

      const normalizedToken = normalizeToken(token);
      if (!normalizedToken) {
        return res.status(400).json({ error: 'Missing or invalid token' });
      }

      if (typeof platform !== 'string' || !ALLOWED_PLATFORMS.has(platform)) {
        return res.status(400).json({ error: 'Unsupported platform' });
      }

      const normalizedDeviceId = normalizeDeviceId(deviceId);
      if (!normalizedDeviceId) {
        return res.status(400).json({ error: 'Missing or invalid deviceId' });
      }

      const normalizedSecretHash = normalizeSecretHash(deviceSecretHash);
      if (!normalizedSecretHash) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid deviceSecretHash' });
      }

      const sessionId = generateSessionId();
      const sessionHash = hashSecret(sessionId);
      const now = getNow();
      const expiresAt = now + PAIRING_SESSION_TTL_MS;
      const sanitizedDeviceInfo = sanitizeDeviceInfo(deviceInfo);
      const db = getDb();

      await db.ref().update({
        [`nativePushPairingSessions/${sessionHash}`]: {
          token: normalizedToken,
          platform,
          deviceId: normalizedDeviceId,
          deviceSecretHash: normalizedSecretHash,
          deviceInfo: sanitizedDeviceInfo,
          createdAt: now,
          expiresAt,
        },
      });

      return res.json({ sessionId, expiresAt });
    } catch (error) {
      console.error('[Push] Failed to start native pairing session:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleStartNativePushPairing = createStartNativePushPairingHandler();

module.exports = {
  createStartNativePushPairingHandler,
  handleStartNativePushPairing,
};
