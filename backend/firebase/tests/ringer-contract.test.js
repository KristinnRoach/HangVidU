// These values are used by installed HangVidU Ringer apps. Changing them breaks
// ringing on phones that can't easily be updated; add new names alongside old
// ones instead.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildCallPayload,
} = require('../push-notifications/notification-payload-builder');
const {
  createFcmCallSender,
} = require('../push-notifications/ringer/fcm-delivery');
const {
  createStartNativePushPairingHandler,
} = require('../push-notifications/ringer/start-native-push-pairing-handler');
const {
  createRegisterNativePushTokenHandler,
} = require('../push-notifications/ringer/register-native-push-token-handler');
const {
  createRemoveNativePushTokenHandler,
} = require('../push-notifications/ringer/remove-native-push-token-handler');
const {
  createDeclineNativeCallHandler,
} = require('../push-notifications/ringer/decline-native-call-handler');
const { createMockDb, createMockRes } = require('./helpers/mocks');

// Same formats as the Ringer's DeviceCredentialGenerator: 16 random bytes as
// lowercase hex, 32 random bytes as unpadded base64url, and lowercase sha256 hex.
const deviceId = '0123456789abcdef0123456789abcdef';
const deviceSecret = 'Ab9-_'.repeat(8) + 'xyz';
const deviceSecretHash = crypto
  .createHash('sha256')
  .update(deviceSecret, 'utf8')
  .digest('hex');
const deviceRequest = (body, secret = deviceSecret) => ({
  method: 'POST',
  headers: { authorization: `Device ${deviceId}.${secret}` },
  body,
});
const pairedDb = () =>
  createMockDb({
    nativePushDevices: {
      [deviceId]: { uid: 'mom-uid', secretHash: deviceSecretHash },
    },
  });
const call = {
  roomId: 'room-1',
  callInviteId: 'invite-1',
  joinRoomId: 'join-1',
  callerId: 'kid-uid',
  callerName: 'Kid',
  targetUserId: 'mom-uid',
};
const assertStrings = (object, keys) => {
  for (const key of keys) assert.equal(typeof object[key], 'string', key);
};

describe('Ringer wire contract', () => {
  it('sends data-only, high-priority FCM messages the Ringer parses', async () => {
    const sent = [];
    const send = createFcmCallSender({
      getDatabase: () =>
        createMockDb({
          users: {
            'mom-uid': { nativePushTokens: { t1: { token: 'fcm-1' } } },
          },
        }),
      getMessaging: () => ({
        async sendEachForMulticast(message) {
          sent.push(message);
          return { responses: [{ success: true }] };
        },
      }),
    });
    const types = [
      'incoming_call',
      'missed_call',
      'call_answered',
      'call_declined',
    ];
    for (const type of types) {
      await send('mom-uid', buildCallPayload({ ...call, type }));
    }

    assert.deepEqual(
      sent.map((message) => message.data.type),
      types,
    );
    for (const message of sent) {
      assert.equal(message.notification, undefined);
      assert.equal(message.android.priority, 'high');
      assert.ok(
        Object.values(message.data).every((v) => typeof v === 'string'),
      );
    }
    // prettier-ignore
    assertStrings(sent[0].data, ['title', 'body', 'roomId', 'callInviteId', 'joinRoomId',
      'callerId', 'callerName', 'targetUserId', 'notificationId', 'timestamp']);
    // The missed-call link opens the room, or the caller when there is no room.
    assert.equal(sent[1].data.roomId, 'room-1');
    assert.equal(sent[1].data.callerId, 'kid-uid');
    for (const stop of sent.slice(2)) {
      assert.equal(stop.data.roomId, 'room-1');
      assert.equal(stop.data.callInviteId, 'invite-1');
    }
  });

  it('exports the functions the Ringer calls in europe-west1', () => {
    const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    const ringerEndpoints = [
      'startNativePushPairing',
      'registerNativePushToken',
      'removeNativePushToken',
      'declineNativeCall',
    ];
    for (const name of ringerEndpoints) {
      const handler = `handle${name[0].toUpperCase()}${name.slice(1)}`;
      const exported = `exports\\.${name} = onRequest\\(\\s*\\{[^}]*region: REGION,?\\s*\\},\\s*${handler},?\\s*\\)`;
      assert.match(index, new RegExp(exported));
    }
    assert.equal(
      require('../push-notifications/config').REGION,
      'europe-west1',
    );
  });

  it('accepts the pairing request body and returns sessionId/expiresAt', async () => {
    const handler = createStartNativePushPairingHandler({
      getDatabase: () => createMockDb(),
      generateSessionId: () => 'a'.repeat(43),
      now: () => 1700000000000,
    });
    const res = createMockRes();
    await handler(
      {
        method: 'POST',
        body: {
          token: 'fcm-token-1',
          platform: 'android',
          deviceId,
          deviceSecretHash,
          deviceInfo: { model: 'Pixel 7', osVersion: '14', appVersion: '1.0' },
        },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assertStrings(res.body, ['sessionId']);
    assert.ok(Number.isInteger(res.body.expiresAt));
  });

  it('authenticates `Device <deviceId>.<deviceSecret>` for register, remove and decline', async () => {
    const db = pairedDb();
    const register = createRegisterNativePushTokenHandler({
      getDatabase: () => db,
      getAuth: () => ({ getUser: async () => ({ displayName: 'Mom' }) }),
    });
    const registerRes = createMockRes();
    const registerBody = { token: 'fcm-token-1', platform: 'android' };
    await register(deviceRequest(registerBody), registerRes);
    assert.equal(registerRes.statusCode, 200);
    assertStrings(registerRes.body, ['tokenId', 'accountLabel']);

    // The Ringer treats exactly 401 as "pairing revoked" and asks to reconnect.
    const revokedRes = createMockRes();
    await register(deviceRequest(registerBody, 'x'.repeat(43)), revokedRes);
    assert.equal(revokedRes.statusCode, 401);

    const remove = createRemoveNativePushTokenHandler({
      getDatabase: () => db,
    });
    const removeRes = createMockRes();
    await remove(deviceRequest({ token: 'fcm-token-1' }), removeRes);
    assert.equal(removeRes.statusCode, 200);

    let forwarded;
    const decline = createDeclineNativeCallHandler({
      getDatabase: pairedDb,
      fetch: async (url, init) => {
        forwarded = JSON.parse(init.body);
        return new Response('{"ok":true}', { status: 200 });
      },
      apiUrl: 'https://api.example.test/',
      declineKey: 'test-key',
    });
    const declineRes = createMockRes();
    const { roomId, callerId, callInviteId } = call;
    await decline(
      deviceRequest({ roomId, callerId, callInviteId }),
      declineRes,
    );
    assert.equal(declineRes.statusCode, 200);
    assert.deepEqual(
      [forwarded.conversationId, forwarded.callerId, forwarded.callInviteId],
      [roomId, callerId, callInviteId],
    );
  });
});
