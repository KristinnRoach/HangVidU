import { Match, Show, Switch, createEffect, createSignal, on } from 'solid-js';
import { ChevronLeft, Globe, Video } from 'lucide-solid';

import { useAuth } from '@auth';
import { useI18n } from '@shared/i18n';

import { CallsSection } from './sections/CallsSection';
import { LanguageSection, getLanguageName } from './sections/LanguageSection';
import { NotificationsSection } from './sections/NotificationsSection';
import { AccountOverview, ProfileSection } from './sections/ProfileSection';
import { SettingsNavRow } from './SettingsSection';

type SubView = 'profile' | 'calls' | 'language';
type SettingsView = 'overview' | SubView;

const CARD_CLASS =
  'divide-y divide-border-primary overflow-hidden rounded-lg border border-border-primary bg-bg-secondary/60';

/**
 * Container-agnostic settings body. Renders a grouped overview with focused
 * sub-views whether hosted in a dialog or a dedicated view.
 */
export function SettingsPanel() {
  const { isLoggedIn, isLoggingOut, user } = useAuth();
  const { t, locale } = useI18n();
  const [view, setView] = createSignal<SettingsView>('overview');
  const [subViewMinHeight, setSubViewMinHeight] = createSignal<number>();

  let overviewRef: HTMLDivElement | undefined;
  let backButtonRef: HTMLButtonElement | undefined;
  const rowRefs: Partial<Record<SubView, HTMLButtonElement>> = {};

  const signedInUid = () =>
    isLoggedIn() && !isLoggingOut() ? user()?.uid : undefined;

  // Reset sub-view state whenever the active account changes or logs out.
  createEffect(
    on(
      signedInUid,
      () => {
        setView('overview');
        setSubViewMinHeight(undefined);
      },
      { defer: true },
    ),
  );

  const activeView = (): SettingsView =>
    view() === 'profile' && !signedInUid() ? 'overview' : view();

  function openSubView(next: SubView) {
    // Keep the dialog at the overview's height so drilling into a shorter
    // sub-view doesn't shrink and shift the dialog vertically.
    const height = overviewRef?.getBoundingClientRect().height ?? 0;
    setSubViewMinHeight(height > 0 ? Math.ceil(height) : undefined);
    setView(next);
    queueMicrotask(() => backButtonRef?.focus());
  }

  function returnToOverview() {
    const previous = activeView();
    setView('overview');
    setSubViewMinHeight(undefined);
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
    <Show
      when={activeView() === 'overview'}
      fallback={
        <div
          class='flex flex-col gap-4'
          style={
            subViewMinHeight()
              ? { 'min-height': `${subViewMinHeight()}px` }
              : undefined
          }
        >
          <div class='flex items-center gap-1.5 border-b border-border-primary pb-2.5'>
            <button
              ref={backButtonRef}
              type='button'
              onClick={returnToOverview}
              aria-label={t('shared.back')}
              class='-ml-1 flex shrink-0 cursor-pointer items-center justify-center rounded-md p-1 text-text-secondary hover:bg-bg-brighter hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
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
                <ProfileSection hideTitle />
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
      }
    >
      <div ref={overviewRef} class='flex flex-col gap-4'>
        {/* Keyed by uid so account switches/logout reset transient state cleanly. */}
        <Show when={signedInUid()} keyed>
          <section
            class='flex flex-col gap-2'
            aria-label={t('settings.account')}
          >
            <h3 class='m-0 text-xs font-semibold tracking-wide text-text-secondary'>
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
            <h3 class='m-0 text-xs font-semibold tracking-wide text-text-secondary'>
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
    </Show>
  );
}
