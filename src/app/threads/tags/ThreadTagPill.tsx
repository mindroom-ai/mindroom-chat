import React from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { tagHue } from './threadTagColor';
import { CardTag, PillTag, TAG_HUE } from './ThreadTagPill.css';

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
  color: 'inherit',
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
  const onCard = variant === 'card';
  const style = { ...tagStyle, [TAG_HUE]: tagHue(name) };
  return (
    <span style={style} title={name} className={`thread-tag-pill ${onCard ? CardTag : PillTag}`}>
      <span style={labelStyle} dir="auto">
        {label ?? name}
      </span>
      {onRemove && (
        // eslint-disable-next-line mindroom/no-raw-button -- Remove shares the touch gap with the picker and can retain focus while a save is pending.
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
