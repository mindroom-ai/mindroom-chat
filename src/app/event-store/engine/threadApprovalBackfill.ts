import { ConnectionError, Direction, MatrixClient, MatrixEvent, RelationType } from 'matrix-js-sdk';
import {
  isToolApprovalContent,
  isToolApprovalEvent,
  isUndecryptedApprovalCandidate,
  MINDROOM_TOOL_APPROVAL_EVENT,
} from '../../matrix/protocol/toolApproval';
import {
  createPreferLiveEventMapper,
  createThreadReaderEventMapper,
} from '../cache/eventRepository';
import type { BackfillJobKind, BackfillScheduler } from './backfillScheduler';

/** Why approval history is incomplete; the view names it in the app language. */
export type ThreadApprovalHistoryError = 'unavailable' | 'undecryptable' | 'unloadable';

/** The scheduler job of a discovery (no origins) or of a repair of `repairOrigins`. */
export const threadApprovalJobKind = (repairOrigins?: readonly MatrixEvent[]): BackfillJobKind =>
  repairOrigins ? 'thread-approval-repair' : 'thread-approvals';

export const enqueueThreadApprovalBackfill = (
  mx: MatrixClient,
  scheduler: BackfillScheduler,
  roomId: string,
  threadId: string,
  repairOrigins?: readonly MatrixEvent[],
  retainedEvents: readonly MatrixEvent[] = []
): Promise<{
  events: MatrixEvent[];
  repairedEventIds: string[];
  error?: ThreadApprovalHistoryError;
}> =>
  scheduler.enqueue({
    roomId,
    threadId,
    kind: threadApprovalJobKind(repairOrigins),
    priority: 0,
    execute: async (signal) => {
      const collected: MatrixEvent[] = [];
      const repairedEventIds: string[] = [];
      let decryptionFailed = false;
      const room = mx.getRoom(roomId);
      if (!room) return { events: collected, repairedEventIds, error: 'unavailable' };
      const mapper = mx.getEventMapper({ decrypt: false });
      const mapEvent = createPreferLiveEventMapper(room, mapper);
      const encrypted = room.hasEncryptionStateEvent();
      const mapDiscovery =
        encrypted && !repairOrigins
          ? createThreadReaderEventMapper(mx, room, threadId, 'approvals', mapper)
          : mapEvent;
      const fetchPages = async (
        target: string,
        relation: RelationType,
        eventType: string | null,
        origin?: MatrixEvent
      ) => {
        const onePage = relation === RelationType.Thread && eventType === 'm.room.message';
        let from: string | undefined;
        const seen = new Set<string>();
        do {
          if (signal.aborted) return;
          const page = await mx.fetchRelations(roomId, target, relation, eventType, {
            dir: Direction.Backward,
            limit: 100,
            ...(from ? { from } : {}),
          });
          if (signal.aborted) return;
          const map = origin ? mapEvent : mapDiscovery;
          const mapped = page.chunk
            .filter((raw) => !onePage || isToolApprovalContent(raw.type, raw.content ?? {}))
            .map((raw) => map({ ...raw, room_id: roomId }));
          const decryptions = await Promise.allSettled(
            mapped.map((event) => mx.decryptEventIfNeeded(event))
          );
          decryptionFailed ||= decryptions.some((result) => result.status === 'rejected');
          if (signal.aborted) return;
          // Keep unavailable ciphertext: the provider owns late-key subscriptions.
          const relevant = mapped.filter((event) => {
            if (
              origin &&
              (event.getSender() !== origin.getSender() ||
                event.getRelation()?.rel_type !== relation ||
                event.getRelation()?.event_id !== target)
            )
              return false;
            return (
              (isToolApprovalEvent(event) && (!origin || event.getType() === origin.getType())) ||
              isUndecryptedApprovalCandidate(event)
            );
          });
          collected.push(...relevant);
          from = onePage ? undefined : (page.next_batch ?? undefined);
          if (from && seen.has(from))
            throw new Error('Approval history pagination did not advance');
          if (from) seen.add(from);
        } while (from);
      };
      const discover = async () => {
        if (encrypted) return fetchPages(threadId, RelationType.Thread, null);
        // New-format cards older than the newest 100 replies join the dock once their part loads.
        const results = await Promise.allSettled([
          fetchPages(threadId, RelationType.Thread, MINDROOM_TOOL_APPROVAL_EVENT),
          fetchPages(threadId, RelationType.Thread, 'm.room.message'),
        ]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      };
      try {
        if (!repairOrigins) await discover();
        const origins = repairOrigins ?? [...collected];
        for (const event of origins) {
          if (signal.aborted) break;
          const id = event.getId();
          const content = event.getOriginalContent();
          if (
            !id ||
            event.isRedacted() ||
            !isToolApprovalEvent(event) ||
            content.thread_id !== threadId
          )
            continue;
          if (content.status === 'pending' || content.auto_approval) {
            const wireType = event.getWireType();
            await fetchPages(id, RelationType.Replace, wireType, event);
            // A decision can be encrypted even if its card predates room encryption.
            if (encrypted && wireType !== 'm.room.encrypted')
              await fetchPages(id, RelationType.Replace, 'm.room.encrypted', event);
          }
          repairedEventIds.push(id);
        }
        // Relations omit redacted children. Refresh omitted retained events by ID
        // to learn explicit redactions without deleting concurrent live arrivals.
        const fetchedIds = new Set(collected.map((event) => event.getId()));
        const repairIds = repairOrigins && new Set(repairOrigins.map((event) => event.getId()));
        for (const retained of retainedEvents) {
          if (signal.aborted || decryptionFailed) break;
          const id = retained.getId();
          const relation = retained.getRelation();
          if (!id || fetchedIds.has(id) || retained.isRedacted() || retained.isRedaction())
            continue;
          if (
            repairIds &&
            (relation?.rel_type !== RelationType.Replace || !repairIds.has(relation.event_id))
          )
            continue;
          const refreshed = mapEvent({ ...(await mx.fetchRoomEvent(roomId, id)), room_id: roomId });
          if (signal.aborted) break;
          await mx.decryptEventIfNeeded(refreshed);
          collected.push(refreshed);
        }
        return {
          events: collected,
          repairedEventIds,
          ...(decryptionFailed ? { error: 'undecryptable' as const } : {}),
        };
      } catch (error) {
        // Without a connection the history is not loaded yet rather than unloadable: the caller
        // asks again once the connection returns.
        if (error instanceof ConnectionError) throw error;
        return {
          events: collected,
          repairedEventIds,
          error: 'unloadable',
        };
      }
    },
  });
