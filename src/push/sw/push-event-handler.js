import { CALLING_TTL_MS } from '../../../shared/constants';
import {
  buildNotificationPresentation,
  isIncomingCallType,
} from './notification-presentation.js';

/**
 * Parses incoming push payloads from JSON when possible, with a text fallback.
 */
function parsePushPayload(event) {
  try {
    return event.data?.json() || {};
  } catch {
    return { title: 'Notification', body: event.data?.text() || '' };
  }
}

/**
 * Service-worker push entrypoint for native notification presentation.
 *
 * Always shows the notification — no foreground suppression. Under
 * userVisibleOnly, skipping showNotification consumes Chrome's per-origin
 * silent-push budget, which eventually throttles/stops delivery (a prime suspect
 * for notifications "suddenly stopping" on Android).
 * ponytail: if foreground de-dup is wanted later, do it server-side (skip the
 * push when the recipient has a live ConversationChannel socket), not here.
 */
export async function handlePushEvent(event) {
  const payload = parsePushPayload(event);
  const presentation = buildNotificationPresentation(
    payload,
    import.meta.env.BASE_URL,
  );
  // Tags identify replacements, not deliveries; this lets the delayed close
  // target only the notification this push showed.
  const pushId = crypto.randomUUID();
  presentation.options.data = { ...presentation.options.data, pushId };

  try {
    await self.registration.showNotification(
      presentation.title,
      presentation.options,
    );
  } catch (error) {
    console.error('[SW] showNotification failed', error);
    throw error;
  }

  try {
    await closeEndedRings(pushId, presentation.tag);
  } catch (error) {
    console.warn('[SW] ended call notification cleanup failed', error);
  }

  try {
    const clients = await getWindowClients();
    clients.forEach((client) =>
      client.postMessage({ type: 'PUSH_NOTIFICATION_SHOWN' }),
    );

    // Android and iOS can ignore the page's immediate close() and leave the
    // notification in the shade. Close it from the SW after the heads-up/sound
    // has played, only while the app is still focused, so background delivery
    // is unchanged.
    if (!clients.some(isFocusedVisible)) return;
    await new Promise((resolve) =>
      setTimeout(resolve, FOREGROUND_CLOSE_DELAY_MS),
    );
    const notifications = await self.registration.getNotifications();
    if (!(await getWindowClients()).some(isFocusedVisible)) return;

    notifications
      .filter((n) => n.data?.pushId === pushId)
      .forEach((n) => n.close());
  } catch (error) {
    console.warn('[SW] foreground notification cleanup failed', error);
  }
}

const FOREGROUND_CLOSE_DELAY_MS = 4000;

/**
 * Closes "Tap to answer" notifications for calls that are over: replaced by the
 * push just shown, or past the ringing time.
 *
 * Safari doesn't replace notifications by tag (webkit.org/b/258922). Newer
 * versions also ignore close() for the first 30 s (webkit.org/b/309940), so a
 * ring answered sooner stays until the next push or until the app is opened.
 */
async function closeEndedRings(pushId, tag) {
  const notifications = await self.registration.getNotifications();
  notifications
    .filter(
      ({ data, tag: ringTag }) =>
        isIncomingCallType(data?.type) &&
        data.pushId !== pushId &&
        (ringTag === tag || Date.now() - data.timestamp > CALLING_TTL_MS),
    )
    .forEach((n) => n.close());
}

function getWindowClients() {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true });
}

function isFocusedVisible(client) {
  return client.focused && client.visibilityState === 'visible';
}
