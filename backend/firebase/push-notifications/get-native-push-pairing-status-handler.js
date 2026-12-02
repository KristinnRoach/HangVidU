const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('./auth');
const {
  hashSecret,
  normalizePairingCode,
} = require('./native-push-device-store');

function createGetNativePushPairingStatusHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  now: getNow = Date.now,
} = {}) {
  return async function handleGetNativePushPairingStatus(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);
      const normalizedCode = normalizePairingCode(req.body?.code);
      if (!normalizedCode) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid pairing code' });
      }

      const db = getDb();
      const codeHash = hashSecret(normalizedCode);
      const snapshot = await db
        .ref(`nativePushPairingCodes/${codeHash}`)
        .once('value');
      const record = snapshot.val();

      if (!record || typeof record !== 'object' || record.uid !== uid) {
        return res.json({ status: 'expired', deviceModel: null });
      }

      if (record.status === 'completed') {
        await db.ref().update({
          [`nativePushPairingCodes/${codeHash}`]: null,
        });
        return res.json({
          status: 'completed',
          deviceModel:
            typeof record.deviceModel === 'string' && record.deviceModel
              ? record.deviceModel
              : null,
        });
      }

      if (
        typeof record.expiresAt !== 'number' ||
        record.expiresAt <= getNow()
      ) {
        await db.ref().update({
          [`nativePushPairingCodes/${codeHash}`]: null,
        });
        return res.json({ status: 'expired', deviceModel: null });
      }

      return res.json({ status: 'pending', deviceModel: null });
    } catch (error) {
      console.error('[Push] Failed to check native pairing status:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleGetNativePushPairingStatus =
  createGetNativePushPairingStatusHandler();

module.exports = {
  createGetNativePushPairingStatusHandler,
  handleGetNativePushPairingStatus,
};
