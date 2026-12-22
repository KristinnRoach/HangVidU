// enable-notifications-prompt.js - Prompt user to enable push notifications

import {
  createNotification,
  buildTemplate,
} from '../../../components/base-legacy/notification.js';
import { inAppNotificationManager } from '../in-app-notification-manager.js';
import { getPushNotifications } from '@push';
import { showPushUnsupportedNotification } from './push-unsupported-notification.js';
import { showToast } from '@components/toast';
import { t, onLocaleChange } from '@shared/i18n/index.js';

const NOTIFICATION_ID = 'enable-notifications';

/**
 * Get a browser-specific "blocked" message, falling back to the generic one.
 * @param {string} browser - Browser name from detectBrowser()
 * @param {string} reason - Denial reason ('already-denied' | 'silent-block' | undefined)
 * @returns {string} Localized guidance message
 */
export function getBlockedMessage(browser, reason) {
  if (reason === 'silent-block') {
    const msg = t('notification.enable.silent_block', { browser });
    // If translation missing, fallback to interpolated string
    if (msg && msg !== 'notification.enable.silent_block') return msg;
    return `Notifications were automatically blocked by ${browser || 'your browser'}. Open site settings in the address bar to allow.`;
  }

  const browserKey = browser?.toLowerCase();
  if (['chrome', 'chromium', 'edge', 'brave'].includes(browserKey)) {
    const msg = t('notification.enable.blocked.chrome');
    if (msg && msg !== 'notification.enable.blocked.chrome') return msg;
    return 'Notifications blocked. Click the icon in the address bar to allow.';
  }
  if (browserKey === 'firefox') {
    const msg = t('notification.enable.blocked.firefox');
    if (msg && msg !== 'notification.enable.blocked.firefox') return msg;
    return 'Notifications blocked. Click the lock icon in the address bar, then Permissions.';
  }
  // Fallback to generic
  const generic = t('notification.enable.blocked');
  if (generic && generic !== 'notification.enable.blocked') return generic;
  return 'Notifications blocked. Check browser settings.';
}

/**
 * Guidance for a requestPermission() result that didn't turn notifications on.
 * Empty when the user simply dismissed the browser prompt.
 * @param {{ state: string, reason?: string, browser?: string }} result
 * @returns {string}
 */
export function getEnableFailureMessage({ state, reason, browser }) {
  if (reason === 'enable-failed') {
    return t(
      browser === 'Brave'
        ? 'notification.enable.failed_push_setup.brave'
        : 'notification.enable.failed_push_setup',
    );
  }
  if (reason === 'permission-timeout') return t('notification.enable.timeout');
  if (state === 'denied') return getBlockedMessage(browser, reason);
  return '';
}

/**
 * Show an in-app notification prompting user to enable push notifications.
 * The "Enable" button triggers the browser permission prompt (requires user gesture).
 * @returns {HTMLElement|null} The notification component, or null if already showing
 */
export function showEnableNotificationsPrompt() {
  // Don't show duplicate
  if (inAppNotificationManager.has(NOTIFICATION_ID)) {
    return inAppNotificationManager.notifications.get(NOTIFICATION_ID);
  }

  let pending = false;
  let getGuidance = () => '';

  function updateFeedback() {
    const button = notification.querySelector('.notification-btn');
    button.disabled = pending;
    button.textContent = t(
      pending ? 'notification.enable.enabling' : 'shared.enable',
    );
    notification.querySelector('[role="status"]').textContent = getGuidance();
  }

  const notification = createNotification({
    template: buildTemplate({
      header: `
        <span class="notification-icon">🔔</span>
        <span class="notification-title">[[t:notification.enable.title]]</span>
        <button class="notification-dismiss" onclick="handleDismiss" title="[[t:shared.dismiss]]">×</button>
      `,
      body: `
        <p class="notification-message">
          [[t:notification.enable.body]]
        </p>
        <p class="notification-detail" role="status"></p>
      `,
      actions: `
        <button class="notification-btn notification-btn-primary" onclick="handleEnable">
          [[t:shared.enable]]
        </button>
      `,
    }),
    className: 'notification enable-notifications-notification',
    templateFns: { t: { resolve: t, onChange: onLocaleChange } },
    handlers: {
      handleEnable: async () => {
        if (pending) return;
        pending = true;
        getGuidance = () => '';
        updateFeedback();

        try {
          const pushController = getPushNotifications();
          if (!pushController) {
            showToast(t('notification.enable.unsupported'), { tone: 'error' });
            inAppNotificationManager.remove(NOTIFICATION_ID);
            return;
          }

          const result = await pushController.requestPermission();
          if (!notification.isConnected) return;

          if (result.state === 'granted') {
            showToast(t('notification.enable.success'), { tone: 'success' });
            inAppNotificationManager.remove(NOTIFICATION_ID);
            return;
          }

          if (result.reason === 'enable-failed') {
            // Permission granted but push setup failed (e.g. service worker, subscription)
            console.error(
              '[ENABLE NOTIFICATIONS] Push setup failed:',
              result.error || result,
            );
          }

          if (result.reason === 'unsupported') {
            showPushUnsupportedNotification();
            inAppNotificationManager.remove(NOTIFICATION_ID);
            return;
          }

          getGuidance = () => getEnableFailureMessage(result);
        } catch (error) {
          console.error('[ENABLE NOTIFICATIONS] Failed:', error);
        } finally {
          pending = false;
          if (notification.isConnected) updateFeedback();
        }
      },
      handleDismiss: () => {
        inAppNotificationManager.toggleList();
        // inAppNotificationManager.remove(NOTIFICATION_ID);
      },
    },
  });

  notification.onRender(updateFeedback);
  inAppNotificationManager.add(NOTIFICATION_ID, notification);

  return notification;
}

/**
 * Remove the enable notifications prompt if showing
 */
export function hideEnableNotificationsPrompt() {
  inAppNotificationManager.remove(NOTIFICATION_ID);
}
