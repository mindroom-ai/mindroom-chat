import { useEffect, useLayoutEffect } from 'react';
import { useStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { parseWorkflowFrame, WORKFLOW_FRAME_EVENT_TYPE } from '../../matrix/protocol/workflowFrame';
import { conversationPanelsAtom, conversationRoomId } from '../../navigation/conversationPanels';
import {
  bindLiveFrames,
  subscribeLiveFrameTrust,
  SYNTHETIC_EVENT_ID_PREFIX,
} from './bindLiveReplyFrames';
import { getWorkflowRunStore, type WorkflowRunStore } from './workflowRunStore';

// Under the prefix the patched SDK keeps out of its key retries, apart from reply and sub-agent ids.
const WORKFLOW_EVENT_ID_PREFIX = `${SYNTHETIC_EVENT_ID_PREFIX}workflow.`;

/**
 * Feeds the client's `io.mindroom.workflow` frames into its workflow run store until the returned
 * function runs, which also clears the store.
 */
export const bindWorkflowFrames = (
  mx: MatrixClient,
  store: WorkflowRunStore = getWorkflowRunStore(mx)
): (() => void) => {
  const unbind = bindLiveFrames(
    mx,
    WORKFLOW_FRAME_EVENT_TYPE,
    WORKFLOW_EVENT_ID_PREFIX,
    (roomId, sender, content) => {
      const frame = parseWorkflowFrame(content);
      if (frame) store.ingest(roomId, sender, frame, Date.now());
    }
  );
  const stopTrust = subscribeLiveFrameTrust(mx, (roomId, trusts) =>
    store.pruneUntrustedLive(roomId, (entry) => trusts(entry.sender, entry.roomId))
  );
  return () => {
    stopTrust();
    unbind();
    store.clear();
  };
};

/** Retains published graphs while their panels are open, even in hidden conversations. */
export const useBindWorkflowPanelPins = (mx: MatrixClient) => {
  const store = useStore();
  useLayoutEffect(() => {
    const runs = getWorkflowRunStore(mx);
    const pinned = new Map<string, () => void>();
    const sync = () => {
      const open = new Set<string>();
      for (const [conversation, panel] of Object.entries(store.get(conversationPanelsAtom))) {
        if (panel?.kind !== 'workflow') continue;
        const roomId = conversationRoomId(conversation);
        const key = `${roomId}\0${panel.run}`;
        open.add(key);
        if (!pinned.has(key)) pinned.set(key, runs.pin(roomId, panel.run));
      }
      for (const [key, unpin] of pinned) {
        if (open.has(key)) continue;
        unpin();
        pinned.delete(key);
      }
    };
    const unsubscribe = store.sub(conversationPanelsAtom, sync);
    sync();
    return () => {
      unsubscribe();
      pinned.forEach((unpin) => unpin());
    };
  }, [mx, store]);
};

/** Keeps the client's workflow run store fed while the client is active. */
export const useBindWorkflowFrames = (mx: MatrixClient) => {
  useBindWorkflowPanelPins(mx);
  useEffect(() => bindWorkflowFrames(mx), [mx]);
};
