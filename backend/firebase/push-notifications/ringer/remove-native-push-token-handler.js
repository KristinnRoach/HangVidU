const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('../auth');
const { authenticateNativePushRequest } = require('./native-push-device-store');
const { getTokenId } = require('../subscription-ownership-store');

function createRemoveNativePushTokenHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
} = {}) {
  return async function handleRemoveNativePushToken(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const auth = await authenticateNativePushRequest(req, {
        getDatabase: getDb,
        verifyAuthHeader: verifyAuth,
      });
      const token =
        typeof req.body?.token === 'string' ? req.body.token.trim() : '';

      const tokenIds = new Set();
      if (token) {
        tokenIds.add(getTokenId(token));
      }
      if (auth.deviceRecord?.tokenId) {
        tokenIds.add(auth.deviceRecord.tokenId);
      }

      if (tokenIds.size === 0 && !auth.deviceId) {
        return res.status(400).json({ error: 'Missing token' });
      }

      const db = getDb();
      const updates = {};
      const tokenIdList = [...tokenIds];
      const ownerSnapshots = await Promise.all(
        tokenIdList.map((tokenId) =>
          db.ref(`nativePushTokenOwners/${tokenId}`).once('value'),
        ),
      );

      tokenIdList.forEach((tokenId, index) => {
        updates[`users/${auth.uid}/nativePushTokens/${tokenId}`] = null;
        if (ownerSnapshots[index].val() === auth.uid) {
          updates[`nativePushTokenOwners/${tokenId}`] = null;
        }
      });

      if (auth.deviceId) {
        updates[`nativePushDevices/${auth.deviceId}`] = null;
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
