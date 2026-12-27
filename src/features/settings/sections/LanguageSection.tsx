import { For, createSignal } from 'solid-js';

import { SaveIndicator } from '@components/SaveIndicator';
import { useI18n, type Locale } from '@shared/i18n';

import { SettingsSection } from '../SettingsSection';

// Language names stay in their own language so a user can find theirs
// regardless of the current locale.
const LANGUAGES: { locale: Locale; name: string }[] = [
  { locale: 'en', name: 'English' },
  { locale: 'is', name: 'Íslenska' },
];

export function getLanguageName(locale: Locale): string {
  return LANGUAGES.find((item) => item.locale === locale)?.name ?? locale;
}

export function LanguageSection(props: { hideTitle?: boolean } = {}) {
  const { t, locale, setLocale } = useI18n();
  const [saved, setSaved] = createSignal(false);

  function choose(next: Locale) {
    setLocale(next);
    setSaved(true);
  }

  return (
    <SettingsSection
      as='fieldset'
      title={t('settings.language')}
      hideTitle={props.hideTitle}
    >
      <div class='flex flex-col gap-2'>
        <For each={LANGUAGES}>
          {(language) => (
            <div class='flex items-center justify-between gap-3'>
              <label class='flex min-w-0 flex-1 items-center gap-3 text-sm text-text-primary'>
                <input
                  type='radio'
                  name='settings-language'
                  value={language.locale}
                  class='size-4 shrink-0 cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
                  checked={locale() === language.locale}
                  onChange={() => choose(language.locale)}
                />
                <span lang={language.locale}>{language.name}</span>
              </label>
              <SaveIndicator
                state={
                  saved() && locale() === language.locale ? 'saved' : 'idle'
                }
              />
            </div>
          )}
        </For>
      </div>
    </SettingsSection>
  );
}
