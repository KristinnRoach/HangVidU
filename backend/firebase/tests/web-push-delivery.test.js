const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');

const { createMockDb } = require('./helpers/mocks');

const db = createMockDb({
  users: {
    bob: {
      pushSubscriptions: {
        mac: { subscription: { endpoint: 'https://push.example/mac' } },
        phone: { subscription: { endpoint: 'https://push.example/phone' } },
      },
    },
    solo: {
      pushSubscriptions: {
        mac: { subscription: { endpoint: 'https://push.example/mac' } },
      },
    },
  },
});
const send = mock.fn(async () => {});
function stubModule(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
stubModule('firebase-admin/database', { getDatabase: () => db });
stubModule('../push-notifications/config', {
  ensureWebPushConfigured() {},
  webpush: { sendNotification: send },
});
const {
  sendWebPushToUser,
} = require('../push-notifications/web-push-delivery');

describe('sendWebPushToUser', () => {
  const payload = (type) => ({ data: { type, notificationId: 'invite-1' } });
  const excludeEndpoint = 'https://push.example/mac';

  it('skips the browser that handled the call and replaces an undelivered ring', async () => {
    await sendWebPushToUser('bob', payload('incoming_call'));
    const ringTopic = send.mock.calls[0].arguments[2].topic;
    send.mock.resetCalls();

    const result = await sendWebPushToUser('bob', payload('call_answered'), {
      excludeEndpoint,
    });

    assert.equal(result.successCount, 1);
    assert.equal(send.mock.callCount(), 1);
    const [subscription, , options] = send.mock.calls[0].arguments;
    assert.equal(subscription.endpoint, 'https://push.example/phone');
    assert.equal(options.urgency, 'high');
    assert.ok(ringTopic);
    assert.equal(options.topic, ringTopic);
  });

  it('counts no targets when only the handling browser is subscribed', async () => {
    const result = await sendWebPushToUser('solo', payload('call_answered'), {
      excludeEndpoint,
    });
    assert.equal(result.totalSubscriptions, 0);
    assert.equal(result.failureCount, 0);
  });
});
