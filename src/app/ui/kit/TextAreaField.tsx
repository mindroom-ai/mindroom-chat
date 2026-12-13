import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import * as css from './Fields.css';

export type TextAreaFieldProps = ComponentPropsWithRef<'textarea'> &
  FieldFeedback & {
    count?: { text: string; overLimit?: boolean };
  };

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
        <textarea {...a11y} {...props} className={classNames(css.Inset, css.Area, className)} />
      )}
    </FieldChrome>
  );
}
