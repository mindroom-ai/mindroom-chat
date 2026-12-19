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
  const control = children({
    id: controlId,
    'aria-label': ariaLabel,
    'aria-describedby':
      [describedBy, hintId, errorId, countId].filter(Boolean).join(' ') || undefined,
    'aria-invalid': invalid ? true : undefined,
    'data-invalid': invalid ? '' : undefined,
  });
  const hasLabel = label != null && label !== false;
  const hasFeedback = Boolean(hint || error || count);
  // A status message must not remount the control and discard its value or focus.
  return (
    <div className={compact || (!hasLabel && !hasFeedback) ? css.CompactField : css.Field}>
      {hasLabel && (
        <label htmlFor={controlId} className={css.Label}>
          {label}
        </label>
      )}
      {control}
      {hasFeedback && (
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
            <span className={classNames(css.Count, count.overLimit && css.ErrorText)}>
              <Text as="bdi" id={countId} size="T200">
                {count.text}
              </Text>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
