import { createSignal } from 'solid-js';
import { Settings } from 'lucide-solid';

import Dialog from '@components/dialogs/Dialog';
import { useI18n } from '@shared/i18n';

import type { RequestLeave } from './sections/ProfileSection';
import { SettingsPanel } from './SettingsPanel';

export function SettingsButton() {
  const { t } = useI18n();
  const [open, setOpen] = createSignal(false);

  let requestLeave: RequestLeave | undefined;

  function close() {
    if (requestLeave) requestLeave(() => setOpen(false));
    else setOpen(false);
  }

  return (
    <>
      <button
        type='button'
        title={t('settings.title')}
        aria-label={t('settings.title')}
        aria-haspopup='dialog'
        onClick={(event) => {
          // Safari can click a button without focusing it. Dialog restores
          // focus to the element that was active when it opened.
          event.currentTarget.focus();
          setOpen(true);
        }}
      >
        <Settings />
      </button>
      <Dialog open={open()} onOpenChange={close} title={t('settings.title')}>
        <SettingsPanel
          onLeaveGuard={(guard) => {
            requestLeave = guard;
          }}
        />
      </Dialog>
    </>
  );
}
