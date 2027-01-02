import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { KnownMembership, type Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import {
  hasCompleteServerThreadList,
  loadRoomThreads,
  roomThreadListHasFirstPage,
  roomThreadListIsListed,
  roomThreadListRevision,
} from '../../event-store/threads/roomThreadList';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { matchesEnum } from '../../lib/matchesEnum';
import { abortableDelay } from '../../lib/waitForScheduledWork';
import { isNavigationMotionActive, waitForInteractionIdle } from '../../navigation/interactionIdle';

/** Rooms whose lists load at the same time; the rest wait their turn. */
const PARALLEL_ROOMS = 3;
const BACKGROUND_ROOM_GAP_MS = 500;
export const IOS_DEFAULT_THREAD_DAYS = 14;
export const IOS_SDK_THREAD_DAYS = 14;

type ReadOlder = (room: Room, signal: AbortSignal, cutoff?: number) => Promise<void>;

const NO_PRIORITY_ROOMS: readonly string[] = [];
const shouldPauseBackgroundListing = () =>
  (typeof document !== 'undefined' && document.hidden) || isNavigationMotionActive();

/** A joined room that is not a space: the rooms whose thread lists this hook loads. */
export const isListedRoom = (room: Room | null): room is Room =>
  !!room && matchesEnum(room.getMyMembership(), KnownMembership.Join) && !room.isSpaceRoom();

/**
 * The newest page of each joined room's thread list, or with `allPages` (the Threads and Space
 * Threads pages) every page, fetched while the caller is mounted. When `roomIds` is provided, only
 * those rooms are fetched and checked; otherwise all joined rooms (`allRoomsAtom`) are covered.
 *
 * The client lists the threads it knows. A room that was not opened since the app started knows
 * only the threads its synced messages touched, and those count each synced reply on top of the
 * server's count. A room's thread list adds its other threads and resets their counts to the
 * server's, as opening the room does. Each room loads once per visit, a few at a time.
 *
 * With `allPages`, answers whether every targeted list has arrived or this range's attempts ended.
 * `withinDays` bounds the visit; `null` resumes unbounded after clearing the time filter.
 */
export const useJoinedRoomThreadLists = (
  allPages = false,
  roomIds?: readonly string[],
  enabled = true,
  mode: 'foreground' | 'background' | 'all-threads' = 'foreground',
  priorityRoomIds: readonly string[] = NO_PRIORITY_ROOMS,
  onListed?: (room: Room) => void,
  onPage?: () => void,
  withinDays?: number | null,
  readOlder?: ReadOlder
): boolean => {
  const mx = useMatrixClient();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const roomIdsKey = (roomIds ?? joinedRoomIds).join('\0');
  const targetRoomIds = useMemo(() => (roomIdsKey ? roomIdsKey.split('\0') : []), [roomIdsKey]);
  const older =
    allPages && (withinDays === null || (withinDays ?? 0) > IOS_SDK_THREAD_DAYS)
      ? readOlder
      : undefined;
  const attemptsRef = useRef<{
    client: typeof mx;
    rooms: Set<string>;
    initialRevisions: WeakMap<Room, number>;
    withinDays?: number | null;
    older?: ReadOlder;
  }>(undefined);
  const targetRooms = useMemo(
    () => targetRoomIds.map((roomId) => mx.getRoom(roomId)).filter(isListedRoom),
    [mx, targetRoomIds]
  );
  const priority = useLatestRef(priorityRoomIds);
  const [finished, setFinished] = useState<{
    rooms: Room[];
    withinDays?: number | null;
    older?: ReadOlder;
  }>();
  const foregroundAllPages = allPages && mode === 'foreground';

  useEffect(() => {
    // Activity reconnects effects without remounting. Recheck Space lists then, not when
    // the room set changes or a still-mounted list pauses. Keep the evidence cursor.
    if (foregroundAllPages) attemptsRef.current?.rooms.clear();
  }, [foregroundAllPages]);

  useEffect(() => {
    if (!enabled) return undefined;
    if (attemptsRef.current?.client !== mx) {
      attemptsRef.current = { client: mx, rooms: new Set(), initialRevisions: new WeakMap() };
    }
    if (attemptsRef.current.withinDays !== withinDays || attemptsRef.current.older !== older) {
      attemptsRef.current.older = older;
      attemptsRef.current.withinDays = withinDays;
      attemptsRef.current.rooms.clear();
    }
    const { rooms: attempted, initialRevisions } = attemptsRef.current;
    const background = mode === 'background';
    const breadthFirst = allPages && mode === 'all-threads';
    const resume = breadthFirst || withinDays !== undefined;
    const now = Date.now();
    const cutoff = typeof withinDays === 'number' ? now - withinDays * DAY_MS : undefined;
    const sdkCutoff = older ? now - IOS_SDK_THREAD_DAYS * DAY_MS : cutoff;
    const needsList = (room: Room) =>
      !attempted.has(room.roomId) && (!background || !roomThreadListHasFirstPage(room));
    const waiting = targetRooms.filter(needsList);
    const finish = () => setFinished({ rooms: targetRooms, withinDays, older });
    if (allPages) {
      if (waiting.length === 0) finish();
      else {
        // Keep a settled Space usable on offline Back while its listing retries.
        setFinished((previous) =>
          foregroundAllPages &&
          previous?.rooms === targetRooms &&
          previous.withinDays === withinDays &&
          previous.older === older
            ? previous
            : undefined
        );
      }
    }
    if (waiting.length === 0) return undefined;
    if ((resume || foregroundAllPages) && onListed) {
      // Start before the first-page pass. A shared load can also finish while we are paused.
      for (const room of waiting) {
        if (!initialRevisions.has(room)) initialRevisions.set(room, roomThreadListRevision(room));
      }
    }
    const lastActive = new Map(waiting.map((room) => [room, room.getLastActiveTimestamp?.() ?? 0]));
    // Cold placement may arrive after discovery starts. Reorder only work not yet requested.
    const firstPages = breadthFirst
      ? waiting.filter((room) => !roomThreadListHasFirstPage(room))
      : [];
    let ranked: readonly string[] | undefined;
    const prioritize = () => {
      if (ranked === priority.current) return;
      ranked = priority.current;
      const ranks = new Map(ranked.map((id, rank) => [id, rank]));
      const rank = (room: Room) => ranks.get(room.roomId) ?? Infinity;
      for (const queue of [waiting, firstPages])
        queue.sort((a, b) => rank(a) - rank(b) || lastActive.get(b)! - lastActive.get(a)!);
    };

    const visit = new AbortController();
    // A warmed resume can report readiness without a page arriving.
    const onResumePage = (room: Room) => {
      if (!onPage) return undefined;
      let revision = roomThreadListRevision(room);
      return () => {
        const next = roomThreadListRevision(room);
        if (next === revision) return;
        revision = next;
        onPage();
      };
    };
    const listNext = async (): Promise<void> => {
      if (background && shouldPauseBackgroundListing()) {
        await waitForInteractionIdle(visit.signal, shouldPauseBackgroundListing);
      }
      prioritize();
      const next = () => {
        if (!breadthFirst) return waiting.shift();
        const i = waiting.findIndex(roomThreadListHasFirstPage);
        return i < 0 ? undefined : waiting.splice(i, 1)[0];
      };
      let room = next();
      while (room && !needsList(room)) room = next();
      if (!room || visit.signal.aborted) return;
      // Without `allPages`, only the first page: this consumer leaves once it arrives, and the
      // room view, when it is open too, keeps paging through the rest.
      const page = new AbortController();
      const leave = () => page.abort();
      visit.signal.addEventListener('abort', leave, { once: true });
      // A complete server listing can report readiness without any new page. Keep
      // the existing fetch for other foreground lists, including the fallback.
      const resumeRoom = resume || (foregroundAllPages && hasCompleteServerThreadList(room));
      try {
        await loadRoomThreads(
          room,
          allPages ? (resumeRoom ? onResumePage(room) : onPage) : leave,
          page.signal,
          resumeRoom ? { resume: true, cutoff: sdkCutoff } : undefined
        );
        if (
          !visit.signal.aborted &&
          onListed &&
          roomThreadListIsListed(room) &&
          (!resumeRoom || initialRevisions.get(room) !== roomThreadListRevision(room))
        ) {
          initialRevisions.set(room, roomThreadListRevision(room));
          onListed(room);
        }
        if (older && !page.signal.aborted) await older(room, page.signal, cutoff);
        if ((allPages || page.signal.aborted) && !visit.signal.aborted) attempted.add(room.roomId);
      } catch {
        // A room whose list fails keeps the threads it knows; the others go on.
      } finally {
        visit.signal.removeEventListener('abort', leave);
      }
      if (background && waiting.length > 0) {
        await abortableDelay(BACKGROUND_ROOM_GAP_MS, visit.signal);
      }
      if (waiting.length > 0 && !visit.signal.aborted) await listNext();
    };
    const run = async () => {
      let lane = listNext;
      if (breadthFirst) {
        const firstNext = async (): Promise<void> => {
          prioritize();
          const room = firstPages.shift();
          if (visit.signal.aborted) return;
          // A retry keeps its lane and its original backoff. Once all first pages have a lane,
          // the free lanes can go deeper in healthy rooms without joining or waking that retry.
          if (!room) return listNext();
          const page = new AbortController();
          const abort = () => page.abort();
          visit.signal.addEventListener('abort', abort, { once: true });
          try {
            // Leave at first progress without waiting for a single-room subscriber's deep load.
            await Promise.race([
              new Promise<void>((resolve) =>
                page.signal.addEventListener('abort', () => resolve(), { once: true })
              ),
              loadRoomThreads(
                room,
                () => {
                  onPage?.();
                  abort();
                },
                page.signal
              ),
            ]);
          } catch {
            // A failed first page does not prevent the other rooms from getting their turn.
          } finally {
            visit.signal.removeEventListener('abort', abort);
          }
          if (!roomThreadListHasFirstPage(room) && !visit.signal.aborted)
            attempted.add(room.roomId);
          await firstNext();
        };
        lane = firstNext;
      }
      await Promise.all(Array.from({ length: background ? 1 : PARALLEL_ROOMS }, lane));
    };
    if (allPages) {
      // A refused list can finish without being listed. Settle this visit without changing
      // shared list readiness or retry behavior for other callers.
      void run().then(() => {
        if (!visit.signal.aborted) finish();
      });
    } else void run();

    // A room the room list changed under, or the page left, before its first page arrived is
    // listed by the next run; the shared load keeps a room from being requested twice meanwhile.
    return () => visit.abort();
  }, [
    mx,
    targetRooms,
    allPages,
    enabled,
    mode,
    priority,
    onListed,
    onPage,
    withinDays,
    older,
    foregroundAllPages,
  ]);

  return (
    (allPages &&
      finished?.rooms === targetRooms &&
      finished.withinDays === withinDays &&
      finished.older === older) ||
    targetRooms.every(roomThreadListIsListed)
  );
};
