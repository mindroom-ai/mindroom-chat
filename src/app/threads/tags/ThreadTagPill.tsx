import React from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { tagColor, TAG_TEXT_COLOR } from './threadTagColor';
import { CardTag, TAG_DOT_COLOR } from './ThreadTagPill.css';

export interface ThreadTagPillProps {
  name: string;
  label?: React.ReactNode;
  variant?: 'pill' | 'card';
  onRemove?: () => void; // undefined = read-only (no x button)
  /** The ✕ waits for another tag save: it stays, keeps a focus it has, and does nothing. */
  removeBusy?: boolean;
}

const tagStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  fontWeight: 500,
  maxWidth: '8rem',
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  verticalAlign: 'middle',
};

const pillStyle: React.CSSProperties = {
  ...tagStyle,
  gap: '0.2rem',
  fontSize: '0.65rem',
  padding: '0.1rem 0.4rem',
  borderRadius: '0.5rem',
  color: TAG_TEXT_COLOR,
};

const labelStyle: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

const removeButtonStyle: React.CSSProperties = {
  background: 'none',
  border: 'none',
  cursor: 'pointer',
  padding: 0,
  fontSize: '0.6rem',
  lineHeight: 1,
  color: TAG_TEXT_COLOR,
  transition: transition(['opacity'], motion.duration.Normal),
  display: 'inline-flex',
  alignItems: 'center',
};

export function ThreadTagPill({
  name,
  label,
  variant = 'pill',
  onRemove,
  removeBusy = false,
}: ThreadTagPillProps) {
  const { t } = useTranslation();
  const swatch = tagColor(name);
  const onCard = variant === 'card';
  const style = onCard
    ? ({ ...tagStyle, [TAG_DOT_COLOR]: swatch } as React.CSSProperties)
    : { ...pillStyle, backgroundColor: swatch };
  return (
    <span
      style={style}
      title={name}
      className={onCard ? `thread-tag-pill ${CardTag}` : 'thread-tag-pill'}
    >
      <span style={labelStyle} dir="auto">
        {label ?? name}
      </span>
      {onRemove && (
        <button
          type="button"
          style={removeButtonStyle}
          className="thread-tag-pill-remove"
          aria-disabled={removeBusy || undefined}
          onClick={(e) => {
            e.stopPropagation();
            if (!removeBusy) onRemove();
          }}
          aria-label={t('mindroomUi.threads.threadTagPill.removeTag', { tag: name })}
        >
          ×
        </button>
      )}
    </span>
  );
}
