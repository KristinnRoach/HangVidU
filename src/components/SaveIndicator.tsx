import { Match, Switch } from 'solid-js';
import { Check } from 'lucide-solid';

import { useI18n } from '@shared/i18n';

import { Spinner } from './Spinner';

export type SaveIndicatorState = 'idle' | 'saving' | 'saved';

type SaveIndicatorProps = {
  state: SaveIndicatorState;
  savingLabel?: string;
  savedLabel?: string;
};

/**
 * Fixed-size inline status cue for controls that save immediately, keeping
 * surrounding layout steady across idle, saving, and saved states.
 */
export function SaveIndicator(props: SaveIndicatorProps) {
  const { t } = useI18n();

  return (
    <div class='inline-flex size-4 shrink-0 items-center justify-center'>
      <Switch>
        <Match when={props.state === 'saving'}>
          <div class='flex items-center justify-center text-text-secondary'>
            <Spinner
              size='1rem'
              label={props.savingLabel ?? t('shared.saving')}
            />
          </div>
        </Match>
        <Match when={props.state === 'saved'}>
          <span
            role='status'
            class='inline-flex items-center justify-center text-success'
          >
            <Check size={16} aria-hidden='true' />
            <span class='sr-only'>{props.savedLabel ?? t('shared.saved')}</span>
          </span>
        </Match>
      </Switch>
    </div>
  );
}
