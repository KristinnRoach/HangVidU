const crypto = require('node:crypto');
const { getDatabase } = require('firebase-admin/database');

const { verifyAuthHeader } = require('../auth');
const {
  getExclusiveNativeTokenOwnershipUpdates,
  getTokenId,
} = require('../subscription-ownership-store');

const MAX_TOKEN_LENGTH = 4096;
const MAX_FIELD_LENGTH = 100;
const ALLOWED_PLATFORMS = new Set(['android']);
const PAIRING_SESSION_TTL_MS = 5 * 60 * 1000;
const DEVICE_AUTH_PREFIX = 'Device ';
const DEVICE_ID_PATTERN = /^[a-f0-9]{16,64}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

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

function normalizePairingSessionId(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!SECRET_PATTERN.test(trimmed)) {
    return null;
  }

  return trimmed;
}

function normalizeDeviceId(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim().toLowerCase();
  if (!DEVICE_ID_PATTERN.test(trimmed)) {
    return null;
  }

  return trimmed;
}

function normalizeSecretHash(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(trimmed)) {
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

function hashSecret(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function verifySecretHash(secret, expectedHash) {
  if (typeof secret !== 'string' || typeof expectedHash !== 'string') {
    return false;
  }

  const actual = Buffer.from(hashSecret(secret), 'utf8');
  const expected = Buffer.from(expectedHash, 'utf8');
  if (actual.length !== expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(actual, expected);
}

function generatePairingSessionId() {
  return crypto.randomBytes(32).toString('base64url');
}

function parseDeviceAuthHeader(headerValue) {
  if (
    typeof headerValue !== 'string' ||
    !headerValue.startsWith(DEVICE_AUTH_PREFIX)
  ) {
    return null;
  }

  const credential = headerValue.slice(DEVICE_AUTH_PREFIX.length).trim();
  const dotIndex = credential.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== credential.lastIndexOf('.')) {
    throw createHttpError(401, 'Unauthorized: Invalid device credential');
  }

  const deviceId = credential.slice(0, dotIndex);
  const deviceSecret = credential.slice(dotIndex + 1);
  if (!DEVICE_ID_PATTERN.test(deviceId) || !SECRET_PATTERN.test(deviceSecret)) {
    throw createHttpError(401, 'Unauthorized: Invalid device credential');
  }

  return { deviceId, deviceSecret };
}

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

/**
 * Authenticates native push requests using either a paired ringer device
 * credential (`Authorization: Device <deviceId>.<deviceSecret>`) or a
 * standard Firebase ID token (`Authorization: Bearer <idToken>`).
 */
async function authenticateNativePushRequest(
  req,
  {
    getDatabase: getDb = getDatabase,
    verifyAuthHeader: verifyAuth = verifyAuthHeader,
  } = {},
) {
  const authHeader = req.headers?.authorization;
  if (
    typeof authHeader === 'string' &&
    authHeader.startsWith(DEVICE_AUTH_PREFIX)
  ) {
    const { deviceId, deviceSecret } = parseDeviceAuthHeader(authHeader);
    const db = getDb();
    const snapshot = await db
      .ref(`nativePushDevices/${deviceId}`)
      .once('value');
    const deviceRecord = snapshot.val();

    if (
      !deviceRecord ||
      typeof deviceRecord.uid !== 'string' ||
      !deviceRecord.uid ||
      !verifySecretHash(deviceSecret, deviceRecord.secretHash)
    ) {
      throw createHttpError(401, 'Unauthorized: Invalid device credential');
    }

    return {
      uid: deviceRecord.uid,
      authType: 'device',
      deviceId,
      deviceRecord,
    };
  }

  const uid = await verifyAuth(req);
  return {
    uid,
    authType: 'firebase',
    deviceId: null,
    deviceRecord: null,
  };
}

/**
 * Builds the atomic RTDB update map to register a native FCM token for a user,
 * reassigning exclusive token ownership and retiring a paired device's previous
 * token when FCM rotates it.
 */
async function buildNativeTokenRegistrationUpdates(
  db,
  {
    uid,
    token,
    platform = 'android',
    deviceInfo = {},
    now,
    deviceId = null,
    previousTokenId = null,
    deviceSecretHash = null,
  },
) {
  const tokenId = getTokenId(token);
  const sanitizedDeviceInfo = sanitizeDeviceInfo(deviceInfo);
  const { updates, removedFromUserIds } =
    await getExclusiveNativeTokenOwnershipUpdates(db, uid, tokenId);

  updates[`users/${uid}/nativePushTokens/${tokenId}`] = {
    token,
    platform,
    createdAt: now,
    lastUsed: now,
    deviceInfo: sanitizedDeviceInfo,
    ...(deviceId ? { deviceId } : {}),
  };

  if (deviceId) {
    if (previousTokenId && previousTokenId !== tokenId) {
      updates[`users/${uid}/nativePushTokens/${previousTokenId}`] = null;
      const previousOwnerSnapshot = await db
        .ref(`nativePushTokenOwners/${previousTokenId}`)
        .once('value');
      if (previousOwnerSnapshot.val() === uid) {
        updates[`nativePushTokenOwners/${previousTokenId}`] = null;
      }
    }

    if (deviceSecretHash) {
      updates[`nativePushDevices/${deviceId}`] = {
        uid,
        secretHash: deviceSecretHash,
        tokenId,
        platform,
        createdAt: now,
        lastUsed: now,
        deviceInfo: sanitizedDeviceInfo,
      };
    } else {
      updates[`nativePushDevices/${deviceId}/tokenId`] = tokenId;
      updates[`nativePushDevices/${deviceId}/lastUsed`] = now;
      updates[`nativePushDevices/${deviceId}/deviceInfo`] = sanitizedDeviceInfo;
    }
  }

  return { tokenId, updates, removedFromUserIds };
}

module.exports = {
  ALLOWED_PLATFORMS,
  PAIRING_SESSION_TTL_MS,
  authenticateNativePushRequest,
  buildNativeTokenRegistrationUpdates,
  createHttpError,
  generatePairingSessionId,
  hashSecret,
  normalizeDeviceId,
  normalizePairingSessionId,
  normalizeSecretHash,
  normalizeToken,
  resolveAccountLabel,
  sanitizeDeviceInfo,
  verifySecretHash,
};
