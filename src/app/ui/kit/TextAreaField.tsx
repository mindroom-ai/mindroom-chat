import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import { FieldChrome, type FieldCount, type FieldFeedback } from './FieldChrome';
import * as css from './Fields.css';

export type TextAreaFieldProps = ComponentPropsWithRef<'textarea'> &
  FieldFeedback & { count?: FieldCount };

export function TextAreaField({
  label,
  ariaLabel,
  hint,
  error,
  count,
  className,
  id,
  'aria-describedby': describedBy,
  ...props
}: TextAreaFieldProps) {
  return (
    <FieldChrome {...{ id, label, ariaLabel, describedBy, hint, error, count }}>
      {(a11y) => (
        // eslint-disable-next-line no-restricted-syntax -- Native textarea implements the shared labelled multiline field.
        <textarea {...a11y} {...props} className={classNames(css.Inset, css.Area, className)} />
      )}
    </FieldChrome>
  );
}
