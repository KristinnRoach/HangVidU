const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('./auth');
const {
  PAIRING_CODE_TTL_MS,
  generatePairingCode,
  hashSecret,
} = require('./native-push-device-store');

function createCreateNativePushPairingCodeHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  generateCode = generatePairingCode,
  now: getNow = Date.now,
} = {}) {
  return async function handleCreateNativePushPairingCode(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);
      const code = generateCode();
      const codeHash = hashSecret(code);
      const now = getNow();
      const expiresAt = now + PAIRING_CODE_TTL_MS;
      const db = getDb();

      await db.ref().update({
        [`nativePushPairingCodes/${codeHash}`]: {
          uid,
          status: 'pending',
          createdAt: now,
          expiresAt,
        },
      });

      return res.json({ code, expiresAt });
    } catch (error) {
      console.error('[Push] Failed to create native pairing code:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleCreateNativePushPairingCode =
  createCreateNativePushPairingCodeHandler();

module.exports = {
  createCreateNativePushPairingCodeHandler,
  handleCreateNativePushPairingCode,
};
