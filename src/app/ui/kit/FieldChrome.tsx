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

export type FieldCount = { text: string; overLimit?: boolean };

type FieldChromeProps = FieldFeedback & {
  id?: string;
  describedBy?: string;
  count?: FieldCount;
  compact?: boolean;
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
  compact,
  children,
}: FieldChromeProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = hint ? `${controlId}-hint` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const countId = count ? `${controlId}-count` : undefined;
  const invalid = !!error || count?.overLimit;
  return (
    <div className={compact ? css.CompactField : css.Field}>
      {label != null && label !== false && (
        <label htmlFor={controlId} className={css.Label}>
          {label}
        </label>
      )}
      {children({
        id: controlId,
        'aria-label': ariaLabel,
        'aria-describedby':
          [describedBy, hintId, errorId, countId].filter(Boolean).join(' ') || undefined,
        'aria-invalid': invalid ? true : undefined,
        'data-invalid': invalid ? '' : undefined,
      })}
      {(hint || error || count) && (
        <div className={css.FooterRow}>
          {(hint || error) && (
            <div className={css.Feedback}>
              {hint && (
                <Text as="div" id={hintId} size="T200" className={css.Description}>
                  <bdi>{hint}</bdi>
                </Text>
              )}
              {error && (
                <Text as="div" role="alert" id={errorId} size="T200" className={css.ErrorText}>
                  <bdi>{error}</bdi>
                </Text>
              )}
            </div>
          )}
          {count && (
            <Text
              as="bdi"
              dir="ltr"
              id={countId}
              size="T200"
              className={classNames(css.Count, count.overLimit && css.ErrorText)}
            >
              {count.text}
            </Text>
          )}
        </div>
      )}
    </div>
  );
}
