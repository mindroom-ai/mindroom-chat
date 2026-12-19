import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { KitButton } from '../../ui/kit/Button';
import { CompactStaleCleanupButton, type StaleCleanupAction } from './CompactStaleThreadsDivider';
import * as css from './CompactRoomView.css';
import type { CompactThreadSectionId } from './compactThreadSections';

import {
  WorkflowBucketCount,
  WorkflowBucketIcon,
  type WorkflowBucketMotion,
} from './WorkflowBucketChrome';

export type CompactSectionHeaderProps = {
  id: CompactThreadSectionId;
  count: number;
  countPending?: boolean | undefined;
  closed: boolean;
  emptyLabel?: string;
  onToggle?: () => void;
  motionRow?: string;
  motion?: WorkflowBucketMotion;
  staleAction?: StaleCleanupAction;
};

/** Collapsible workflow section header shared by Compact room views and Space Threads. */
export function CompactSectionHeader({
  id,
  count,
  countPending,
  closed,
  emptyLabel,
  onToggle,
  motionRow,
  motion,
  staleAction,
}: CompactSectionHeaderProps) {
  const { t } = useTranslation();
  const label = (
    <>
      <WorkflowBucketIcon id={id} motion={motion} />
      <Text as="span" size="B300">
        {`${t(`thread.workflow.${id}`)} · `}
        <WorkflowBucketCount id={id} value={count} pending={countPending} motion={motion} />
      </Text>
    </>
  );
  return (
    <div className={css.SectionHeader} data-motion-row={motionRow} data-compact-section={id}>
      {onToggle ? (
        <KitButton
          size="sm"
          tone="neutral"
          fill="None"
          className={css.SectionToggle}
          aria-expanded={!closed}
          onClick={onToggle}
          before={
            <Icon
              size="100"
              src={closed ? Icons.ChevronRight : Icons.ChevronBottom}
              data-directional={closed || undefined}
              aria-hidden
            />
          }
        >
          {label}
        </KitButton>
      ) : (
        <div className={css.PassiveSectionLabel}>{label}</div>
      )}
      {emptyLabel && (
        <Text
          as="span"
          size="T200"
          priority="300"
          className={css.SectionEmptyHint}
          data-compact-section-empty={id}
        >
          {emptyLabel}
        </Text>
      )}
      {id === 'quiet' && staleAction && staleAction.count > 0 && (
        <CompactStaleCleanupButton action={staleAction} trigger="quiet-header" />
      )}
    </div>
  );
}
