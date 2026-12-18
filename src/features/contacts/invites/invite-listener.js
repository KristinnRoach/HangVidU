import { getLoggedInUserId, getLoggedInUserToken } from '@auth';
import { showToast } from '@components/toast';
import { getHangViduApiBaseUrl } from '../../../infra/hangvidu-api-url.js';
import { subscribeToUserMailbox, subscribeToWakeSignals } from '@realtime';
import { dispatchCommand } from '@shared/events/index.js';
import { t } from '@shared/i18n/index.js';
import { reloadContacts } from '../../../stores/contacts-store.js';
import {
  acceptContactRequest,
  declineContactRequest,
  listIncomingContactRequests,
} from '../../../stores/user-profile-store.js';

const pendingNotificationIds = new Set();

async function showRequestNotification(request) {
  const fromUserId = request?.fromId;
  if (!fromUserId) return;
  const notificationId = `invite-${fromUserId}`;
  if (pendingNotificationIds.has(notificationId)) return;
  pendingNotificationIds.add(notificationId);
  const inviteData = { fromName: request.fromName || t('contact.no_name') };

  dispatchCommand('cmd:app-notifications:invite:add', {
    notificationId,
    fromUserId,
    inviteData,
    onAccept: async () => {
      try {
        await acceptContactRequest(fromUserId);
        await reloadContacts();
        showToast(
          t('notification.invite.accepted', { name: inviteData.fromName }),
          { tone: 'success' },
        );
        dispatchCommand('cmd:app-notifications:invite:remove', {
          notificationId,
        });
      } catch (error) {
        console.error('[CONTACT REQUESTS] Failed to accept request:', error);
        showToast(t('notification.invite.accept_failed'), { tone: 'error' });
      } finally {
        pendingNotificationIds.delete(notificationId);
      }
    },
    onDecline: async () => {
      try {
        await declineContactRequest(fromUserId);
        dispatchCommand('cmd:app-notifications:invite:remove', {
          notificationId,
        });
      } catch (error) {
        console.error('[CONTACT REQUESTS] Failed to decline request:', error);
      } finally {
        pendingNotificationIds.delete(notificationId);
      }
    },
  });
}

async function syncIncomingRequests(isStopped = () => false) {
  const requests = await listIncomingContactRequests();
  if (isStopped()) return;
  const activeNotificationIds = new Set();
  for (const request of requests) {
    if (isStopped()) return;
    if (request?.fromId) activeNotificationIds.add(`invite-${request.fromId}`);
    await showRequestNotification(request);
  }
  if (isStopped()) return;
  for (const notificationId of pendingNotificationIds) {
    if (activeNotificationIds.has(notificationId)) continue;
    dispatchCommand('cmd:app-notifications:invite:remove', { notificationId });
    pendingNotificationIds.delete(notificationId);
  }
  await reloadContacts();
}

export function setupInviteListener() {
  let stopped = false;
  let initialSyncSucceeded = false;
  let syncInFlight = false;
  let syncQueued = false;

  const runSync = async (label) => {
    if (stopped) return;
    if (syncInFlight) {
      syncQueued = true;
      return;
    }
    syncInFlight = true;
    try {
      await syncIncomingRequests(() => stopped);
      if (!stopped) initialSyncSucceeded = true;
    } catch (error) {
      if (!stopped) console.warn(`[CONTACT REQUESTS] ${label} failed:`, error);
    } finally {
      syncInFlight = false;
      if (syncQueued && !stopped) {
        syncQueued = false;
        void runSync('Queued sync');
      }
    }
  };

  void runSync('Initial sync');

  // If the initial sync failed (e.g. startup timeout), retry on online or
  // foreground wake so already-pending invites recover without a reload.
  const unsubscribeWake = subscribeToWakeSignals(() => {
    if (!initialSyncSucceeded) {
      void runSync('Wake sync');
    }
  });

  const unsubscribeMailbox = subscribeToUserMailbox(
    {
      localUID: getLoggedInUserId(),
      baseUrl: getHangViduApiBaseUrl(),
      getToken: getLoggedInUserToken,
    },
    (envelope) => {
      if (envelope.t !== 'contact_request') return;
      void runSync('Live sync');
    },
  );

  return () => {
    stopped = true;
    try {
      unsubscribeWake();
    } finally {
      try {
        unsubscribeMailbox();
      } finally {
        // Dismiss still-pending invite notifications so their accept/decline
        // callbacks can't fire under the next session (logout / account switch).
        for (const notificationId of pendingNotificationIds) {
          dispatchCommand('cmd:app-notifications:invite:remove', {
            notificationId,
          });
        }
        pendingNotificationIds.clear();
      }
    }
  };
}
