import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import { MatrixEventEvent, type Room, type MatrixEvent } from 'matrix-js-sdk';
import {
  activate,
  displayOrder,
  removeTabs,
  type AttachmentDescriptor,
  type AttachmentMode,
  type AttachmentTabsState,
} from '../navigation/attachmentTabs';
import {
  evictAttachments,
  type ConversationPanel,
  type UpdateConversationPanel,
} from '../navigation/conversationPanels';

export const MAX_DOCKED_TABS = 12;
const empty: AttachmentTabsState = { tabs: [], poppedOut: undefined };
let nextId = 0;

export function useAttachmentTabs(
  room: Room,
  panel: ConversationPanel | null | undefined,
  updatePanel: UpdateConversationPanel,
  enabled = true
) {
  const store = useStore();
  const state = enabled && panel?.kind === 'attachments' ? panel : empty;
  const clearAll = useCallback(
    () => updatePanel((current) => (current?.kind === 'attachments' ? null : current)),
    [updatePanel]
  );
  const update = useCallback(
    (change: (current: AttachmentTabsState) => AttachmentTabsState, opening = false) => {
      updatePanel((current) => {
        if (!opening && current?.kind !== 'attachments') return current;
        const next = change(current?.kind === 'attachments' ? current : empty);
        if (next === current) return current;
        return next.tabs.length || next.poppedOut ? { ...next, kind: 'attachments' } : null;
      });
    },
    [updatePanel]
  );

  useLayoutEffect(() => {
    const onBeforeRedaction = (event: MatrixEvent) => {
      const id = event.getId();
      if (id) evictAttachments(store, room.roomId, id);
    };
    room.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    return () => {
      room.removeListener(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    };
  }, [room, store]);

  const lastPopout = useRef(state.poppedOut);
  useLayoutEffect(
    () => () => {
      const poppedOut = lastPopout.current;
      if (poppedOut)
        update((now) => (now.poppedOut === poppedOut ? { ...now, poppedOut: undefined } : now));
    },
    [update]
  );
  useLayoutEffect(() => {
    lastPopout.current = state.poppedOut;
  });
  useLayoutEffect(() => {
    if (!enabled) clearAll();
  }, [clearAll, enabled]);

  const dock = useCallback(
    (descriptor: AttachmentDescriptor, mode?: AttachmentMode) => {
      if (!enabled) return;
      const id = ++nextId;
      update((current) => {
        const { key } = descriptor;
        const popped = current.poppedOut?.descriptor.key === key ? current.poppedOut : undefined;
        const existing = current.tabs.find((tab) => tab.descriptor.key === key) ?? popped;
        const tab = existing
          ? { ...existing, mode: mode ?? existing.mode }
          : { id, descriptor, mode };
        return {
          tabs: activate(current.tabs, tab).slice(-MAX_DOCKED_TABS),
          poppedOut: popped ? undefined : current.poppedOut,
        };
      }, true);
    },
    [enabled, update]
  );

  const tabs = useMemo(() => displayOrder(state.tabs), [state.tabs]);
  return {
    tabs,
    activeTab: state.tabs.at(-1),
    poppedOut: state.poppedOut,
    dock,
    clearAll,
    select: (key: string) =>
      update((current) => {
        const tab = current.tabs.find((candidate) => candidate.descriptor.key === key);
        return tab ? { ...current, tabs: activate(current.tabs, tab) } : current;
      }),
    closeTab: (key: string) =>
      update((current) => removeTabs(current, (tab) => tab.descriptor.key === key)),
    setMode: (key: string, mode: AttachmentMode) =>
      update((current) => ({
        ...current,
        tabs: current.tabs.map((tab) => (tab.descriptor.key === key ? { ...tab, mode } : tab)),
        poppedOut:
          current.poppedOut &&
          (current.poppedOut.descriptor.key === key
            ? { ...current.poppedOut, mode }
            : current.poppedOut),
      })),
    popOutActive: () =>
      update((current) => {
        const tab = current.tabs.at(-1);
        return tab
          ? { ...removeTabs(current, (candidate) => candidate === tab), poppedOut: tab }
          : current;
      }),
    closePoppedOut: () =>
      update((current) => (current.poppedOut ? { ...current, poppedOut: undefined } : current)),
  };
}
