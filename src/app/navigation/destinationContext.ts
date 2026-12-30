import { atom, type createStore, useStore } from 'jotai';
import { createContext, useContext } from 'react';
import type { PanelMode } from '../ui/panels/roomPanels';
import { destinationNoticeAtom } from './destinationNotice';
import { openRoomDestinationDialog } from './roomDestinationDialogs';
import { hasTransientWork, useUnsavedAnswers } from './unsavedMessageAnswers';
import { randomUuid } from '../lib/randomUuid';
import type { useRoomNavigate } from './useRoomNavigate';
import { destinationVisitState, readDestinationVisit } from '../routes/historyStack';
import type { DestinationRequest, ResolvedDestination } from '../destinations/destinationRegistry';

export { destinationNoticeAtom } from './destinationNotice';

/** There is only one pending room handoff, including existing SDK panel payloads. */
export type PendingRoomDestination = { roomId: string; visitId?: string } & (
  | {
      threadId?: string;
      visitId: string;
      destination: ResolvedDestination;
      request: DestinationRequest;
    }
  | { threadId?: string | null; id: string; request?: unknown; mode?: PanelMode }
);
export const pendingRoomDestinationAtom = atom<PendingRoomDestination | undefined>(undefined);

export function blockTransientDeparture(
  store: ReturnType<typeof createStore>,
  unsaved: ReturnType<typeof useUnsavedAnswers>,
  { clearStaleNotice = false } = {}
) {
  if (hasTransientWork(store.get(unsaved))) {
    store.set(destinationNoticeAtom, 'unfinishedWork');
    return true;
  }
  if (clearStaleNotice && store.get(destinationNoticeAtom) === 'unfinishedWork')
    store.set(destinationNoticeAtom, undefined);
  return false;
}

type JobPanelId = 'subagents' | 'workflow';

export const openJobPanel = (
  store: ReturnType<typeof createStore>,
  id: JobPanelId,
  roomId: string,
  threadId?: string | null,
  request?: string,
  mode?: PanelMode
) => store.set(pendingRoomDestinationAtom, { roomId, id, threadId, request, mode });

export type LocalRoomAction = {
  roomId: string;
  id: JobPanelId | 'triggers' | 'schedules';
  threadId?: string | null;
  request?: string;
  opener?: HTMLButtonElement;
};

export const LocalRoomActionContext = createContext<
  ((action: LocalRoomAction) => void) | undefined
>(undefined);

export function openLocalRoomAction(
  store: ReturnType<typeof createStore>,
  { id, roomId, threadId, request, opener }: LocalRoomAction,
  hostThreadId = threadId
) {
  if (id === 'schedules' || id === 'triggers')
    openRoomDestinationDialog(
      store,
      roomId,
      { id: `room/dialog/${id}`, params: request === undefined ? {} : { triggerId: request } },
      opener,
      hostThreadId ?? undefined,
      threadId ?? undefined
    );
  else openJobPanel(store, id, roomId, threadId, request);
}

export function useLocalRoomAction() {
  const store = useStore();
  return (
    useContext(LocalRoomActionContext) ??
    ((action: LocalRoomAction) => openLocalRoomAction(store, action))
  );
}

export function useOpenJobPanel() {
  const open = useLocalRoomAction();
  return (id: JobPanelId, roomId: string, threadId: string | null, request?: string) =>
    open({ id, roomId, threadId, request });
}

/** Only an explicit local action can leave its current surface and take its exact target along. */
export function useLocalRoomActionHandoff({
  navigateRoom,
  navigateRoomThread,
}: ReturnType<typeof useRoomNavigate>) {
  const store = useStore();
  const unsaved = useUnsavedAnswers();
  return (action: LocalRoomAction, entry: 'return' | 'in-place') => {
    if (hasTransientWork(store.get(unsaved))) {
      store.set(destinationNoticeAtom, 'unfinishedWork');
      return;
    }
    store.set(destinationNoticeAtom, undefined);
    const { roomId, threadId, id, request } = action;
    const visitId = randomUuid();
    store.set(pendingRoomDestinationAtom, { roomId, threadId, id, request, visitId });
    const options = { state: destinationVisitState('room', entry, visitId) };
    if (threadId == null) navigateRoom(roomId, undefined, options);
    else navigateRoomThread(roomId, threadId, undefined, options);
  };
}

export function bindRoomDestinationAlias(
  store: ReturnType<typeof createStore>,
  state: unknown,
  alias: string | undefined,
  roomId: string | undefined
) {
  const pending = store.get(pendingRoomDestinationAtom);
  if (!alias?.startsWith('#') || !roomId?.startsWith('!')) return;
  if (pending?.roomId !== alias || !('destination' in pending)) return;
  if (pending.visitId !== readDestinationVisit(state)?.visitId) return;
  // Agent authority names the room it was authenticated in, never an alias.
  if (pending.request.initiator === 'agent') return;
  store.set(pendingRoomDestinationAtom, {
    ...pending,
    roomId,
    destination: {
      ...pending.destination,
      params: { ...pending.destination.params, room: roomId },
    },
    request: { ...pending.request, params: { ...pending.request.params, room: roomId } },
  });
}

export {
  DestinationNavigatorContext,
  useDestinationNavigator,
  useOpenDestination,
  type DestinationNavigator,
  type RoomDestinationHost,
  type RoomDestinationSnapshot,
} from '../destinations/destinationNavigator';
