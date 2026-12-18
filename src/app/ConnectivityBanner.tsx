import { Show } from 'solid-js';
import { WifiOff } from 'lucide-solid';
import { useI18n } from '@shared/i18n';
import { connectivityStatus } from '@stores/connectivity-store';

/** Non-blocking status bar for browser offline and API unreachable states. */
export default function ConnectivityBanner() {
  const { t } = useI18n();

  const message = () => {
    const status = connectivityStatus();
    if (status === 'offline') return t('connectivity.offline');
    if (status === 'unreachable') return t('connectivity.unreachable');
    return null;
  };

  return (
    <Show when={message()}>
      {(text) => (
        <div
          role='status'
          aria-live='polite'
          class='flex items-center justify-center gap-2 border-b border-border-primary bg-bg-secondary px-3 py-1.5 text-center text-sm text-text-primary'
        >
          <WifiOff
            class='size-4 shrink-0 text-text-secondary'
            aria-hidden='true'
          />
          <span>{text()}</span>
        </div>
      )}
    </Show>
  );
}
