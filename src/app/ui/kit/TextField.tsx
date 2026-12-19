import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  type ComponentPropsWithRef,
  type ReactNode,
  useRef,
} from 'react';
// eslint-disable-next-line no-restricted-imports -- TextField owns the Folds input and its adornment slots.
import { Icon, Icons, Input } from 'folds';
import classNames from 'classnames';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import * as css from './Fields.css';

export type TextFieldProps = Omit<ComponentPropsWithRef<'input'>, 'size'> &
  FieldFeedback & {
    appearance?: 'inset' | 'quiet';
    size?: 'sm' | 'md' | 'lg';
    before?: ReactNode;
    after?: ReactNode;
    clear?: { label: string; onClear: () => void };
  };

function renderSlot(slot: ReactNode): ReactNode {
  if (slot == null || slot === '' || typeof slot === 'boolean') return undefined;
  // Isolate bare text without changing the input's flex layout for element slots.
  if (typeof slot === 'string' || typeof slot === 'number') return <span dir="auto">{slot}</span>;
  if (Array.isArray(slot)) {
    const children = Children.map(slot, renderSlot);
    // Folds uses truthiness for its slot flags, so do not pass it an empty array.
    return children?.length ? children : undefined;
  }
  if (isValidElement<{ children?: ReactNode }>(slot) && slot.type === Fragment) {
    const children = renderSlot(slot.props.children);
    return children === undefined ? undefined : cloneElement(slot, { children });
  }
  return slot;
}

export function TextField({
  label,
  ariaLabel,
  hint,
  error,
  appearance = 'inset',
  size = 'md',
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
          size={size === 'lg' ? '500' : size === 'sm' ? '300' : '400'}
          radii="300"
          className={classNames(
            appearance === 'quiet' ? css.Quiet : css.Inset,
            css.TextInput,
            size === 'lg' && css.LargeInput,
            size === 'sm' && css.SmallInput,
            className
          )}
          before={renderSlot(before)}
          after={
            // Keep the suffix mounted when the clear button appears or disappears.
            afterSlot != null || clearAction ? (
              <>
                {afterSlot}
                {clearAction && (
                  // eslint-disable-next-line mindroom/no-raw-button -- The clear slot restores input focus and stays inside the field chrome.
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
