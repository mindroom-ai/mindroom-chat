import type { ComponentPropsWithRef } from 'react';
import { Icon, Icons } from 'folds';
import classNames from 'classnames';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import * as css from './Fields.css';

export type NativeSelectProps = Omit<ComponentPropsWithRef<'select'>, 'multiple' | 'size'> &
  FieldFeedback;

/** A native single select for controls that should use the operating system's picker. */
export function NativeSelect({
  label,
  ariaLabel,
  hint,
  error,
  className,
  id,
  'aria-describedby': describedBy,
  ...props
}: NativeSelectProps) {
  return (
    <FieldChrome {...{ id, label, ariaLabel, describedBy, hint, error }}>
      {(a11y) => (
        <div className={css.SelectFrame}>
          {/* eslint-disable-next-line no-restricted-syntax -- Native select is the implementation of the OS picker. */}
          <select
            {...a11y}
            {...props}
            className={classNames(css.Inset, css.Native, css.NativeScheme, className)}
          />
          <span aria-hidden="true" className={css.Chevron}>
            <Icon size="50" src={Icons.ChevronBottom} />
          </span>
        </div>
      )}
    </FieldChrome>
  );
}
