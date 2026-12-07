const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('../auth');
const { authenticateNativePushRequest } = require('./native-push-device-store');

const DEFAULT_API_URL = 'https://api.hangvidu.com';
const MAX_ID_LENGTH = 128;
const WORKER_TIMEOUT_MS = 8000;

function readId(value) {
  return typeof value === 'string' &&
    value.trim() &&
    value.trim().length <= MAX_ID_LENGTH
    ? value.trim()
    : null;
}

function createDeclineNativeCallHandler({
  getDatabase: getDb = getDatabase,
  verifyAuthHeader: verifyAuth = verifyAuthHeader,
  fetch: fetchFn = fetch,
  apiUrl = process.env.HANGVIDU_API_URL || DEFAULT_API_URL,
  declineKey = process.env.RINGER_DECLINE_KEY,
} = {}) {
  /**
   * Declines an incoming call from the Android Ringer so the caller stops
   * ringing. The Ringer holds device credentials, not a Firebase ID token, so
   * this relays the decline to the Worker's /calls/response with a shared key
   * and the device owner's uid.
   */
  return async function handleDeclineNativeCall(req, res) {
    try {
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const auth = await authenticateNativePushRequest(req, {
        getDatabase: getDb,
        verifyAuthHeader: verifyAuth,
      });

      const roomId = readId(req.body?.roomId);
      const callerId = readId(req.body?.callerId);
      const callInviteId = readId(req.body?.callInviteId);
      if (!roomId || !callerId) {
        return res.status(400).json({ error: 'Missing roomId or callerId' });
      }

      if (!declineKey) {
        throw new Error('RINGER_DECLINE_KEY is not configured');
      }

      const response = await fetchFn(
        `${apiUrl.replace(/\/+$/, '')}/calls/response`,
        {
          method: 'POST',
          headers: {
            Authorization: `Internal ${declineKey}`,
            'X-HangVidU-User': auth.uid,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            conversationId: roomId,
            callerId,
            ...(callInviteId ? { callInviteId } : {}),
            responseType: 'rejected',
          }),
          signal: AbortSignal.timeout(WORKER_TIMEOUT_MS),
        },
      );

      // The call already ended or was handled elsewhere: nothing to decline.
      if (response.status === 409 || response.status === 404) {
        return res.json({ success: true, declined: false });
      }
      if (!response.ok) {
        console.warn('[Ringer] Worker rejected call decline', {
          status: response.status,
          roomId,
        });
        return res.status(502).json({ error: 'Decline failed' });
      }

      return res.json({ success: true, declined: true });
    } catch (error) {
      console.error('[Ringer] Failed to decline call:', error);
      return res
        .status(error.statusCode || 500)
        .json({ error: error.message || 'Internal server error' });
    }
  };
}

const handleDeclineNativeCall = createDeclineNativeCallHandler();

module.exports = {
  createDeclineNativeCallHandler,
  handleDeclineNativeCall,
};
