import type { ReactNode } from 'react';
import { Icon, Icons } from 'folds';
import * as css from './TimelineDisclosure.css';

/** A centered label on dashed rails, optionally disclosing more timeline rows. */
export function TimelineDisclosure({
  label,
  suffix,
  open,
  onToggle,
  kind,
}: {
  label: ReactNode;
  suffix?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  kind?: 'turn' | 'membership' | 'silent';
}) {
  const Control = onToggle ? 'button' : 'span';
  return (
    <div
      className={css.Divider}
      data-turn-break={kind === 'turn' || undefined}
      data-membership-break={kind === 'membership' || undefined}
      data-silent-run-break={kind === 'silent' ? '' : undefined}
    >
      <Control
        type={onToggle ? 'button' : undefined}
        className={css.Control}
        data-message-disclosure-toggle={onToggle ? '' : undefined}
        aria-expanded={onToggle ? open : undefined}
        onClick={onToggle}
      >
        <span className={css.LabelGroup}>
          <span className={kind === 'silent' ? css.TruncatedLabel : css.Label}>{label}</span>
          {suffix}
        </span>
        {onToggle && (
          <Icon
            className={css.Chevron}
            size="50"
            src={open ? Icons.ChevronTop : Icons.ChevronBottom}
            aria-hidden
          />
        )}
      </Control>
    </div>
  );
}
