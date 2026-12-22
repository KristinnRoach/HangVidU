import { CallDevicesSetting } from '@features/call';
import { useI18n } from '@shared/i18n';

import { SettingsSection } from '../SettingsSection';

export function CallsSection() {
  const { t } = useI18n();

  return (
    <SettingsSection title={t('settings.calls')}>
      <CallDevicesSetting />
    </SettingsSection>
  );
}
