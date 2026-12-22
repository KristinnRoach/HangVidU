import { Show } from 'solid-js';

import { useAuth } from '@auth';

import { CallsSection } from './sections/CallsSection';
import { LanguageSection } from './sections/LanguageSection';
import { NotificationsSection } from './sections/NotificationsSection';
import { ProfileSection } from './sections/ProfileSection';

/**
 * Container-agnostic settings body. Renders the same stack of sections whether
 * hosted in a dialog, a dedicated view, or a dropdown.
 */
export function SettingsPanel() {
  const { isLoggedIn, isLoggingOut, user } = useAuth();
  const signedInUid = () =>
    isLoggedIn() && !isLoggingOut() ? user()?.uid : undefined;

  return (
    <div class='flex flex-col divide-y divide-border-primary'>
      {/* Keyed by uid so account switches/logout reset transient inputs and
          dispose pending saves cleanly. */}
      <Show when={signedInUid()} keyed>
        <div class='py-4 first:pt-0 last:pb-0'>
          <ProfileSection />
        </div>
        <div class='py-4 first:pt-0 last:pb-0'>
          <NotificationsSection />
        </div>
      </Show>
      <div class='py-4 first:pt-0 last:pb-0'>
        <CallsSection />
      </div>
      <div class='py-4 first:pt-0 last:pb-0'>
        <LanguageSection />
      </div>
    </div>
  );
}
