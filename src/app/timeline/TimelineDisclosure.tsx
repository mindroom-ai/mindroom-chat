import type { ReactNode } from 'react';
import { Icon, Icons } from 'folds';
import * as css from './TimelineDisclosure.css';

/** A centered timeline pill, optionally disclosing more rows. */
export function TimelineDisclosure({
  label,
  suffix,
  accessibleLabel,
  descriptionId,
  controlsId,
  open,
  onToggle,
  kind,
}: {
  label: ReactNode;
  suffix?: ReactNode;
  accessibleLabel?: string;
  descriptionId?: string;
  controlsId?: string;
  open?: boolean;
  onToggle?: () => void;
  kind?: 'turn' | 'membership' | 'silent' | 'live' | 'scheduled';
}) {
  const capsule = (
    <span className={css.Capsule}>
      <span className={css.LabelGroup}>
        <span
          className={
            kind === 'silent' || kind === 'live' || kind === 'scheduled'
              ? css.TruncatedLabel
              : css.Label
          }
        >
          {label}
        </span>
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
    </span>
  );
  return (
    <div
      className={onToggle ? css.Divider : css.Separator}
      data-turn-break={kind === 'turn' || undefined}
      data-membership-break={kind === 'membership' || undefined}
      data-silent-run-break={kind === 'silent' ? '' : undefined}
    >
      {onToggle ? (
        // eslint-disable-next-line mindroom/no-raw-button -- The timeline seam fits the label, count and chevron between separator lines.
        <button
          type="button"
          className={css.Control}
          data-message-disclosure-toggle=""
          aria-expanded={open}
          aria-controls={controlsId}
          aria-label={accessibleLabel}
          aria-describedby={descriptionId}
          onClick={onToggle}
        >
          {capsule}
        </button>
      ) : (
        capsule
      )}
    </div>
  );
}
