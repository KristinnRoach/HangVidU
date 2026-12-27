import { createUniqueId, Show, type JSX } from 'solid-js';
import { ChevronRight } from 'lucide-solid';

type SettingsSectionProps = {
  title: string;
  /** Use 'fieldset' for radio/checkbox groups that belong to one accessible group. */
  as?: 'section' | 'fieldset';
  /** Keep the heading/legend accessible when a parent view already displays it. */
  hideTitle?: boolean;
  children: JSX.Element;
};

/**
 * Container-agnostic layout wrapper shared by every settings section so future
 * settings follow one visual and accessible pattern regardless of host UI.
 */
export function SettingsSection(props: SettingsSectionProps) {
  const headingId = createUniqueId();

  if (props.as === 'fieldset') {
    return (
      <fieldset class='m-0 flex flex-col gap-3 border-0 p-0'>
        <legend
          class={
            props.hideTitle
              ? 'sr-only'
              : 'mb-2 p-0 text-sm font-medium text-text-secondary'
          }
        >
          {props.title}
        </legend>
        {props.children}
      </fieldset>
    );
  }

  return (
    <section aria-labelledby={headingId} class='flex flex-col gap-3'>
      <h3
        id={headingId}
        class={
          props.hideTitle
            ? 'sr-only'
            : 'm-0 text-sm font-medium text-text-secondary'
        }
      >
        {props.title}
      </h3>
      {props.children}
    </section>
  );
}

type SettingsNavRowProps = {
  icon: JSX.Element;
  title: string;
  subtitle?: string;
  subtitleLang?: string;
  onClick: () => void;
  ref?: (el: HTMLButtonElement) => void;
};

export function SettingsNavRow(props: SettingsNavRowProps) {
  return (
    <button
      ref={props.ref}
      type='button'
      onClick={props.onClick}
      class='flex w-full cursor-pointer items-center gap-3 rounded-none px-3.5 py-3 text-left transition-colors hover:bg-bg-brighter focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'
    >
      <span class='shrink-0 text-text-secondary' aria-hidden='true'>
        {props.icon}
      </span>
      <span class='min-w-0 flex-1'>
        <span class='block truncate text-sm font-medium text-text-primary'>
          {props.title}
        </span>
        <Show when={props.subtitle}>
          <span
            lang={props.subtitleLang}
            class='mt-0.5 block truncate text-xs text-text-tertiary'
          >
            {props.subtitle}
          </span>
        </Show>
      </span>
      <ChevronRight
        size={16}
        aria-hidden='true'
        class='shrink-0 text-text-tertiary'
      />
    </button>
  );
}
