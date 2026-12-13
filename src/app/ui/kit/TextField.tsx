import { type ComponentPropsWithRef, type ReactNode, useRef } from 'react';
import { Icon, Icons, Input } from 'folds';
import classNames from 'classnames';
import { IconButton } from '../glass/GlassPrimitives';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import * as css from './Fields.css';

export type TextFieldProps = Omit<ComponentPropsWithRef<'input'>, 'size'> &
  FieldFeedback & {
    before?: ReactNode;
    after?: ReactNode;
    clear?: { label: string; onClear: () => void };
  };

export function TextField({
  label,
  ariaLabel,
  hint,
  error,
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
          className={classNames(css.Inset, css.TextInput, className)}
          before={before}
          after={
            after || (clear && !readOnly) ? (
              <>
                {after}
                {clear && !readOnly && (
                  <IconButton
                    type="button"
                    size="300"
                    aria-label={clear.label}
                    disabled={disabled}
                    onClick={() => {
                      clear.onClear();
                      inputRef.current?.focus();
                    }}
                  >
                    <Icon size="50" src={Icons.Cross} />
                  </IconButton>
                )}
              </>
            ) : undefined
          }
        />
      )}
    </FieldChrome>
  );
}
