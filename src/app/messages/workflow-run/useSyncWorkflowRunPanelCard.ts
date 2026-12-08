import { useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { workflowRunPanelAtom } from '../../navigation/workflowPanel';
import { getWorkflowRunStore } from '../live/workflowRunStore';
import type { WorkflowRunShelfPlan } from './workflowRunShelves';

/** Keep the inspected workflow's durable record current even when its receipt isn't mounted. */
export const useSyncWorkflowRunPanelCard = (roomId: string, plan: WorkflowRunShelfPlan) => {
  const store = getWorkflowRunStore(useMatrixClient());
  // A durable edit can move a live card into a closed shelf before the card publishes it.
  // Only forward the record in use by the open Graph panel, not every shelved card.
  const panel = useAtomValue(workflowRunPanelAtom);
  const inspected = useMemo(() => {
    if (panel?.roomId !== roomId) return undefined;
    for (const { members } of plan.byAnchor.values()) {
      const member = members.find(({ record }) => record.card.run === panel.run);
      if (member) return member.record;
    }
    return undefined;
  }, [panel, plan, roomId]);
  const panelThreadId = panel?.threadId;
  useEffect(() => {
    if (!inspected) return;
    const { sender, card, receivedAt, threadId } = inspected;
    // The receipt supplies the active thread even when the root event itself has no thread ID.
    store.showCard(
      roomId,
      sender,
      card,
      receivedAt,
      panelThreadId === undefined ? threadId : panelThreadId
    );
  }, [inspected, panelThreadId, roomId, store]);
};
