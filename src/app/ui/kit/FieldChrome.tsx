import { type ReactNode, useId } from 'react';
import { Text } from 'folds';
import classNames from 'classnames';
import * as css from './Fields.css';

export type FieldFeedback = {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  ariaLabel?: string;
};

type FieldChromeProps = FieldFeedback & {
  id?: string;
  describedBy?: string;
  count?: { text: string; overLimit?: boolean };
  children: (props: {
    id: string;
    'aria-label'?: string;
    'aria-describedby'?: string;
    'aria-invalid'?: true;
    'data-invalid'?: '';
  }) => ReactNode;
};

export function FieldChrome({
  id,
  label,
  ariaLabel,
  describedBy,
  hint,
  count,
  error,
  children,
}: FieldChromeProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = hint ? `${controlId}-hint` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const countId = count ? `${controlId}-count` : undefined;
  return (
    <div className={css.Field}>
      {label && (
        <Text as="label" htmlFor={controlId} size="L400">
          {label}
        </Text>
      )}
      {children({
        id: controlId,
        'aria-label': ariaLabel,
        'aria-describedby':
          [describedBy, hintId, errorId, countId].filter(Boolean).join(' ') || undefined,
        'aria-invalid': error || count?.overLimit ? true : undefined,
        'data-invalid': error || count?.overLimit ? '' : undefined,
      })}
      {hint && (
        <Text as="div" id={hintId} size="T200" className={css.Description}>
          {hint}
        </Text>
      )}
      {error && (
        <Text as="div" role="alert" id={errorId} size="T200" className={css.ErrorText}>
          {error}
        </Text>
      )}
      {count && (
        <Text
          id={countId}
          size="T200"
          className={classNames(css.Count, count.overLimit ? css.ErrorText : css.Description)}
        >
          {count.text}
        </Text>
      )}
    </div>
  );
}
