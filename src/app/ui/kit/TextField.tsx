import { type ComponentPropsWithRef, type ReactNode, useRef } from 'react';
import { Icon, Icons, Input } from 'folds';
import classNames from 'classnames';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import * as css from './Fields.css';

export type TextFieldProps = Omit<ComponentPropsWithRef<'input'>, 'size'> &
  FieldFeedback & {
    appearance?: 'inset' | 'quiet';
    before?: ReactNode;
    after?: ReactNode;
    clear?: { label: string; onClear: () => void };
  };

function renderSlot(slot: ReactNode) {
  if (slot == null || slot === '' || typeof slot === 'boolean') return undefined;
  // Fragments and components can render bare punctuation too. Isolate the whole slot, while
  // allowing explicit direction on any element it contains.
  return (
    <span dir="auto" className={css.Slot}>
      {slot}
    </span>
  );
}

export function TextField({
  label,
  ariaLabel,
  hint,
  error,
  appearance = 'inset',
  before,
  after,
  clear,
  className,
  id,
  ref,
  disabled,
  readOnly,
  'aria-describedby': describedBy,
  ...props
}: TextFieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const afterSlot = renderSlot(after);
  const clearAction = readOnly ? undefined : clear;
  return (
    <FieldChrome {...{ id, label, ariaLabel, describedBy, hint, error }}>
      {(a11y) => (
        <Input
          {...a11y}
          {...props}
          ref={
            clear
              ? (node: HTMLInputElement | null) => {
                  inputRef.current = node;
                  if (typeof ref === 'function') return ref(node);
                  if (ref) ref.current = node;
                  return undefined;
                }
              : ref
          }
          disabled={disabled}
          readOnly={readOnly}
          size="400"
          radii="300"
          className={classNames(
            appearance === 'quiet' ? css.Quiet : css.Inset,
            css.TextInput,
            className
          )}
          before={renderSlot(before)}
          after={
            // Keep the suffix mounted when the clear button appears or disappears.
            afterSlot != null || clearAction ? (
              <>
                {afterSlot}
                {clearAction && (
                  <button
                    type="button"
                    className={css.ClearButton}
                    aria-label={clearAction.label}
                    disabled={disabled}
                    onClick={() => {
                      clearAction.onClear();
                      inputRef.current?.focus();
                    }}
                  >
                    <Icon size="50" src={Icons.Cross} aria-hidden />
                  </button>
                )}
              </>
            ) : undefined
          }
        />
      )}
    </FieldChrome>
  );
}
