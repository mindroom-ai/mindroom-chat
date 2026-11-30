import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { isNavigationMotionActive, waitForInteractionIdle } from '../../navigation/interactionIdle';
import {
  collectSpaceRoomIds,
  hasReachedRoomRunawayGuard,
  isRoomEligibleForBackgroundPrefetch,
  rankBackgroundPrefetchRooms,
  readDirectRoomIds,
} from './backgroundPrefetchPolicy';
import type { OfflineConnection } from './offlineConnection';
import type { PrefetchScope } from './prefetchPolicy';

type Progress = { exhausted?: boolean; nextToken?: string | null; savedEvents?: number };
type Admit = () => Promise<boolean>;
type SaveAttachments = (
  room: Room,
  events: MatrixEvent[],
  tier: 'essential' | 'images',
  admit: Admit
) => Promise<boolean>;

export const createBackgroundPrefetchSweep = ({
  mx,
  connection,
  isRunning,
  isCacheWritable,
  hasActiveForegroundOfflineWork,
  getScope,
  getActiveSpace,
  getFocusedRoom,
  isExcluded,
  storageGate,
  readProgress,
  readLedgerBytes,
  warmTimeline,
  fetchPage,
  readMissingEventIds,
  loadImageEvents,
  saveAttachments,
}: {
  mx: MatrixClient;
  connection: OfflineConnection;
  isRunning: () => boolean;
  isCacheWritable: () => boolean;
  hasActiveForegroundOfflineWork: () => boolean;
  getScope: () => PrefetchScope;
  getActiveSpace: () => string | undefined;
  getFocusedRoom: () => string | undefined;
  isExcluded: (roomId: string) => boolean;
  storageGate: { canContinue: Admit };
  readProgress: (roomId: string) => Promise<Progress>;
  readLedgerBytes: (roomId: string) => Promise<number>;
  warmTimeline: (room: Room) => Promise<MatrixEvent[]>;
  fetchPage: (
    room: Room,
    current: () => boolean,
    admit: Admit
  ) => Promise<MatrixEvent[] | undefined>;
  readMissingEventIds: (roomId: string) => Promise<string[]>;
  loadImageEvents: (room: Room, ids: string[]) => Promise<MatrixEvent[]>;
  saveAttachments: SaveAttachments;
}) => {
  const failed = new Set<string>();
  const visitedThisRound = new Set<string>();
  const attemptedImages = new Map<string, Set<string>>();
  let pendingBodies: { room: Room; events: MatrixEvent[] } | undefined;
  let active: AbortController | undefined;
  let requested = false;

  const roomAllowed = (room: Room, images: boolean, directIds = readDirectRoomIds(mx)) =>
    !isExcluded(room.roomId) &&
    !failed.has(room.roomId) &&
    (getFocusedRoom() === room.roomId
      ? images && isRoomEligibleForBackgroundPrefetch(room, 'all-rooms', directIds)
      : isRoomEligibleForBackgroundPrefetch(room, getScope(), directIds));

  const canWork = (signal: AbortSignal) => {
    const { connected, unmetered } = connection.getSnapshot();
    return (
      !signal.aborted &&
      isRunning() &&
      !globalThis.document?.hidden &&
      connected &&
      unmetered &&
      isCacheWritable()
    );
  };
  const isIdle = (signal: AbortSignal) =>
    canWork(signal) && !hasActiveForegroundOfflineWork() && !isNavigationMotionActive();

  const run = async (signal: AbortSignal) => {
    const hasSpace = async () =>
      isIdle(signal) && (await storageGate.canContinue()) && isIdle(signal);
    const firstPageChecked = new Set<string>();
    const textComplete = new Set<string>();
    const imagesChecked = new Set<string>();
    const attempt = async (room: Room, work: () => Promise<boolean>) => {
      try {
        return await work();
      } catch {
        if (canWork(signal) && !isExcluded(room.roomId)) failed.add(room.roomId);
        if (pendingBodies?.room === room) pendingBodies = undefined;
        return true;
      }
    };
    const savePage = async (room: Room, first: boolean) => {
      const current = () => canWork(signal) && roomAllowed(room, false);
      const admit = async () => current() && (await hasSpace()) && current();
      if (!(await admit())) return;
      const recent = first ? await warmTimeline(room) : [];
      const events = await fetchPage(room, current, admit);
      if (events) {
        firstPageChecked.add(room.roomId);
        if (!first) visitedThisRound.add(room.roomId);
      }
      if (!signal.aborted && (recent.length || events?.length))
        pendingBodies = { room, events: [...recent, ...(events ?? [])] };
    };

    while (canWork(signal) && !hasActiveForegroundOfflineWork()) {
      await waitForInteractionIdle(signal);
      if (!(await hasSpace())) {
        if (isNavigationMotionActive()) continue;
        return;
      }
      if (pendingBodies) {
        const { room, events } = pendingBodies;
        if (!roomAllowed(room, false)) {
          pendingBodies = undefined;
        } else {
          await attempt(room, async () => {
            const done = await saveAttachments(
              room,
              events,
              'essential',
              async () => roomAllowed(room, false) && (await hasSpace()) && roomAllowed(room, false)
            );
            if (done) pendingBodies = undefined;
            return done;
          });
          continue;
        }
      }

      const directIds = readDirectRoomIds(mx);
      const ranked = rankBackgroundPrefetchRooms(
        (mx.getRooms?.() ?? []).filter((room) => roomAllowed(room, true, directIds)),
        collectSpaceRoomIds(mx, getActiveSpace())
      );
      const textRooms = ranked.filter((room) => room.roomId !== getFocusedRoom());
      const needsFirst = textRooms.filter((room) => !firstPageChecked.has(room.roomId));
      let advanced = false;
      for (const room of needsFirst) {
        advanced = await attempt(room, async () => {
          const progress = await readProgress(room.roomId);
          if (progress.exhausted || progress.nextToken != null || (progress.savedEvents ?? 0) > 0) {
            firstPageChecked.add(room.roomId);
            return false;
          }
          await savePage(room, true);
          return true;
        });
        if (advanced) break;
      }
      if (advanced) continue;

      const needsText = textRooms.filter((room) => !textComplete.has(room.roomId));
      for (const room of needsText) {
        if (visitedThisRound.has(room.roomId)) continue;
        advanced = await attempt(room, async () => {
          const progress = await readProgress(room.roomId);
          if (
            progress.exhausted ||
            hasReachedRoomRunawayGuard(
              progress.savedEvents ?? 0,
              await readLedgerBytes(room.roomId)
            )
          ) {
            textComplete.add(room.roomId);
            return false;
          }
          await savePage(room, false);
          return true;
        });
        if (advanced) break;
      }
      if (advanced) continue;
      if (needsText.some((room) => visitedThisRound.has(room.roomId))) {
        visitedThisRound.clear();
        continue;
      }

      for (const room of ranked) {
        if (imagesChecked.has(room.roomId)) continue;
        advanced = await attempt(room, async () => {
          const attempted = attemptedImages.get(room.roomId) ?? new Set<string>();
          attemptedImages.set(room.roomId, attempted);
          const ids = (await readMissingEventIds(room.roomId))
            .filter((id) => !attempted.has(id))
            .slice(0, 50);
          if (!ids.length) {
            imagesChecked.add(room.roomId);
            return false;
          }
          const admit = async () =>
            roomAllowed(room, true) && (await hasSpace()) && roomAllowed(room, true);
          if (!(await admit())) return true;
          const events = await loadImageEvents(room, ids);
          if (await saveAttachments(room, events, 'images', admit))
            ids.forEach((id) => attempted.add(id));
          return true;
        });
        if (advanced) break;
      }
      if (!advanced) return;
    }
  };

  const kick = () => {
    requested = true;
    if (active || !isRunning()) return;
    requested = false;
    const controller = new AbortController();
    active = controller;
    void Promise.resolve()
      .then(() => run(controller.signal))
      .catch(() => undefined)
      .finally(() => {
        active = undefined;
        if (requested) kick();
      });
  };
  return {
    kick,
    stop: () => {
      requested = false;
      active?.abort();
      pendingBodies = undefined;
      visitedThisRound.clear();
    },
    resetImageAttempts: () => {
      attemptedImages.clear();
      failed.clear();
    },
  };
};
