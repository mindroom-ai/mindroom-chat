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
      bundledRedactions: number;
    }
  >();
  // History recovery can silently redact events, record tombstones, or change thread bundles.
  const bundledRedactions = (room: Room) => room.redactedBundledEdits?.size ?? 0;
  const current = (room: Room) => {
    const cached = times.get(room.roomId);
    if (
      cached?.room === room &&
      cached.redactionVersion === room.redactionVersion &&
      cached.threadBundleVersion === room.threadBundleVersion &&
      cached.bundledRedactions === bundledRedactions(room)
    )
      return cached;
    return undefined;
  };
  return {
    read: (room: Room | null): number => {
      if (!room) return 0;
      const cached = current(room);
      if (cached) return cached.timestamp;
      const stamp = {
        redactionVersion: room.redactionVersion,
        threadBundleVersion: room.threadBundleVersion,
        bundledRedactions: bundledRedactions(room),
      };
      const updated = scanRoomActivity(room);
      times.set(room.roomId, { room, ...stamp, ...updated });
      return updated.timestamp;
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
  const cacheRef = useLatestRef(cache);
  const sectionsRef = useLatestRef(sections);
  const onChangeRef = useLatestRef(onChange);

  useEffect(() => {
    if (!enabled) return undefined;
    // A cache is replaced when the pane's structural activity scope changes, not on selection.
    const watchedThreadRoomIds = cache
      ? new Set(
          sectionsRef.current.flatMap((section) =>
            tracksActivity(section) ? [...section.trackedRoomIds] : []
          )
        )
      : threadRoomIds;
    const isTrackedRoom = (roomId: string): boolean =>
      sectionsRef.current.some(
        (section) => tracksActivity(section) && section.trackedRoomIds.has(roomId)
      );

    const publishTrackedSections = (roomId?: string): void => {
      const currentCache = cacheRef.current;
      for (const section of sectionsRef.current) {
        if (!tracksActivity(section)) continue;
        if (
          roomId === undefined ? !section.trackedRoomIds.size : !section.trackedRoomIds.has(roomId)
        ) {
          continue;
        }
        if (
          section.showTimes ||
          !sameOrder(
            section.orderedTop,
            sortRoomIdsByActivity(client, section.baseTop, section.tree, currentCache?.read)
          )
        ) {
          onChangeRef.current();
          return;
        }
      }
    };
    const refreshTrackedSections = (roomId?: string): void => {
      cacheRef.current?.invalidate(roomId);
      publishTrackedSections(roomId);
    };

    const pending = new Map<Room, number>();
    const queueRefresh = (room: Room, ts = Infinity) => {
      // Drop the old value now, even if a route render gets ahead of the coalesced update.
      const currentCache = cacheRef.current;
      const before = currentCache?.invalidate(room.roomId);
      const previous = pending.get(room);
      pending.set(room, Math.max(previous ?? 0, ts));
      if (previous !== undefined) return;
      queueMicrotask(() => {
        const latest = pending.get(room);
        pending.delete(room);
        if (latest !== Infinity && !(latest && latest >= getRoomActivityTimestamp(room))) return;
        if (
          before?.room === room &&
          currentCache &&
          currentCache === cacheRef.current &&
          client.getRoom(room.roomId) === room
        ) {
          // Replacement and thread metadata events need not change the displayed room time.
          if (currentCache.read(room) !== before.timestamp) publishTrackedSections(room.roomId);
        } else {
          refreshTrackedSections(room.roomId);
        }
      });
    };
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      removed,
      data
    ) => {
      if (!room || !isTrackedRoom(room.roomId)) return;
      if (removed ? !cache : !isActivityMessageEvent(event, room)) return;
      if (!removed && !toStartOfTimeline && data.liveEvent) {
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
        queueRefresh(room, cache ? Infinity : validTs(event.getTs()));
    };

    const stopThreads = new Map<string, () => void>();
    const bundleOf = (thread: Thread) =>
      thread.rootEvent?.getServerAggregatedRelation(THREAD_RELATION_TYPE.name) ?? null;
    const baseThreadEvents = [ThreadEvent.New, ThreadEvent.Update] as const;
    const threadEvents = cache
      ? ([...baseThreadEvents, ThreadEvent.NewReply, ThreadEvent.Delete] as const)
      : baseThreadEvents;
    const watchThreadRoom = (roomId: string) => {
      stopThreads.get(roomId)?.();
      stopThreads.delete(roomId);
      if (!watchedThreadRoomIds?.has(roomId)) return;
      const room = client.getRoom(roomId);
      if (!room) return;
      // Cached listeners rely on thread notifications for readiness and detached replies;
      // only uncached listeners retain a separate bundle snapshot.
      const bundles = cache
        ? undefined
        : new WeakMap(room.getThreads().map((thread) => [thread, bundleOf(thread)]));
      let redactions = bundles ? room.redactedBundledEdits.size : 0;
      const onThread = (thread: Thread) => {
        if (bundles) {
          const bundle = bundleOf(thread);
          const count = room.redactedBundledEdits.size;
          if (bundles.get(thread) === bundle && redactions === count) return;
          bundles.set(thread, bundle);
          redactions = count;
        }
        queueRefresh(room);
      };
      const onUpdate = (thread: Thread) => {
        // Placed activity changes have timeline events; this update also covers the SDK summary.
        if (cache && !pending.has(room) && cacheRef.current?.hasSameThreadActivity(room, thread))
          return;
        onThread(thread);
      };
      const handler = (name: (typeof threadEvents)[number]) =>
        name === ThreadEvent.Update ? onUpdate : onThread;
      threadEvents.forEach((name) => room.on(name, handler(name)));
      stopThreads.set(roomId, () => threadEvents.forEach((name) => room.off(name, handler(name))));
    };
    watchedThreadRoomIds?.forEach(watchThreadRoom);

    const onRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (_event, room) => {
      if (room) refreshTrackedSections(room.roomId);
    };

    const onEventChanged = (event: MatrixEvent, replacement = false) => {
      const roomId = event?.getRoomId?.();
      if (!roomId || !isTrackedRoom(roomId)) return;
      const room = client.getRoom(roomId);
      if (!room) return;
      if (cache) {
        if (replacement && !pending.has(room)) {
          const currentCache = cacheRef.current;
          const thread = event.getThread?.();
          const id = thread && event.getId();
          // A root may also be in the room timeline; only optimize a proven thread-only edit.
          if (thread) {
            if (
              id &&
              !event.isThreadRoot &&
              !room.getThread(id) &&
              !room.getUnfilteredTimelineSet().getTimelineForEvent(id) &&
              currentCache?.hasSameThreadActivity(room, thread)
            )
              return;
          } else if (currentCache?.hasSameMainActivity(room, event)) {
            return;
          }
        }
        // Decryption and edits can make the previous latest event ineligible.
        queueRefresh(room);
        return;
      }
      if (isSilentScheduledEvent(event, room)) return;
      const eventTs = validTs(event.getTs?.());
      if (eventTs > 0 && eventTs < getRoomActivityTimestamp(room)) return;
      refreshTrackedSections(roomId);
    };

    const listen =
      (stops: Array<() => void>): MatrixClient['on'] =>
      (event, handler) => {
        client.on(event, handler);
        stops.push(() => client.off(event, handler));
        return client;
      };
    const coreStops: Array<() => void> = [];
    const core = listen(coreStops);
    core(RoomEvent.Timeline, onTimeline);
    core(RoomEvent.Redaction, onRedaction);
    core(MatrixEventEvent.Decrypted, (event) => onEventChanged(event));
    const cacheStops: Array<() => void> = [];
    if (cache) {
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
      cached(MatrixEventEvent.Replaced, (event) => onEventChanged(event, true));
    }
    const stopTrust = subscribeAgentTrust(refreshTrackedSections, client);
    // Catch changes between the initial activity read and subscription. The cache follows
    // the pane's structural scope, so unchanged navigation does not repeat this refresh.
    if (cache) refreshTrackedSections();
    return () => {
      pending.clear();
      stopThreads.forEach((stop) => stop());
      cacheStops.forEach((stop) => stop());
      stopTrust();
      coreStops.forEach((stop) => stop());
    };
  }, [client, enabled, cache, threadRoomIds]);
};
