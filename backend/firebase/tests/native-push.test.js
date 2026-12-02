const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createRegisterNativePushTokenHandler,
} = require('../push-notifications/register-native-push-token-handler');
const {
  createRemoveNativePushTokenHandler,
} = require('../push-notifications/remove-native-push-token-handler');
const {
  createCreateNativePushPairingCodeHandler,
} = require('../push-notifications/create-native-push-pairing-code-handler');
const {
  createCompleteNativePushPairingHandler,
} = require('../push-notifications/complete-native-push-pairing-handler');
const {
  createGetNativePushPairingStatusHandler,
} = require('../push-notifications/get-native-push-pairing-status-handler');
const {
  PAIRING_CODE_TTL_MS,
  hashSecret,
} = require('../push-notifications/native-push-device-store');
const {
  buildAndroidCallConfig,
  buildFcmDataMap,
  createFcmCallSender,
} = require('../push-notifications/fcm-delivery');
const {
  createSendCallNotificationHandler,
} = require('../push-notifications/send-call-notification-handler');
const {
  getTokenId,
} = require('../push-notifications/subscription-ownership-store');

function createMockDb(initialState = {}) {
  const store = structuredClone(initialState);

  function getAt(path) {
    if (!path) return store;
    const parts = path.split('/').filter(Boolean);
    let current = store;
    for (const part of parts) {
      if (current == null || typeof current !== 'object') {
        return null;
      }
      current = current[part];
    }
    return current === undefined ? null : current;
  }

  function setAt(path, value) {
    const parts = path.split('/').filter(Boolean);
    const leaf = parts.pop();
    let current = store;
    for (const part of parts) {
      if (current[part] == null || typeof current[part] !== 'object') {
        if (value === null) return;
        current[part] = {};
      }
      current = current[part];
    }
    if (value === null) {
      delete current[leaf];
    } else {
      current[leaf] = value;
    }
  }

  return {
    store,
    ref(path = '') {
      return {
        async once(event) {
          assert.equal(event, 'value');
          return { val: () => getAt(path) };
        },
        async update(updates) {
          for (const [key, value] of Object.entries(updates)) {
            const fullPath = path ? `${path}/${key}` : key;
            setAt(fullPath, value);
          }
        },
        async transaction(updateFn) {
          // Simulate Firebase Admin RTDB's cold-cache first pass: updateFn(null)
          // runs locally before syncing with the server, and returning undefined
          // aborts immediately without reading the stored node.
          const firstPass = updateFn(null);
          if (firstPass === undefined) {
            return { committed: false, snapshot: { val: () => getAt(path) } };
          }
          const current = getAt(path);
          if (current == null) {
            setAt(path, firstPass);
            return { committed: true, snapshot: { val: () => getAt(path) } };
          }
          const retryPass = updateFn(structuredClone(current));
          if (retryPass === undefined) {
            return { committed: false, snapshot: { val: () => getAt(path) } };
          }
          setAt(path, retryPass);
          return { committed: true, snapshot: { val: () => getAt(path) } };
        },
      };
    },
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

describe('registerNativePushToken handler', () => {
  it('stores token, sanitizes deviceInfo, and reassigns exclusive ownership', async () => {
    const token = 'fcm-token-abc123';
    const tokenId = getTokenId(token);
    const db = createMockDb({
      nativePushTokenOwners: { [tokenId]: 'old-user' },
      users: {
        'old-user': {
          nativePushTokens: {
            [tokenId]: { token, platform: 'android' },
          },
        },
      },
    });
    const handler = createRegisterNativePushTokenHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => 'new-user',
      now: () => 1700000000000,
    });
    const res = createMockRes();

    await handler(
      {
        method: 'POST',
        body: {
          token: `  ${token}  `,
          platform: 'android',
          deviceInfo: {
            model: 'Pixel 8',
            osVersion: '15',
            appVersion: '0.1.0',
            ignored: 'nope',
          },
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, tokenId });
    assert.equal(db.store.nativePushTokenOwners[tokenId], 'new-user');
    assert.equal(
      db.store.users['old-user'].nativePushTokens[tokenId],
      undefined,
    );
    assert.deepEqual(db.store.users['new-user'].nativePushTokens[tokenId], {
      token,
      platform: 'android',
      createdAt: 1700000000000,
      lastUsed: 1700000000000,
      deviceInfo: {
        model: 'Pixel 8',
        osVersion: '15',
        appVersion: '0.1.0',
      },
    });
  });

  it('rejects invalid method, token, and platform', async () => {
    const db = createMockDb();
    const handler = createRegisterNativePushTokenHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => 'user-1',
    });

    const getRes = createMockRes();
    await handler({ method: 'GET', body: {} }, getRes);
    assert.equal(getRes.statusCode, 405);

    const badTokenRes = createMockRes();
    await handler(
      { method: 'POST', body: { token: 'has spaces' } },
      badTokenRes,
    );
    assert.equal(badTokenRes.statusCode, 400);

    const badPlatformRes = createMockRes();
    await handler(
      { method: 'POST', body: { token: 'valid-token', platform: 'ios' } },
      badPlatformRes,
    );
    assert.equal(badPlatformRes.statusCode, 400);
  });
});

describe('removeNativePushToken handler', () => {
  it('removes token and clears owner index only when owned by caller', async () => {
    const tokenA = 'fcm-token-a';
    const tokenAId = getTokenId(tokenA);
    const tokenB = 'fcm-token-b';
    const tokenBId = getTokenId(tokenB);
    const db = createMockDb({
      nativePushTokenOwners: {
        [tokenAId]: 'user-1',
        [tokenBId]: 'user-2',
      },
      users: {
        'user-1': {
          nativePushTokens: {
            [tokenAId]: { token: tokenA },
            [tokenBId]: { token: tokenB },
          },
        },
      },
    });
    const handler = createRemoveNativePushTokenHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => 'user-1',
    });

    const resA = createMockRes();
    await handler({ method: 'POST', body: { token: tokenA } }, resA);
    assert.equal(resA.statusCode, 200);
    assert.equal(
      db.store.users['user-1'].nativePushTokens[tokenAId],
      undefined,
    );
    assert.equal(db.store.nativePushTokenOwners[tokenAId], undefined);

    const resB = createMockRes();
    await handler({ method: 'POST', body: { token: tokenB } }, resB);
    assert.equal(resB.statusCode, 200);
    assert.equal(
      db.store.users['user-1'].nativePushTokens[tokenBId],
      undefined,
    );
    assert.equal(db.store.nativePushTokenOwners[tokenBId], 'user-2');
  });
});

describe('fcm-delivery', () => {
  it('serializes string-only data and high-priority Android config', () => {
    const incomingPayload = {
      title: 'Incoming call from Alice',
      body: 'Tap to answer',
      data: {
        type: 'incoming_call',
        roomId: 'room-1',
        notificationId: 'notif-123',
        timestamp: 1700000000000,
        optional: undefined,
      },
    };

    const dataMap = buildFcmDataMap(incomingPayload);
    assert.deepEqual(dataMap, {
      title: 'Incoming call from Alice',
      body: 'Tap to answer',
      type: 'incoming_call',
      roomId: 'room-1',
      notificationId: 'notif-123',
      timestamp: '1700000000000',
    });

    const incomingConfig = buildAndroidCallConfig(incomingPayload);
    assert.equal(incomingConfig.priority, 'high');
    assert.equal(incomingConfig.ttl, 30_000);
    assert.ok(incomingConfig.collapseKey);

    const missedConfig = buildAndroidCallConfig({
      data: { type: 'missed_call', notificationId: 'notif-123' },
    });
    assert.equal(missedConfig.priority, 'high');
    assert.equal(missedConfig.ttl, 300_000);
    assert.equal(missedConfig.collapseKey, incomingConfig.collapseKey);
  });

  it('sends data-only multicast, updates lastUsed, and prunes only stale tokens', async () => {
    const goodId = getTokenId('token-good');
    const staleId = getTokenId('token-stale');
    const transientId = getTokenId('token-transient');
    const db = createMockDb({
      nativePushTokenOwners: {
        [goodId]: 'bob',
        [staleId]: 'bob',
        [transientId]: 'bob',
      },
      users: {
        bob: {
          nativePushTokens: {
            [goodId]: { token: 'token-good', lastUsed: 1 },
            [staleId]: { token: 'token-stale', lastUsed: 1 },
            [transientId]: { token: 'token-transient', lastUsed: 1 },
          },
        },
      },
    });

    const sentMessages = [];
    const sendFcmCallToUser = createFcmCallSender({
      getDatabase: () => db,
      getMessaging: () => ({
        async sendEachForMulticast(message) {
          sentMessages.push(message);
          return {
            responses: [
              { success: true, messageId: 'msg-1' },
              {
                success: false,
                error: {
                  code: 'messaging/registration-token-not-registered',
                  message: 'Token expired',
                },
              },
              {
                success: false,
                error: {
                  code: 'messaging/unavailable',
                  message: 'Temporary error',
                },
              },
            ],
          };
        },
      }),
      now: () => 1700000005000,
    });

    const result = await sendFcmCallToUser('bob', {
      title: 'Incoming call from Alice',
      body: 'Tap to answer',
      data: {
        type: 'incoming_call',
        roomId: 'room-1',
        notificationId: 'notif-1',
      },
    });

    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].notification, undefined);
    assert.equal(sentMessages[0].android.priority, 'high');
    assert.equal(result.sent, true);
    assert.equal(result.totalTokens, 3);
    assert.equal(result.successCount, 1);
    assert.equal(result.failureCount, 2);

    assert.equal(
      db.store.users.bob.nativePushTokens[goodId].lastUsed,
      1700000005000,
    );
    assert.equal(db.store.users.bob.nativePushTokens[staleId], undefined);
    assert.equal(db.store.nativePushTokenOwners[staleId], undefined);
    assert.ok(db.store.users.bob.nativePushTokens[transientId]);
    assert.equal(db.store.nativePushTokenOwners[transientId], 'bob');
  });

  it('returns no-tokens when user has no native tokens', async () => {
    const db = createMockDb();
    const sendFcmCallToUser = createFcmCallSender({
      getDatabase: () => db,
      getMessaging: () => {
        throw new Error('should not call messaging');
      },
    });

    const result = await sendFcmCallToUser('bob', {
      data: { type: 'incoming_call' },
    });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'no-tokens');
    assert.equal(result.totalTokens, 0);
  });
});

describe('sendCallNotification handler fan-out', () => {
  const baseReq = {
    method: 'POST',
    body: {
      targetUserId: 'bob',
      callData: {
        type: 'incoming_call',
        roomId: 'room-1',
        callerId: 'alice',
        callerName: 'Alice',
        callInviteId: 'invite-1',
      },
    },
  };

  it('delivers when only FCM tokens exist', async () => {
    const handler = createSendCallNotificationHandler({
      verifyAuthHeader: async () => 'alice',
      sendWebPushToUser: async () => ({
        sent: false,
        reason: 'no-subscriptions',
        totalSubscriptions: 0,
        successCount: 0,
        failureCount: 0,
        failures: [],
      }),
      sendFcmCallToUser: async () => ({
        sent: true,
        reason: 'sent',
        totalTokens: 1,
        successCount: 1,
        failureCount: 0,
        failures: [],
      }),
    });
    const res = createMockRes();

    await handler(baseReq, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.delivered, true);
    assert.equal(res.body.successCount, 1);
  });

  it('returns quiet non-delivery when neither Web Push nor FCM has targets', async () => {
    const handler = createSendCallNotificationHandler({
      verifyAuthHeader: async () => 'alice',
      sendWebPushToUser: async () => ({
        sent: false,
        reason: 'no-subscriptions',
        totalSubscriptions: 0,
        successCount: 0,
        failureCount: 0,
        failures: [],
      }),
      sendFcmCallToUser: async () => ({
        sent: false,
        reason: 'no-tokens',
        totalTokens: 0,
        successCount: 0,
        failureCount: 0,
        failures: [],
      }),
    });
    const res = createMockRes();

    await handler(baseReq, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.delivered, false);
    assert.equal(res.body.reason, 'no-subscriptions');
  });

  it('still delivers via FCM if Web Push throws unexpectedly', async () => {
    const handler = createSendCallNotificationHandler({
      verifyAuthHeader: async () => 'alice',
      sendWebPushToUser: async () => {
        throw new Error('VAPID misconfigured');
      },
      sendFcmCallToUser: async () => ({
        sent: true,
        reason: 'sent',
        totalTokens: 1,
        successCount: 1,
        failureCount: 0,
        failures: [],
      }),
    });
    const res = createMockRes();

    await handler(baseReq, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.delivered, true);
    assert.equal(res.body.successCount, 1);
    assert.equal(res.body.failureCount, 1);
  });

  it('returns 502 when all delivery attempts fail', async () => {
    const handler = createSendCallNotificationHandler({
      verifyAuthHeader: async () => 'alice',
      sendWebPushToUser: async () => ({
        sent: false,
        reason: 'all-deliveries-failed',
        totalSubscriptions: 1,
        successCount: 0,
        failureCount: 1,
        failures: [{ statusCode: 500 }],
      }),
      sendFcmCallToUser: async () => ({
        sent: false,
        reason: 'all-deliveries-failed',
        totalTokens: 1,
        successCount: 0,
        failureCount: 1,
        failures: [{ channel: 'fcm', code: 'messaging/unavailable' }],
      }),
    });
    const res = createMockRes();

    await handler(baseReq, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.failureCount, 2);
  });
});

describe('native ringer pairing & device auth', () => {
  const pairingCode = 'a'.repeat(43);
  const deviceId = '0123456789abcdef0123456789abcdef';
  const deviceSecret = 's'.repeat(43);

  it('creates a single-use hashed pairing code with 5-minute TTL', async () => {
    const db = createMockDb();
    const handler = createCreateNativePushPairingCodeHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => 'mom-uid',
      generateCode: () => pairingCode,
      now: () => 1700000000000,
    });
    const res = createMockRes();

    await handler({ method: 'POST', body: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      code: pairingCode,
      expiresAt: 1700000000000 + PAIRING_CODE_TTL_MS,
    });

    const codeHash = hashSecret(pairingCode);
    assert.equal(db.store.nativePushPairingCodes[pairingCode], undefined);
    assert.deepEqual(db.store.nativePushPairingCodes[codeHash], {
      uid: 'mom-uid',
      status: 'pending',
      createdAt: 1700000000000,
      expiresAt: 1700000000000 + PAIRING_CODE_TTL_MS,
    });
  });

  it('completes pairing once, issues device credential, and rejects replay', async () => {
    const token = 'fcm-token-paired-1';
    const tokenId = getTokenId(token);
    const codeHash = hashSecret(pairingCode);
    const db = createMockDb({
      nativePushPairingCodes: {
        [codeHash]: {
          uid: 'mom-uid',
          createdAt: 1700000000000,
          expiresAt: 1700000000000 + PAIRING_CODE_TTL_MS,
        },
      },
    });
    const handler = createCompleteNativePushPairingHandler({
      getDatabase: () => db,
      getAuth: () => ({
        async getUser(uid) {
          assert.equal(uid, 'mom-uid');
          return { displayName: 'Mom', email: 'mom@example.com' };
        },
      }),
      generateDeviceId: () => deviceId,
      generateDeviceSecret: () => deviceSecret,
      now: () => 1700000010000,
    });

    const firstRes = createMockRes();
    await handler(
      {
        method: 'POST',
        body: {
          code: pairingCode,
          token,
          platform: 'android',
          deviceInfo: { model: 'Pixel 7', osVersion: '14' },
        },
      },
      firstRes,
    );

    assert.equal(firstRes.statusCode, 200);
    assert.deepEqual(firstRes.body, {
      success: true,
      deviceId,
      deviceSecret,
      tokenId,
      accountLabel: 'Mom',
    });
    assert.equal(db.store.nativePushPairingCodes[codeHash].status, 'completed');
    assert.equal(
      db.store.nativePushPairingCodes[codeHash].deviceModel,
      'Pixel 7',
    );
    assert.equal(db.store.nativePushTokenOwners[tokenId], 'mom-uid');
    assert.equal(
      db.store.users['mom-uid'].nativePushTokens[tokenId].deviceId,
      deviceId,
    );
    assert.equal(
      db.store.nativePushDevices[deviceId].secretHash,
      hashSecret(deviceSecret),
    );

    const replayRes = createMockRes();
    await handler(
      {
        method: 'POST',
        body: { code: pairingCode, token },
      },
      replayRes,
    );
    assert.equal(replayRes.statusCode, 401);
  });

  it('rejects expired pairing codes and cleans them up', async () => {
    const codeHash = hashSecret(pairingCode);
    const db = createMockDb({
      nativePushPairingCodes: {
        [codeHash]: {
          uid: 'mom-uid',
          createdAt: 1700000000000,
          expiresAt: 1700000005000,
        },
      },
    });
    const handler = createCompleteNativePushPairingHandler({
      getDatabase: () => db,
      now: () => 1700000005000,
    });

    const res = createMockRes();
    await handler(
      {
        method: 'POST',
        body: { code: pairingCode, token: 'fcm-token-1' },
      },
      res,
    );

    assert.equal(res.statusCode, 401);
    assert.equal(db.store.nativePushPairingCodes[codeHash], undefined);
  });

  it('rotates FCM token with Device auth and removes the previous token', async () => {
    const oldToken = 'fcm-token-old';
    const newToken = 'fcm-token-new';
    const oldTokenId = getTokenId(oldToken);
    const newTokenId = getTokenId(newToken);
    const db = createMockDb({
      nativePushDevices: {
        [deviceId]: {
          uid: 'mom-uid',
          secretHash: hashSecret(deviceSecret),
          tokenId: oldTokenId,
        },
      },
      nativePushTokenOwners: {
        [oldTokenId]: 'mom-uid',
      },
      users: {
        'mom-uid': {
          nativePushTokens: {
            [oldTokenId]: { token: oldToken, deviceId },
          },
        },
      },
    });
    const handler = createRegisterNativePushTokenHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => {
        throw new Error('Bearer auth should not be used for Device header');
      },
      now: () => 1700000020000,
    });

    const badSecretRes = createMockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: `Device ${deviceId}.${'x'.repeat(43)}` },
        body: { token: newToken },
      },
      badSecretRes,
    );
    assert.equal(badSecretRes.statusCode, 401);

    const okRes = createMockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: `Device ${deviceId}.${deviceSecret}` },
        body: { token: newToken, deviceInfo: { model: 'Pixel 7' } },
      },
      okRes,
    );

    assert.equal(okRes.statusCode, 200);
    assert.deepEqual(okRes.body, { success: true, tokenId: newTokenId });
    assert.equal(
      db.store.users['mom-uid'].nativePushTokens[oldTokenId],
      undefined,
    );
    assert.equal(db.store.nativePushTokenOwners[oldTokenId], undefined);
    assert.equal(
      db.store.users['mom-uid'].nativePushTokens[newTokenId].token,
      newToken,
    );
    assert.equal(db.store.nativePushDevices[deviceId].tokenId, newTokenId);
  });

  it('unpairs a device with Device auth and removes both token and device record', async () => {
    const token = 'fcm-token-paired-remove';
    const tokenId = getTokenId(token);
    const db = createMockDb({
      nativePushDevices: {
        [deviceId]: {
          uid: 'mom-uid',
          secretHash: hashSecret(deviceSecret),
          tokenId,
        },
      },
      nativePushTokenOwners: {
        [tokenId]: 'mom-uid',
      },
      users: {
        'mom-uid': {
          nativePushTokens: {
            [tokenId]: { token, deviceId },
          },
        },
      },
    });
    const handler = createRemoveNativePushTokenHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => {
        throw new Error('Bearer auth should not be used for Device header');
      },
    });

    const res = createMockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: `Device ${deviceId}.${deviceSecret}` },
        body: {},
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true });
    assert.equal(
      db.store.users['mom-uid'].nativePushTokens[tokenId],
      undefined,
    );
    assert.equal(db.store.nativePushTokenOwners[tokenId], undefined);
    assert.equal(db.store.nativePushDevices[deviceId], undefined);
  });

  it('reports pending, completed (with cleanup), expired, and isolates other users', async () => {
    const codeHash = hashSecret(pairingCode);
    const db = createMockDb({
      nativePushPairingCodes: {
        [codeHash]: {
          uid: 'mom-uid',
          status: 'pending',
          createdAt: 1700000000000,
          expiresAt: 1700000300000,
        },
      },
    });
    const momHandler = createGetNativePushPairingStatusHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => 'mom-uid',
      now: () => 1700000010000,
    });
    const otherHandler = createGetNativePushPairingStatusHandler({
      getDatabase: () => db,
      verifyAuthHeader: async () => 'other-uid',
      now: () => 1700000010000,
    });

    const pendingRes = createMockRes();
    await momHandler(
      { method: 'POST', body: { code: pairingCode } },
      pendingRes,
    );
    assert.equal(pendingRes.statusCode, 200);
    assert.deepEqual(pendingRes.body, { status: 'pending', deviceModel: null });

    const otherRes = createMockRes();
    await otherHandler(
      { method: 'POST', body: { code: pairingCode } },
      otherRes,
    );
    assert.equal(otherRes.statusCode, 200);
    assert.deepEqual(otherRes.body, { status: 'expired', deviceModel: null });
    assert.ok(db.store.nativePushPairingCodes[codeHash]);

    db.store.nativePushPairingCodes[codeHash] = {
      uid: 'mom-uid',
      status: 'completed',
      createdAt: 1700000000000,
      expiresAt: 1700000300000,
      completedAt: 1700000015000,
      deviceId,
      deviceModel: 'Pixel 7',
    };

    const doneRes = createMockRes();
    await momHandler({ method: 'POST', body: { code: pairingCode } }, doneRes);
    assert.equal(doneRes.statusCode, 200);
    assert.deepEqual(doneRes.body, {
      status: 'completed',
      deviceModel: 'Pixel 7',
    });
    assert.equal(db.store.nativePushPairingCodes[codeHash], undefined);
  });
});
