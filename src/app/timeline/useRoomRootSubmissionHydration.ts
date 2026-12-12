import { useEffect, useMemo, useRef, useState } from 'react';
import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { loadLatestCachedThreadEventsBatch } from '../event-store/cache/eventRepository';
import { subscribeThreadCacheChanges } from '../event-store/cache/threadCacheChanges';
import { fetchThreadHeadRelations, type SyncEngine } from '../event-store/engine';
import {
  hydrateSubmissionEvents,
  loadCachedSubmissionHead,
  SUBMISSION_HEAD_LIMIT,
} from '../event-store/cache/threadSubmissionCache';
import { getBundledSubmissionReply } from '../event-store/threads/submissionCounts';
import {
  distinctSubmissionEvents,
  getRootSubmissionChildren,
  isRoomSubmissionUpload,
  mergeSubmissionEvidence,
} from '../event-store/threads/submissionGroups';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import { isVisibleThreadReplyEvent } from '../event-store/threads/threadUtils';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { sentBefore } from './roomTimelineClassicRows';

const CACHE_LIMIT = SUBMISSION_HEAD_LIMIT;
const EMPTY: readonly MatrixEvent[] = [];
const EMPTY_CACHE = new Map<string, MatrixEvent[]>();

const liveMembers = (room: Room, root: MatrixEvent, retained: readonly MatrixEvent[]) => {
  const rootId = root.getId()!;
  const thread = room.getThread(rootId);
  return [
    ...(thread?.liveTimeline
      ? getLinkedTimelines(thread.liveTimeline).flatMap((timeline) => timeline.getEvents())
      : (thread?.events ?? [])),
    ...retained.filter((event) => event.threadRootId === rootId),
  ];
};

export const roomRootSubmissionMembers = (
  room: Room,
  root: MatrixEvent,
  retained: readonly MatrixEvent[],
  cached: readonly MatrixEvent[]
) => {
  const replies = mergeSubmissionEvidence(
    liveMembers(room, root, retained),
    [room.getThread(root.getId()!)?.replyToEvent, getBundledSubmissionReply(room, root), ...cached],
    sentBefore
  ).filter((event) => !isKnownRedactedEventId(room, event.getId()!));
  return getRootSubmissionChildren(root, replies);
};

export const cachedSubmissionAnnotations = (
  room: Room,
  members: readonly MatrixEvent[],
  events: readonly MatrixEvent[]
) => {
  const memberIds = new Set(members.map((event) => event.getId()));
  return distinctSubmissionEvents(events).filter((event) => {
    const relation = event.getRelation();
    return (
      event.getType() === 'm.reaction' &&
      relation?.rel_type === RelationType.Annotation &&
      !!relation.event_id &&
      memberIds.has(relation.event_id) &&
      !event.isRedacted() &&
      !isKnownRedactedEventId(room, event.getId()!)
    );
  });
};

export const needsRootSubmissionHead = (
  room: Room,
  root: MatrixEvent,
  known: readonly MatrixEvent[],
  cachedCount = 0
) => {
  const id = root.getId()!;
  if (!isConfirmedMatrixEventId(id) || !isRoomSubmissionUpload(root)) return false;
  const count = Math.max(
    room.getThread(id)?.length ?? 0,
    getKnownThreadReplyCount(root) ?? 0,
    cachedCount
  );
  const replies = distinctSubmissionEvents(known).filter(
    (event) => event.threadRootId === id && isVisibleThreadReplyEvent(event, room)
  );
  // A closing marker does not rule out a later retry. Only reply coverage can rule out
  // a missing child; the bounded fetch still admits only proven submission members.
  return count > replies.length;
};

/** A head read does not own the thread's backward token or prove tail/completeness coverage. */
export const fetchRootSubmissionMembers = (
  engine: SyncEngine,
  room: Room,
  root: MatrixEvent,
  owner: AbortSignal
) => {
  const threadId = root.getId()!;
  const { persistThreadEventCache } = engine.persist.forRoom(room);
  return engine.scheduler.enqueue({
    roomId: room.roomId,
    threadId,
    kind: 'thread-submission-head',
    priority: 3,
    owner,
    execute: async (signal) => {
      const raw = await fetchThreadHeadRelations(
        room.client,
        room.roomId,
        threadId,
        signal,
        CACHE_LIMIT
      );
      const replies = await hydrateSubmissionEvents(room, raw);
      signal.throwIfAborted();
      const members = getRootSubmissionChildren(root, replies);
      if (members.length) persistThreadEventCache(threadId, members);
      return members;
    },
  });
};

export const useRoomRootSubmissionHydration = ({
  engine,
  room,
  sessionId,
  windowEvents,
  retained,
  revision,
  enabled,
  fetchMissing = true,
}: {
  engine: SyncEngine;
  room: Room;
  sessionId: string;
  windowEvents: readonly MatrixEvent[];
  retained: readonly MatrixEvent[];
  revision: unknown;
  enabled: boolean;
  fetchMissing?: boolean;
}) => {
  const roots = useMemo(() => {
    void revision;
    return enabled ? windowEvents.filter(isRoomSubmissionUpload) : EMPTY;
  }, [windowEvents, enabled, revision]);
  const rootsKey = JSON.stringify(roots.map((root) => root.getId()));
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const scope = useMemo(
    () => ({ room, sessionId, attempted: new Set<string>() }),
    [room, sessionId]
  );
  const [cache, setCache] = useState<{ scope: typeof scope; events: Map<string, MatrixEvent[]> }>();
  const retainedRef = useRef(retained);
  retainedRef.current = retained;
  useEffect(() => {
    if (!rootsRef.current.length) return;
    const { room, sessionId, attempted } = scope;
    const controller = new AbortController();
    const { signal } = controller;
    const ids = rootsRef.current.map((root) => root.getId()!);
    const visibleIds = new Set(ids);
    const rootFor = (id: string) => rootsRef.current.find((event) => event.getId() === id);
    const pending = new Set<string>();
    let reading = false;
    const publish = (id: string, events: MatrixEvent[], fetched = false) => {
      if (signal.aborted) return;
      setCache((previous) => {
        if (signal.aborted) return previous;
        const observations = previous?.scope === scope ? previous.events : EMPTY_CACHE;
        const next = new Map([...observations].filter(([key]) => visibleIds.has(key)));
        next.set(
          id,
          fetched ? distinctSubmissionEvents([...(observations.get(id) ?? []), ...events]) : events
        );
        return { scope, events: next };
      });
    };
    const drain = async () => {
      if (reading) return;
      reading = true;
      try {
        // Serialize rereads. An old annotation snapshot must not win after a committed scrub.
        while (pending.size && !signal.aborted) {
          const batch = [...pending];
          pending.clear();
          // eslint-disable-next-line no-await-in-loop
          await Promise.all([
            loadCachedSubmissionHead(sessionId, room.roomId, batch),
            loadLatestCachedThreadEventsBatch(sessionId, room.roomId, batch, CACHE_LIMIT),
          ])
            .catch(() => [undefined, undefined] as const)
            .then(([head, tail]) =>
              Promise.all(
                batch.map(async (id) => {
                  const root = rootFor(id);
                  if (!root || signal.aborted) return;
                  const page = tail?.get(id);
                  const events = await hydrateSubmissionEvents(room, [
                    ...(head?.get(id) ?? []),
                    ...(page?.events ?? []),
                  ]);
                  if (signal.aborted) return;
                  if (head || tail) publish(id, events);
                  if (!fetchMissing) return;
                  const known = [
                    ...liveMembers(room, root, retainedRef.current),
                    ...events,
                    ...distinctSubmissionEvents([
                      room.getThread(id)?.replyToEvent,
                      getBundledSubmissionReply(room, root),
                    ]),
                  ];
                  if (
                    attempted.has(id) ||
                    !navigator.onLine ||
                    !needsRootSubmissionHead(room, root, known, page?.expectedReplyCount)
                  )
                    return;
                  attempted.add(id);
                  void fetchRootSubmissionMembers(engine, room, root, signal)
                    .then((members) => {
                      if (members.length) publish(id, members, true);
                    })
                    .catch(() => attempted.delete(id));
                })
              )
            )
            .catch(() => {
              // Ignore unreadable cache rows; the live projection remains available.
            });
        }
      } finally {
        reading = false;
      }
    };
    const refresh = () => {
      ids.forEach((id) => pending.add(id));
      void drain();
    };
    const unsubscribe = subscribeThreadCacheChanges(sessionId, room.roomId, (id) => {
      if (!visibleIds.has(id)) return;
      pending.add(id);
      void drain();
    });
    refresh();
    window.addEventListener('online', refresh);
    return () => {
      controller.abort();
      unsubscribe();
      window.removeEventListener('online', refresh);
    };
  }, [engine, fetchMissing, rootsKey, scope]);

  return useMemo(() => {
    void revision;
    const rootChildren: MatrixEvent[] = [];
    const cachedAnnotations = new Map<string, MatrixEvent[]>();
    for (const root of roots) {
      const cached = cache?.scope === scope ? (cache.events.get(root.getId()!) ?? EMPTY) : EMPTY;
      const members = roomRootSubmissionMembers(room, root, retained, cached);
      rootChildren.push(...members);
      for (const reaction of cachedSubmissionAnnotations(room, [root, ...members], cached)) {
        const id = reaction.getRelation()!.event_id!;
        const reactions = cachedAnnotations.get(id);
        if (reactions) reactions.push(reaction);
        else cachedAnnotations.set(id, [reaction]);
      }
    }
    return { rootChildren, cachedAnnotations };
  }, [cache, retained, revision, room, roots, scope]);
};
