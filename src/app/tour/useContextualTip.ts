import { useOpenDestination } from '../navigation/destinationContext';
import { useCallback, useMemo, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { MatrixEvent } from 'matrix-js-sdk';
import { isThreadPinned } from '../event-store/threads/threadPinning';
import { isThreadResolved, MINDROOM_THREAD_TAGS_EVENT } from '../event-store/threads/threadTags';
import { matchesEnum } from '../lib/matchesEnum';
import { useAccountData } from '../matrix/hooks/useAccountData';
import { useSetAccountSettings } from '../matrix/hooks/useAccountSettings';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getPowersLevelFromMatrixEvent } from '../matrix/hooks/usePowerLevels';
import { getRoomCreators } from '../matrix/hooks/useRoomCreators';
import { getRoomPermissionsAPI } from '../matrix/hooks/useRoomPermissions';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import { useStateEventCallback } from '../matrix/hooks/useStateEventCallback';
import { getStateEvent } from '../matrix/room';
import { createSessionId } from '../matrix/session/sessions';
import { archivedRoomsAtom, isRoomVisible } from '../matrix/state/archivedRooms';
import { allRoomsAtom } from '../matrix/state/roomList';
import { StateEvent } from '../matrix/types/room';
import { dismissedTipsSessionAtom } from '../navigation/tourState';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import {
  MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE,
  sanitizeAccountSettings,
} from '../preferences/accountSettings';
import { crossRoomThreadIndexAtom } from '../threads/cross-room/crossRoomThreadIndex';
import { getRoomThreadTagSnapshotMap } from '../threads/tags/threadTagSnapshots';
import {
  evaluateContextualTip,
  RESOLVE_TIP_ID,
  type ContextualTip,
  type ContextualTipId,
} from './contextualTips';

export type ContextualTipState = {
  tip: ContextualTip | undefined;
  dismissTip: (tipId: ContextualTipId) => void;
  openTipTour: (tip: ContextualTip) => void;
};

/**
 * Evaluates the active contextual UI tip for the signed-in account and provides handlers to
 * dismiss it or jump straight into the corresponding interface tour step.
 */
export function useContextualTip(): ContextualTipState {
  const mx = useMatrixClient();
  const store = useStore();
  const myUserId = mx.getSafeUserId();
  const sessionId = createSessionId(mx.getHomeserverUrl(), myUserId);
  const synced = useServerSyncApplied(mx);
  const index = useAtomValue(crossRoomThreadIndexAtom);
  const allRooms = useAtomValue(allRoomsAtom);
  const selectedRoomId = useSelectedRoom();
  const archivedRooms = useAtomValue(archivedRoomsAtom);
  const accountSettingsEvent = useAccountData(MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE);
  const setAccountSettings = useSetAccountSettings();
  const openDestination = useOpenDestination();
  const sessionDismissed = useAtomValue(dismissedTipsSessionAtom).get(sessionId);
  const [roomStateVersion, setRoomStateVersion] = useState(0);

  const onRoomStateEvent = useCallback((event: MatrixEvent) => {
    const type = event.getType();
    if (
      matchesEnum(type, StateEvent.RoomPowerLevels) ||
      matchesEnum(type, StateEvent.RoomCreate) ||
      matchesEnum(type, StateEvent.RoomPinnedEvents) ||
      type === MINDROOM_THREAD_TAGS_EVENT
    ) {
      setRoomStateVersion((version) => version + 1);
    }
  }, []);
  useStateEventCallback(mx, onRoomStateEvent);

  const storedDismissed = useMemo(
    () => sanitizeAccountSettings(accountSettingsEvent?.getContent()).dismissedTips,
    [accountSettingsEvent]
  );

  const dismissedTips = useMemo(() => {
    if (!sessionDismissed || sessionDismissed.size === 0) return new Set(storedDismissed);
    return new Set([...storedDismissed, ...sessionDismissed]);
  }, [storedDismissed, sessionDismissed]);

  const canResolveRoom = useCallback(
    (roomId: string): boolean => {
      const room = mx.getRoom(roomId);
      if (!room) return false;
      const createEvent = getStateEvent(room, StateEvent.RoomCreate);
      const creators = createEvent ? getRoomCreators(createEvent) : new Set<string>();
      const powerLevels = getPowersLevelFromMatrixEvent(
        getStateEvent(room, StateEvent.RoomPowerLevels)
      );
      return getRoomPermissionsAPI(creators, powerLevels).stateEvent(
        MINDROOM_THREAD_TAGS_EVENT,
        myUserId
      );
    },
    [mx, myUserId]
  );

  const isPinnedThread = useCallback(
    (roomId: string, threadRootId: string): boolean => {
      const room = mx.getRoom(roomId);
      return room ? isThreadPinned(room, threadRootId) : false;
    },
    [mx]
  );

  const tip = useMemo(() => {
    void roomStateVersion;
    if (!synced || !index.bootstrapped || dismissedTips.has(RESOLVE_TIP_ID)) return undefined;

    // Room state holds com.mindroom.thread.tags for older resolved threads whose root events have
    // not been loaded into the timeline index yet (for example on a fresh sign-in).
    const visibleRoomIds = new Set<string>(allRooms);
    for (const entry of index.entries.values()) {
      visibleRoomIds.add(entry.roomId);
    }
    for (const roomId of visibleRoomIds) {
      if (!isRoomVisible(roomId, archivedRooms)) continue;
      const room = mx.getRoom(roomId);
      if (!room) continue;
      for (const [threadRootId, snapshot] of getRoomThreadTagSnapshotMap(room)) {
        if (isThreadResolved(snapshot.content, isThreadPinned(room, threadRootId))) {
          return undefined;
        }
      }
    }

    return evaluateContextualTip({
      entries: index.entries.values(),
      selectedRoomId,
      archivedRooms,
      dismissedTips,
      now: Date.now(),
      canResolveRoom,
      isPinnedThread,
    });
  }, [
    mx,
    synced,
    index,
    allRooms,
    selectedRoomId,
    archivedRooms,
    dismissedTips,
    canResolveRoom,
    isPinnedThread,
    roomStateVersion,
  ]);

  const dismissTip = useCallback(
    (tipId: ContextualTipId) => {
      const current = store.get(dismissedTipsSessionAtom);
      const existing = current.get(sessionId);
      if (existing?.has(tipId)) return;

      const next = new Map(current);
      const nextSet = new Set(existing);
      nextSet.add(tipId);
      next.set(sessionId, nextSet);
      store.set(dismissedTipsSessionAtom, next);

      if (!synced || storedDismissed.includes(tipId)) return;
      const persisted = Array.from(new Set([...storedDismissed, ...nextSet]));
      setAccountSettings({ dismissedTips: persisted }).catch(() => undefined);
    },
    [store, sessionId, synced, storedDismissed, setAccountSettings]
  );

  const openTipTour = useCallback(
    (activeTip: ContextualTip) => {
      dismissTip(activeTip.id);
      openDestination({
        destination: 'dialog/tour',
        params: { level: 'full', step: activeTip.tourStep },
      });
    },
    [dismissTip, openDestination]
  );

  return { tip, dismissTip, openTipTour };
}
