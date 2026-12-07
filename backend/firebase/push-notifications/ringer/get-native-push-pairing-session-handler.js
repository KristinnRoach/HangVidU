const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('../auth');
const {
  hashSecret,
  normalizePairingSessionId,
} = require('./native-push-device-store');

function createGetNativePushPairingSessionHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  now: getNow = Date.now,
} = {}) {
  return async function handleGetNativePushPairingSession(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      await verifyAuth(req);
      const normalizedSessionId = normalizePairingSessionId(
        req.body?.sessionId,
      );
      if (!normalizedSessionId) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid pairing session' });
      }

      const db = getDb();
      const sessionHash = hashSecret(normalizedSessionId);
      const snapshot = await db
        .ref(`nativePushPairingSessions/${sessionHash}`)
        .once('value');
      const record = snapshot.val();

      if (!record || typeof record !== 'object') {
        return res.json({ status: 'expired', deviceModel: null });
      }

      if (
        typeof record.expiresAt !== 'number' ||
        record.expiresAt <= getNow()
      ) {
        await db.ref().update({
          [`nativePushPairingSessions/${sessionHash}`]: null,
        });
        return res.json({ status: 'expired', deviceModel: null });
      }

      const model = record.deviceInfo?.model;
      return res.json({
        status: 'pending',
        deviceModel: typeof model === 'string' && model ? model : null,
      });
    } catch (error) {
      console.error('[Push] Failed to read native pairing session:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleGetNativePushPairingSession =
  createGetNativePushPairingSessionHandler();

module.exports = {
  createGetNativePushPairingSessionHandler,
  handleGetNativePushPairingSession,
};
