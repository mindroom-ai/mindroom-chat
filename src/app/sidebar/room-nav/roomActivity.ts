import { useEffect } from 'react';
import {
  ClientEvent,
  EventType,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  THREAD_RELATION_TYPE,
  ThreadEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
  type Thread,
} from 'matrix-js-sdk';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { matchesEnum } from '../../lib/matchesEnum';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isHiddenReferenceEvent, reactionOrEditEvent } from '../../matrix/room';
import { subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import type { RoomSortMode } from './roomOrder';

export type ReadRoomActivity = (room: Room | null) => number;

type SubRoomChildrenTree = { children: ReadonlyMap<string, string[]> };

const validTs = (ts: unknown): number =>
  typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : 0;

/** Whether `event` is a real, unredacted message event that counts toward room activity. */
const isActivityMessageEvent = (event: MatrixEvent | null | undefined, room: Room): boolean => {
  if (!event) return false;
  if (event.getStateKey?.() !== undefined) return false;
  const type = event.getType?.();
  if (!type || !getTimelineMessageKind(event) || isSilentScheduledEvent(event, room)) return false;
  if (event.isRedacted?.()) return false;
  if (reactionOrEditEvent(event)) return false;
  if (isHiddenReferenceEvent(event)) return false;
  if (type === 'm.room.message' && isThreadSummaryEvent(event)) return false;
  return true;
};

const latestActivityMessage = (
  events: readonly MatrixEvent[] | undefined,
  room: Room
): MatrixEvent | undefined => {
  if (!events) return;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || !isActivityMessageEvent(event, room)) continue;
    if (validTs(event.getTs?.())) return event;
  }
  return undefined;
};

const threadActivityTimestamp = (thread: Thread, room: Room): number => {
  const placed = validTs(latestActivityMessage(thread.events ?? thread.timeline, room)?.getTs?.());
  const reply = thread.replyToEvent;
  if (reply && isActivityMessageEvent(reply, room))
    return Math.max(placed, validTs(reply.getTs?.()));
  if (
    reply ? !reply.isRedacted?.() && !isThreadSummaryEvent(reply) : hasLoadedFirstThreadPage(thread)
  )
    return placed;

  // Use the SDK bundle, not a watcher-only copy the SDK cannot redact.
  const bundled = getBundledThreadPreviews(room, thread.rootEvent, {
    bundle: thread.rootEvent?.getServerAggregatedRelation(THREAD_RELATION_TYPE.name),
  }).reply;
  const redactedId = reply?.isRedacted?.() ? reply.getId() : undefined;
  return bundled && bundled.getId() !== redactedId && isActivityMessageEvent(bundled, room)
    ? Math.max(placed, validTs(bundled.getTs?.()))
    : placed;
};

/**
 * Latest message activity timestamp for `room`, combining the live main timeline and all known
 * threads (loaded thread timelines plus bundled `replyToEvent` summaries) while counting only
 * real, unredacted message events (ignoring state events, reactions, `m.replace` edits,
 * redactions, and hidden references). Falls back to `room.getLastActiveTimestamp()` only when no
 * live-timeline events are loaded yet.
 */
const scanRoomActivity = (room: Room) => {
  const mainEvents = room.getLiveTimeline?.()?.getEvents?.();
  let source: MatrixEvent | Thread | undefined = latestActivityMessage(mainEvents, room);
  let timestamp = validTs(source?.getTs?.());
  for (const thread of room.getThreads?.() ?? []) {
    const ts = threadActivityTimestamp(thread, room);
    if (ts <= timestamp) continue;
    timestamp = ts;
    source = thread;
  }

  // Only fall back when the room has no loaded main-timeline events; if events are loaded (e.g.
  // only state events or `m.replace` edits), never fall back because `getLastActiveTimestamp()`
  // counts non-message events.
  if (!timestamp && !mainEvents?.length) {
    timestamp = validTs(room.getLastActiveTimestamp?.());
  }
  return { timestamp, source };
};

export const getRoomActivityTimestamp = (room: Room | null | undefined): number =>
  room ? scanRoomActivity(room).timestamp : 0;

/** A mounted pane's lazy snapshot of individual room times, not a client-wide cache. */
export const createRoomActivityCache = () => {
  const times = new Map<
    string,
    ReturnType<typeof scanRoomActivity> & {
      room: Room;
      redactionVersion: number;
      threadBundleVersion: number;
      tombstones: number;
    }
  >();
  // History recovery can silently redact events, record tombstones, or change thread bundles.
  const current = (room: Room) => {
    const cached = times.get(room.roomId);
    if (
      cached?.room === room &&
      cached.redactionVersion === room.redactionVersion &&
      cached.threadBundleVersion === room.threadBundleVersion &&
      cached.tombstones === (room.redactedBundledEdits?.size ?? 0)
    )
      return cached;
    return undefined;
  };
  return {
    read: (room: Room | null): number => {
      if (!room) return 0;
      const cached = current(room);
      if (cached) return cached.timestamp;
      const { redactionVersion, threadBundleVersion } = room;
      const tombstones = room.redactedBundledEdits?.size ?? 0;
      const scan = scanRoomActivity(room);
      times.set(room.roomId, { room, redactionVersion, threadBundleVersion, tombstones, ...scan });
      return scan.timestamp;
    },
    hasSameThreadActivity: (room: Room, thread: Thread): boolean => {
      const cached = current(room);
      if (!cached?.source || room.getThread?.(thread.id) !== thread) return false;
      // Compare the same contribution as a full scan, not the edited event's timestamp: editing
      // the last eligible event could expose an earlier timeline entry with a higher timestamp.
      const timestamp = threadActivityTimestamp(thread, room);
      return cached.source === thread
        ? timestamp === cached.timestamp
        : timestamp <= cached.timestamp;
    },
    hasSameMainActivity: (room: Room, event: MatrixEvent): boolean => {
      const cached = current(room);
      return (
        cached?.source === event &&
        event.getTs() === cached.timestamp &&
        isActivityMessageEvent(event, room)
      );
    },
    invalidate: (roomId?: string) => {
      if (roomId === undefined) return times.clear();
      const before = times.get(roomId);
      times.delete(roomId);
      return before;
    },
  };
};

/** Max activity timestamp of `roomId` and all nested descendant sub-rooms in `tree`. */
export const getSubRoomTreeActivityTs = (
  client: MatrixClient,
  roomId: string,
  tree?: SubRoomChildrenTree,
  readActivity: ReadRoomActivity = getRoomActivityTimestamp
): number => {
  let maxTs = readActivity(client.getRoom(roomId));
  const stack = [...(tree?.children.get(roomId) ?? [])];
  const seen = new Set<string>([roomId]);
  while (stack.length > 0) {
    const childId = stack.pop();
    if (!childId || seen.has(childId)) continue;
    seen.add(childId);
    maxTs = Math.max(maxTs, readActivity(client.getRoom(childId)));
    const nested = tree?.children.get(childId);
    if (nested) stack.push(...nested);
  }
  return maxTs;
};

/** Sorts `roomIds` descending by effective activity timestamp; ties preserve input order. */
export const sortRoomIdsByActivity = (
  client: MatrixClient,
  roomIds: readonly string[],
  tree?: SubRoomChildrenTree,
  readActivity?: ReadRoomActivity
): string[] => {
  if (roomIds.length <= 1) return [...roomIds];
  const ts = new Map(
    roomIds.map((id) => [id, getSubRoomTreeActivityTs(client, id, tree, readActivity)])
  );
  return [...roomIds].sort((a, b) => (ts.get(b) ?? 0) - (ts.get(a) ?? 0));
};

/** Applies the section's active sort mode (`recent`, `manual`, or `name`) to A-to-Z top room IDs. */
export const orderRoomsForMode = (
  client: MatrixClient,
  mode: RoomSortMode,
  topRoomIds: readonly string[],
  savedOrder: (roomIds: readonly string[]) => string[],
  tree?: SubRoomChildrenTree,
  readActivity?: ReadRoomActivity
): string[] => {
  if (mode === 'recent') return sortRoomIdsByActivity(client, topRoomIds, tree, readActivity);
  return mode === 'manual' ? savedOrder(topRoomIds) : [...topRoomIds];
};

const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

export type ActivityTrackedSection = {
  recent: boolean;
  showTimes: boolean;
  baseTop: readonly string[];
  orderedTop: readonly string[];
  tree?: SubRoomChildrenTree;
  trackedRoomIds: ReadonlySet<string>;
};

const tracksActivity = (section: ActivityTrackedSection): boolean =>
  section.recent || section.showTimes;

/**
 * Subscribes to live timeline events (both main timeline and thread replies, which `matrix-js-sdk`
 * re-emits on the client as `RoomEvent.Timeline`), `RoomEvent.Redaction` (covering both remote
 * redactions and local-echo delete confirmations), `MatrixEventEvent.Decrypted`, and agent trust
 * changes while at least one tracked section uses Recent sorting or shows activity times.
 * Batches history inserted into live timelines and detached summary changes for tracked threads.
 * Consumers retaining timestamps need invalidations even if the sort order would not change.
 */
export const useRoomActivityListener = (
  sections: readonly ActivityTrackedSection[],
  onChange: () => void,
  {
    threadRoomIds,
    cache,
  }: {
    threadRoomIds?: ReadonlySet<string>;
    cache?: ReturnType<typeof createRoomActivityCache>;
  } = {}
): void => {
  const client = useMatrixClient();
  const enabled = sections.some(tracksActivity);
  const sectionsRef = useLatestRef(sections);
  const onChangeRef = useLatestRef(onChange);

  useEffect(() => {
    if (!enabled) return undefined;
    const tracksRoom = (section: ActivityTrackedSection, roomId?: string): boolean =>
      tracksActivity(section) &&
      (roomId === undefined ? section.trackedRoomIds.size > 0 : section.trackedRoomIds.has(roomId));
    const isTrackedRoom = (roomId: string): boolean =>
      sectionsRef.current.some((section) => tracksRoom(section, roomId));

    const publishTrackedSections = (roomId?: string): void => {
      for (const section of sectionsRef.current) {
        if (!tracksRoom(section, roomId)) continue;
        if (
          section.showTimes ||
          !sameOrder(
            section.orderedTop,
            sortRoomIdsByActivity(client, section.baseTop, section.tree, cache?.read)
          )
        ) {
          onChangeRef.current();
          return;
        }
      }
    };
    const refreshTrackedSections = (roomId?: string): void => {
      cache?.invalidate(roomId);
      publishTrackedSections(roomId);
    };
    const trackedEventRoom = (event: MatrixEvent) => {
      const roomId = event?.getRoomId?.();
      return roomId && isTrackedRoom(roomId) ? client.getRoom(roomId) : null;
    };
    const onRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (_event, room) => {
      if (room) refreshTrackedSections(room.roomId);
    };

    const stopThreads = new Map<string, () => void>();
    const baseThreadEvents = [ThreadEvent.New, ThreadEvent.Update] as const;
    const threadEvents = cache
      ? ([...baseThreadEvents, ThreadEvent.NewReply, ThreadEvent.Delete] as const)
      : baseThreadEvents;
    const watchThreadEvents = (
      room: Room,
      onThread: (thread: Thread) => void,
      onUpdate = onThread
    ) => {
      const handler = (name: (typeof threadEvents)[number]) =>
        name === ThreadEvent.Update ? onUpdate : onThread;
      threadEvents.forEach((name) => room.on(name, handler(name)));
      stopThreads.set(room.roomId, () =>
        threadEvents.forEach((name) => room.off(name, handler(name)))
      );
    };

    const listen =
      (stops: Array<() => void>): MatrixClient['on'] =>
      (event, handler) => {
        client.on(event, handler);
        stops.push(() => client.off(event, handler));
        return client;
      };
    const coreStops: Array<() => void> = [];
    const subscribeCore = (
      watchedThreadRoomIds: ReadonlySet<string> | undefined,
      onHistory: (room: Room, event: MatrixEvent) => void,
      onDecrypted: (room: Room, event: MatrixEvent) => void
    ) => {
      const core = listen(coreStops);
      core(RoomEvent.Timeline, (event, room, toStart, removed, data) => {
        if (!room || !isTrackedRoom(room.roomId)) return;
        if (removed ? !cache : !isActivityMessageEvent(event, room)) return;
        if (!removed && !toStart && data.liveEvent) {
          refreshTrackedSections(room.roomId);
          return;
        }
        const { timeline } = data;
        if (
          timeline &&
          (timeline === room.getLiveTimeline() ||
            (watchedThreadRoomIds?.has(room.roomId) &&
              timeline === timeline.getTimelineSet().thread?.liveTimeline))
        )
          onHistory(room, event);
      });
      core(RoomEvent.Redaction, onRedaction);
      core(MatrixEventEvent.Decrypted, (event) => {
        const room = trackedEventRoom(event);
        if (room) onDecrypted(room, event);
      });
    };

    let stopped = false;
    const cacheStops: Array<() => void> = [];
    if (cache) {
      const pending = new Set<Room>();
      const queueRefresh = (room: Room) => {
        const { roomId } = room;
        // A route render can read the cache again before the coalesced update.
        const before = cache.invalidate(roomId);
        if (pending.has(room)) return;
        pending.add(room);
        queueMicrotask(() => {
          pending.delete(room);
          if (stopped) return;
          if (before?.room !== room || client.getRoom(roomId) !== room) {
            refreshTrackedSections(roomId);
          } else if (cache.read(room) !== before.timestamp) {
            publishTrackedSections(roomId);
          }
        });
      };

      // The cache follows the pane's structural scope, not its selection.
      const watchedThreadRoomIds = new Set(
        sectionsRef.current.flatMap((section) =>
          tracksActivity(section) ? [...section.trackedRoomIds] : []
        )
      );
      const watchThreadRoom = (roomId: string) => {
        stopThreads.get(roomId)?.();
        stopThreads.delete(roomId);
        const room = watchedThreadRoomIds.has(roomId) ? client.getRoom(roomId) : null;
        if (!room) return;
        const onThread = () => queueRefresh(room);
        watchThreadEvents(room, onThread, (thread) => {
          // Timeline events cover placed activity; updates also cover SDK summaries.
          if (pending.has(room) || !cache.hasSameThreadActivity(room, thread)) onThread();
        });
      };
      watchedThreadRoomIds.forEach(watchThreadRoom);
      subscribeCore(watchedThreadRoomIds, queueRefresh, queueRefresh);

      const onRoomChanged = (roomId: string) => {
        if (!isTrackedRoom(roomId)) return;
        watchThreadRoom(roomId);
        refreshTrackedSections(roomId);
      };
      const cached = listen(cacheStops);
      cached(ClientEvent.Room, (room) => onRoomChanged(room.roomId));
      cached(ClientEvent.DeleteRoom, onRoomChanged);
      cached(RoomEvent.TimelineReset, (room, timelineSet) => {
        if (
          room &&
          isTrackedRoom(room.roomId) &&
          (timelineSet === room.getUnfilteredTimelineSet() || timelineSet?.thread)
        )
          queueRefresh(room);
      });
      cached(RoomEvent.LocalEchoUpdated, (event, room) => {
        if (isTrackedRoom(room.roomId) && isActivityMessageEvent(event, room)) queueRefresh(room);
      });
      cached(RoomEvent.RedactionCancelled, onRedaction);
      cached(RoomStateEvent.Events, (event, state) => {
        // Switching on encryption also changes whether detached previews are usable.
        if (matchesEnum(event.getType(), EventType.RoomEncryption))
          refreshTrackedSections(state.roomId);
      });
      cached(MatrixEventEvent.Replaced, (event) => {
        const room = trackedEventRoom(event);
        if (!room) return;
        if (!pending.has(room)) {
          const thread = event.getThread?.();
          // A root may also be in the room timeline; only optimize a proven thread-only edit.
          if (thread) {
            const id = event.getId();
            if (
              id &&
              !event.isThreadRoot &&
              !room.getThread(id) &&
              !room.getUnfilteredTimelineSet().getTimelineForEvent(id) &&
              cache.hasSameThreadActivity(room, thread)
            )
              return;
          } else if (cache.hasSameMainActivity(room, event)) return;
        }
        queueRefresh(room);
      });
    } else {
      const pending = new Map<Room, number>();
      const queueRefresh = (room: Room, ts = Infinity) => {
        const previous = pending.get(room);
        pending.set(room, Math.max(previous ?? 0, ts));
        if (previous !== undefined) return;
        queueMicrotask(() => {
          const latest = pending.get(room);
          pending.delete(room);
          if (stopped) return;
          if (latest === Infinity || (latest && latest >= getRoomActivityTimestamp(room)))
            publishTrackedSections(room.roomId);
        });
      };
      const bundleOf = (thread: Thread) =>
        thread.rootEvent?.getServerAggregatedRelation(THREAD_RELATION_TYPE.name) ?? null;
      threadRoomIds?.forEach((roomId) => {
        const room = client.getRoom(roomId);
        if (!room) return;
        // Only changes to detached activity need a refresh in addition to timeline events.
        const bundles = new WeakMap(room.getThreads().map((thread) => [thread, bundleOf(thread)]));
        let redactions = room.redactedBundledEdits.size;
        watchThreadEvents(room, (thread) => {
          const bundle = bundleOf(thread);
          const count = room.redactedBundledEdits.size;
          if (bundles.get(thread) === bundle && redactions === count) return;
          bundles.set(thread, bundle);
          redactions = count;
          queueRefresh(room);
        });
      });
      subscribeCore(
        threadRoomIds,
        (room, event) => queueRefresh(room, validTs(event.getTs())),
        (room, event) => {
          if (isSilentScheduledEvent(event, room)) return;
          const eventTs = validTs(event.getTs?.());
          if (eventTs > 0 && eventTs < getRoomActivityTimestamp(room)) return;
          publishTrackedSections(room.roomId);
        }
      );
    }

    const stopTrust = subscribeAgentTrust(refreshTrackedSections, client);
    // Catch changes between the initial cached read and subscription.
    if (cache) refreshTrackedSections();
    return () => {
      stopped = true;
      stopThreads.forEach((stop) => stop());
      cacheStops.forEach((stop) => stop());
      stopTrust();
      coreStops.forEach((stop) => stop());
    };
  }, [client, enabled, cache, threadRoomIds]);
};
