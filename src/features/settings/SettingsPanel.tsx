import { Match, Show, Switch, createEffect, createSignal, on } from 'solid-js';
import { ChevronLeft, Globe, Video } from 'lucide-solid';

import { useAuth } from '@auth';
import { useI18n } from '@shared/i18n';

import { CallsSection } from './sections/CallsSection';
import { LanguageSection, getLanguageName } from './sections/LanguageSection';
import { NotificationsSection } from './sections/NotificationsSection';
import {
  AccountOverview,
  ProfileSection,
  type ProfileNavigation,
  type RequestLeave,
} from './sections/ProfileSection';
import { SettingsNavRow } from './SettingsSection';

type SubView = 'profile' | 'calls' | 'language';
type SettingsView = 'overview' | SubView;

const CARD_CLASS =
  'divide-y divide-border-primary overflow-hidden rounded-xl border border-border-primary/80 bg-bg-secondary/70';

/**
 * Container-agnostic settings body. Renders a grouped overview with focused
 * sub-views whether hosted in a dialog or a dedicated view.
 */
export function SettingsPanel(props: ProfileNavigation = {}) {
  const { isLoggedIn, isLoggingOut, user } = useAuth();
  const { t, locale } = useI18n();
  const [view, setView] = createSignal<SettingsView>('overview');
  let requestLeave: RequestLeave | undefined;
  let backButtonRef: HTMLButtonElement | undefined;
  const rowRefs: Partial<Record<SubView, HTMLButtonElement>> = {};

  const signedInUid = () =>
    isLoggedIn() && !isLoggingOut() ? user()?.uid : undefined;

  // Reset sub-view state whenever the active account changes or logs out.
  createEffect(on(signedInUid, () => setView('overview'), { defer: true }));

  const activeView = (): SettingsView =>
    view() === 'profile' && !signedInUid() ? 'overview' : view();

  function openSubView(next: SubView) {
    setView(next);
    queueMicrotask(() => backButtonRef?.focus());
  }

  function returnToOverview() {
    const previous = activeView();
    setView('overview');
    if (previous !== 'overview') {
      queueMicrotask(() => rowRefs[previous]?.focus());
    }
  }

  const subViewTitle = () => {
    switch (activeView()) {
      case 'profile':
        return t('settings.profile');
      case 'calls':
        return t('settings.calls');
      case 'language':
        return t('settings.language');
      default:
        return '';
    }
  };

  return (
    <div
      class='-mx-4 -my-1 grid min-h-0 grid-cols-1 grid-rows-1'
      classList={{ 'h-68': !signedInUid() }}
    >
      <Show when={activeView() !== 'overview'}>
        <div class='col-start-1 row-start-1 flex flex-col gap-4 overflow-y-auto px-4 py-1'>
          <div class='flex items-center border-b border-border-primary pb-2.5'>
            <button
              ref={backButtonRef}
              type='button'
              onClick={() => {
                if (requestLeave) requestLeave(returnToOverview);
                else returnToOverview();
              }}
              aria-label={t('shared.back')}
              class='-my-1 -ml-2.5 flex shrink-0 cursor-pointer items-center justify-center rounded-md p-2.5 text-text-secondary hover:bg-bg-brighter hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'
            >
              <ChevronLeft size={20} aria-hidden='true' />
            </button>
            <h3 class='m-0 text-sm font-semibold text-text-primary'>
              {subViewTitle()}
            </h3>
          </div>

          <Switch>
            <Match when={activeView() === 'profile'}>
              <Show when={signedInUid()} keyed>
                <ProfileSection
                  hideTitle
                  onLeaveGuard={(guard) => {
                    requestLeave = guard;
                    props.onLeaveGuard?.(guard);
                  }}
                />
              </Show>
            </Match>
            <Match when={activeView() === 'calls'}>
              <CallsSection hideTitle />
            </Match>
            <Match when={activeView() === 'language'}>
              <LanguageSection hideTitle />
            </Match>
          </Switch>
        </div>
      </Show>
      {/* The overview sizes the shared grid cell even when hidden. Guests
          have just two rows, so reserve space for the Calls controls. */}
      <div
        class='col-start-1 row-start-1 flex min-w-0 flex-col gap-5 overflow-y-auto px-4 py-1'
        classList={{ invisible: activeView() !== 'overview' }}
        inert={activeView() !== 'overview'}
      >
        {/* Keyed by uid so account switches/logout reset transient state cleanly. */}
        <Show when={signedInUid()} keyed>
          <section
            class='flex flex-col gap-2'
            aria-label={t('settings.account')}
          >
            <h3 class='m-0 px-0.5 text-sm font-semibold text-sky-300'>
              {t('settings.account')}
            </h3>
            <div class={CARD_CLASS}>
              <AccountOverview
                profileButtonRef={(el) => {
                  rowRefs.profile = el;
                }}
                onEditProfile={() => openSubView('profile')}
              />
            </div>
          </section>
        </Show>

        <section
          class='flex flex-col gap-2'
          aria-label={t('settings.this_device')}
        >
          <Show when={signedInUid()}>
            <h3 class='m-0 px-0.5 text-sm font-semibold text-sky-300'>
              {t('settings.this_device')}
            </h3>
          </Show>
          <div class={CARD_CLASS}>
            <SettingsNavRow
              ref={(el) => {
                rowRefs.calls = el;
              }}
              icon={<Video size={18} />}
              title={t('settings.calls')}
              subtitle={`${t('settings.camera')} · ${t('settings.microphone')}`}
              onClick={() => openSubView('calls')}
            />
            <Show when={signedInUid()} keyed>
              <div class='px-3.5 py-3'>
                <NotificationsSection hideTitle />
              </div>
            </Show>
            <SettingsNavRow
              ref={(el) => {
                rowRefs.language = el;
              }}
              icon={<Globe size={18} />}
              title={t('settings.language')}
              subtitle={getLanguageName(locale())}
              subtitleLang={locale()}
              onClick={() => openSubView('language')}
            />
          </div>
        </section>
      </div>
    </div>
  );
}
