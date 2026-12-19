import { useRef, useState } from 'react';
import classNames from 'classnames';
import { isComposingKey } from '../../lib/keyboard';
import * as css from './InlineEditableText.css';

export type InlineEditableTextProps = {
  value: string;
  onCommit: (nextValue: string) => void;
  label: string;
  size?: 'title' | 'subtitle' | 'body';
  placeholder?: string;
  readOnly?: boolean;
  disabled?: boolean;
  maxLength?: number;
  allowEmpty?: boolean;
};

export function InlineEditableText({
  value,
  onCommit,
  label,
  size = 'body',
  placeholder,
  readOnly,
  disabled,
  maxLength,
  allowEmpty = false,
}: InlineEditableTextProps) {
  const [draft, setDraft] = useState<string>();
  const canceled = useRef(false);
  return (
    <span tabIndex={-1} className={css.FocusReturn}>
      {/* eslint-disable-next-line no-restricted-syntax -- The inline draft owns focus, commit and cancel within the text surface. */}
      <input
        type="text"
        aria-label={label}
        className={classNames(css.Text, css.Size[size])}
        readOnly={readOnly}
        disabled={disabled}
        maxLength={maxLength}
        placeholder={placeholder}
        value={readOnly || disabled ? value : (draft ?? value)}
        onFocus={() => {
          canceled.current = false;
        }}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => {
          setDraft(undefined);
          const next = draft?.trim();
          if (
            !readOnly &&
            !disabled &&
            !canceled.current &&
            next !== undefined &&
            next !== value &&
            (allowEmpty || next)
          )
            onCommit(next);
        }}
        onKeyDown={(event) => {
          if (readOnly || isComposingKey(event) || event.defaultPrevented) return;
          if (event.key !== 'Escape' && event.key !== 'Enter') return;
          event.preventDefault();
          event.stopPropagation();
          canceled.current = event.key === 'Escape';
          // Focus stays in the sheet, so its FocusScope does not put focus back in the input.
          event.currentTarget.parentElement?.focus({ preventScroll: true });
        }}
      />
    </span>
  );
}
