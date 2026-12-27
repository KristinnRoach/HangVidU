import { CallDevicesSetting } from '@features/call';
import { useI18n } from '@shared/i18n';

import { SettingsSection } from '../SettingsSection';

export function CallsSection(props: { hideTitle?: boolean } = {}) {
  const { t } = useI18n();

  return (
    <SettingsSection title={t('settings.calls')} hideTitle={props.hideTitle}>
      <CallDevicesSetting />
    </SettingsSection>
  );
}
