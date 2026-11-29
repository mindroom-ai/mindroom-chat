import { Button, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import * as css from './CompactRoomView.css';
import type { CompactThreadSectionId } from './compactThreadSections';

import { WorkflowBucketCount, WorkflowBucketIcon, type WorkflowBucketMotion } from './WorkflowBucketChrome';

export type CompactSectionHeaderProps = {
  id: CompactThreadSectionId;
  count: number;
  closed: boolean;
  fixedOpen?: boolean;
  onToggle: (id: CompactThreadSectionId) => void;
  motionRow?: string;
  motion?: WorkflowBucketMotion;
};

/** Collapsible workflow section header shared by Compact room views and Space Threads. */
export function CompactSectionHeader({
  id,
  count,
  closed,
  fixedOpen = false,
  onToggle,
  motionRow,
  motion,
}: CompactSectionHeaderProps) {
  const { t } = useTranslation();
  const label = (
    <>
      <WorkflowBucketIcon id={id} motion={motion} />
      <Text size="B300">
        {`${t(`thread.workflow.${id}`)} · `}
        <WorkflowBucketCount id={id} value={count} motion={motion} />
      </Text>
    </>
  );
  return (
    <div className={css.SectionHeader} data-motion-row={motionRow} data-compact-section={id}>
      {fixedOpen ? (
        <Button as="div" size="300" variant="Secondary" fill="None" radii="300">
          {label}
        </Button>
      ) : (
        <Button
          size="300"
          variant="Secondary"
          fill="None"
          radii="300"
          aria-expanded={!closed}
          onClick={() => onToggle(id)}
          before={
            <Icon
              size="100"
              src={closed ? Icons.ChevronRight : Icons.ChevronBottom}
              data-directional={closed || undefined}
            />
          }
        >
          {label}
        </Button>
      )}
    </div>
  );
}
