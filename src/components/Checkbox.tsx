import { Show, createEffect, createUniqueId, type JSX } from 'solid-js';

type Props = {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  /** Helper text below the label, associated via aria-describedby. */
  description?: string;
  /** Optional content placed at the trailing edge of the checkbox row, outside the label. */
  trailing?: JSX.Element;
  children: JSX.Element;
};

export default function Checkbox(props: Props) {
  let input!: HTMLInputElement;
  const descriptionId = createUniqueId();
  createEffect(() => {
    input.indeterminate = props.indeterminate ?? false;
  });
  return (
    <>
      <div class='flex min-w-0 items-center justify-between gap-3'>
        <label class='flex min-w-0 flex-1 items-center gap-3 text-sm text-text-primary'>
          <input
            ref={input}
            type='checkbox'
            class='size-4 shrink-0 cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50'
            checked={props.checked}
            disabled={props.disabled}
            aria-describedby={props.description ? descriptionId : undefined}
            onChange={(event) => props.onChange(event.currentTarget.checked)}
          />
          {props.children}
        </label>
        <Show when={props.trailing}>
          <div class='flex shrink-0 items-center'>{props.trailing}</div>
        </Show>
      </div>
      <Show when={props.description}>
        <p id={descriptionId} class='m-0 pl-7 text-xs text-text-tertiary'>
          {props.description}
        </p>
      </Show>
    </>
  );
}
