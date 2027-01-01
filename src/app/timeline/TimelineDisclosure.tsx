import type { ReactNode, Ref } from 'react';
import { Icon, Icons } from 'folds';
import { IconActivity } from '@tabler/icons-react';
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
  toggleRef,
  kind,
}: {
  label: ReactNode;
  suffix?: ReactNode;
  accessibleLabel?: string;
  descriptionId?: string;
  controlsId?: string;
  open?: boolean;
  onToggle?: () => void;
  toggleRef?: Ref<HTMLButtonElement>;
  kind?: 'turn' | 'membership' | 'silent' | 'live' | 'scheduled' | 'activity';
}) {
  const activity = kind === 'activity';
  const capsule = (
    <span className={activity ? css.ActivityCaption : css.Capsule}>
      {activity && <IconActivity size={16} aria-hidden />}
      <span className={css.LabelGroup}>
        <span className={kind === 'silent' || kind === 'live' ? css.TruncatedLabel : css.Label}>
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
      className={activity ? css.Activity : onToggle ? css.Divider : css.Separator}
      data-thread-activity-break={activity ? '' : undefined}
      data-turn-break={kind === 'turn' || undefined}
      data-membership-break={kind === 'membership' || undefined}
      data-silent-run-break={kind === 'silent' ? '' : undefined}
      data-scheduled-run-break={kind === 'scheduled' ? '' : undefined}
    >
      {onToggle ? (
        // eslint-disable-next-line mindroom/no-raw-button -- The timeline seam fits the label, count and chevron between separator lines.
        <button
          ref={toggleRef}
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
