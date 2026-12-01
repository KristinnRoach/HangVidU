const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('./auth');
const { getTokenId } = require('./subscription-ownership-store');

function createRemoveNativePushTokenHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
} = {}) {
  return async function handleRemoveNativePushToken(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const uid = await verifyAuth(req);
      const token =
        typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      if (!token) {
        return res.status(400).json({ error: 'Missing token' });
      }

      const tokenId = getTokenId(token);
      const db = getDb();
      const indexedOwnerSnapshot = await db
        .ref(`nativePushTokenOwners/${tokenId}`)
        .once('value');
      const updates = {
        [`users/${uid}/nativePushTokens/${tokenId}`]: null,
      };

      if (indexedOwnerSnapshot.val() === uid) {
        updates[`nativePushTokenOwners/${tokenId}`] = null;
      }

      await db.ref().update(updates);

      return res.json({ success: true });
    } catch (error) {
      console.error('[Push] Failed to remove native token:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleRemoveNativePushToken = createRemoveNativePushTokenHandler();

module.exports = {
  createRemoveNativePushTokenHandler,
  handleRemoveNativePushToken,
};
