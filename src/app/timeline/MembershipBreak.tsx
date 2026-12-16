import type { ReactNode } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import type { MembershipFoldSummary } from './membershipFolds';
import * as css from './TurnBreak.css';

type MembershipBreakProps = {
  summary: MembershipFoldSummary;
  open: boolean;
  onToggle: () => void;
};

const BUCKET_ENTRIES = [
  ['joined', 'mindroomUi.messages.membershipFold.joined'],
  ['left', 'mindroomUi.messages.membershipFold.left'],
  ['invited', 'mindroomUi.messages.membershipFold.invited'],
  ['requested', 'mindroomUi.messages.membershipFold.requested'],
  ['kicked', 'mindroomUi.messages.membershipFold.kicked'],
  ['banned', 'mindroomUi.messages.membershipFold.banned'],
  ['unbanned', 'mindroomUi.messages.membershipFold.unbanned'],
  ['profileChanges', 'mindroomUi.messages.membershipFold.profileChanges'],
] as const;

/**
 * Centered dashed divider pill for a folded run of consecutive room membership events.
 */
export function MembershipBreak({ summary, open, onToggle }: MembershipBreakProps) {
  const { t } = useTranslation();

  let label: string;
  if (open) {
    label = t('mindroomUi.messages.membershipFold.hide', { count: summary.total });
  } else {
    const nonZero: Array<{ count: number; text: string }> = [];
    for (const [field, key] of BUCKET_ENTRIES) {
      const count = summary[field];
      if (count > 0) {
        nonZero.push({ count, text: t(key, { count }) });
      }
    }
    const first = nonZero[0];
    if (nonZero.length === 1 && first && first.count === summary.total) {
      label = first.text;
    } else if (nonZero.length > 0) {
      const baseSummary = t('mindroomUi.messages.membershipFold.summary', {
        count: summary.total,
      });
      const details = nonZero
        .map((entry) => entry.text)
        .join(t('mindroomUi.messages.membershipFold.listSeparator'));
      label = t('mindroomUi.messages.membershipFold.summaryWithDetails', {
        summary: baseSummary,
        details,
      });
    } else {
      label = t('mindroomUi.messages.membershipFold.summary', { count: summary.total });
    }
  }

  return <DashedTimelineDisclosure label={label} open={open} onToggle={onToggle} />;
}

export function DashedTimelineDisclosure({
  label,
  suffix,
  action,
  open,
  onToggle,
  variant = 'membership',
}: {
  label: ReactNode;
  suffix?: ReactNode;
  action?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  variant?: 'membership' | 'silent' | 'silent-live' | 'pins';
}) {
  const live = variant === 'silent-live';
  const silent = live || variant === 'silent';
  const Control = onToggle ? 'button' : 'span';
  const pill = (
    <Control
      type={onToggle ? 'button' : undefined}
      className={
        silent
          ? live
            ? css.SilentLivePill
            : css.SilentPill
          : variant === 'pins'
            ? css.PinBatchPill
            : css.MembershipPill
      }
      data-message-disclosure-toggle={onToggle ? '' : undefined}
      aria-expanded={onToggle ? open : undefined}
      onClick={onToggle}
    >
      {silent ? (
        <span className={css.PillLabelText}>
          <span className={css.SilentLabel}>{label}</span>
          {suffix}
        </span>
      ) : (
        <span className={css.PillLabel}>{label}</span>
      )}
      {onToggle && (
        <Icon
          className={css.Chevron}
          size="50"
          src={open ? Icons.ChevronTop : Icons.ChevronBottom}
          aria-hidden
        />
      )}
    </Control>
  );
  return (
    <div
      className={variant === 'silent' ? css.SilentBreak : css.MembershipBreak}
      data-membership-break={variant === 'membership' ? true : undefined}
      data-silent-run-break={silent ? '' : undefined}
    >
      <span className={css.Line} />
      {action ? (
        <div className={css.SilentActions}>
          {pill}
          {action}
        </div>
      ) : (
        pill
      )}
      <span className={css.Line} />
    </div>
  );
}
