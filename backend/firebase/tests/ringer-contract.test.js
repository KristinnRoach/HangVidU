// These values are used by installed HangVidU Ringer apps. Changing them breaks
// ringing on phones that can't easily be updated; add new names alongside old
// ones instead.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { REGION } = require('../push-notifications/config');
const {
  buildCallPayload,
} = require('../push-notifications/notification-payload-builder');
const {
  buildAndroidCallConfig,
  buildFcmDataMap,
} = require('../push-notifications/fcm-delivery');
const {
  hashSecret,
} = require('../push-notifications/native-push-device-store');
const {
  createStartNativePushPairingHandler,
} = require('../push-notifications/start-native-push-pairing-handler');
const {
  createRegisterNativePushTokenHandler,
} = require('../push-notifications/register-native-push-token-handler');
const {
  createDeclineNativeCallHandler,
} = require('../push-notifications/decline-native-call-handler');
const { createMockDb, createMockRes } = require('./helpers/mocks');

const deviceId = '0123456789abcdef0123456789abcdef';
const deviceSecret = 's'.repeat(43);
const deviceRequest = (body) => ({
  method: 'POST',
  headers: { authorization: `Device ${deviceId}.${deviceSecret}` },
  body,
});
const pairedDb = () =>
  createMockDb({
    nativePushDevices: {
      [deviceId]: { uid: 'mom-uid', secretHash: hashSecret(deviceSecret) },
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

describe('Ringer wire contract', () => {
  it('sends high-priority FCM data with the keys the Ringer parses', () => {
    const fcm = (type) => buildFcmDataMap(buildCallPayload({ ...call, type }));
    // prettier-ignore
    const callKeys = ['type', 'title', 'body', 'roomId', 'callInviteId', 'joinRoomId',
      'callerId', 'callerName', 'targetUserId', 'notificationId', 'timestamp'];

    const incoming = fcm('incoming_call');
    assert.deepEqual(Object.keys(incoming).sort(), [...callKeys].sort());
    assert.equal(incoming.type, 'incoming_call');
    assert.ok(Object.values(incoming).every((v) => typeof v === 'string'));
    assert.equal(fcm('missed_call').type, 'missed_call');
    for (const type of ['call_answered', 'call_declined']) {
      const stop = fcm(type);
      assert.equal(stop.type, type);
      assert.equal(stop.roomId, 'room-1');
      assert.equal(stop.callInviteId, 'invite-1');
    }
    for (const type of ['incoming_call', 'missed_call', 'call_declined']) {
      const payload = buildCallPayload({ ...call, type });
      assert.equal(buildAndroidCallConfig(payload).priority, 'high');
    }
  });

  it('exports the functions the Ringer calls in its region', () => {
    const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    const ringerEndpoints = [
      'startNativePushPairing',
      'registerNativePushToken',
      'removeNativePushToken',
      'declineNativeCall',
    ];
    for (const name of ringerEndpoints) {
      assert.match(index, new RegExp(`exports\\.${name} = onRequest\\(`));
    }
    assert.equal(REGION, 'europe-west1');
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
          deviceSecretHash: hashSecret(deviceSecret),
          deviceInfo: { model: 'Pixel 7', osVersion: '14', appVersion: '1.0' },
        },
      },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['expiresAt', 'sessionId']);
  });

  it('authenticates `Device <deviceId>.<deviceSecret>` for register and decline', async () => {
    const db = pairedDb();
    const register = createRegisterNativePushTokenHandler({
      getDatabase: () => db,
      getAuth: () => ({ getUser: async () => ({ displayName: 'Mom' }) }),
    });
    const registerRes = createMockRes();
    await register(
      deviceRequest({ token: 'fcm-token-1', platform: 'android' }),
      registerRes,
    );
    assert.equal(registerRes.statusCode, 200);
    assert.equal(registerRes.body.accountLabel, 'Mom');
    assert.equal(typeof registerRes.body.tokenId, 'string');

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
