const crypto = require('node:crypto');

/**
 * Derives a stable storage key from a browser push endpoint.
 */
function getSubscriptionId(endpoint) {
  return crypto
    .createHash('sha256')
    .update(endpoint)
    .digest('hex')
    .slice(0, 40);
}

function maskSubscriptionKey(key) {
  if (!key) return 'unknown';
  return `${key.slice(0, 8)}...${key.slice(-6)}`;
}

/**
 * Produces the RTDB update map needed to ensure a push target belongs to one user.
 */
async function getExclusiveOwnershipUpdates(
  db,
  { ownerIndexPath, userCollection, currentUid, itemId },
) {
  const indexedOwnerSnapshot = await db
    .ref(`${ownerIndexPath}/${itemId}`)
    .once('value');
  const indexedOwnerUid = indexedOwnerSnapshot.val();
  const updates = {
    [`${ownerIndexPath}/${itemId}`]: currentUid,
  };
  const removedFromUserIds = [];

  if (indexedOwnerUid && indexedOwnerUid !== currentUid) {
    updates[`users/${indexedOwnerUid}/${userCollection}/${itemId}`] = null;
    removedFromUserIds.push(indexedOwnerUid);
  }

  return { updates, removedFromUserIds };
}

/**
 * Produces the RTDB update map needed to ensure a subscription belongs to one user.
 */
function getExclusiveSubscriptionOwnershipUpdates(
  db,
  currentUid,
  subscriptionId,
) {
  return getExclusiveOwnershipUpdates(db, {
    ownerIndexPath: 'pushSubscriptionOwners',
    userCollection: 'pushSubscriptions',
    currentUid,
    itemId: subscriptionId,
  });
}

/**
 * Produces the RTDB update map needed to ensure a native push token belongs to one user.
 */
function getExclusiveNativeTokenOwnershipUpdates(db, currentUid, tokenId) {
  return getExclusiveOwnershipUpdates(db, {
    ownerIndexPath: 'nativePushTokenOwners',
    userCollection: 'nativePushTokens',
    currentUid,
    itemId: tokenId,
  });
}

module.exports = {
  getExclusiveNativeTokenOwnershipUpdates,
  getExclusiveSubscriptionOwnershipUpdates,
  getSubscriptionId,
  getTokenId: getSubscriptionId,
  maskSubscriptionKey,
};
