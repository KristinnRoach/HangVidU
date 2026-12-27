import { PushNotificationsSetting } from '@features/notifications';
import { useI18n } from '@shared/i18n';

import { SettingsSection } from '../SettingsSection';

export function NotificationsSection(props: { hideTitle?: boolean } = {}) {
  const { t } = useI18n();

  return (
    <SettingsSection
      title={t('notification.toggle')}
      hideTitle={props.hideTitle}
    >
      <PushNotificationsSetting />
    </SettingsSection>
  );
}
