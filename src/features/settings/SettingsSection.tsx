import { createUniqueId, type JSX } from 'solid-js';

type SettingsSectionProps = {
  title: string;
  /** Use 'fieldset' for radio/checkbox groups that belong to one accessible group. */
  as?: 'section' | 'fieldset';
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
        <legend class='mb-2 p-0 text-sm font-medium text-text-secondary'>
          {props.title}
        </legend>
        {props.children}
      </fieldset>
    );
  }

  return (
    <section aria-labelledby={headingId} class='flex flex-col gap-3'>
      <h3 id={headingId} class='m-0 text-sm font-medium text-text-secondary'>
        {props.title}
      </h3>
      {props.children}
    </section>
  );
}
