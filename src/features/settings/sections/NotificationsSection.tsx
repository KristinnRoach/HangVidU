import { PushNotificationsSetting } from '@features/notifications';
import { useI18n } from '@shared/i18n';

import { SettingsSection } from '../SettingsSection';

export function NotificationsSection() {
  const { t } = useI18n();

  return (
    <SettingsSection title={t('notification.toggle')}>
      <PushNotificationsSetting />
    </SettingsSection>
  );
}
