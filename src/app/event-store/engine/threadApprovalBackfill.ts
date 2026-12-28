import { ConnectionError, Direction, MatrixError, RelationType } from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import to from 'await-to-js';
import {
  isToolApprovalContent,
  isToolApprovalEvent,
  isUndecryptedApprovalCandidate,
  MINDROOM_TOOL_APPROVAL_EVENT,
} from '../../matrix/protocol/toolApproval';
import { createPreferLiveEventMapper } from '../cache/eventRepository';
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
  retainedEvents: readonly MatrixEvent[] = [],
  {
    loadedReplies,
    onEvents,
  }: {
    loadedReplies?: readonly MatrixEvent[];
    onEvents?: (events: readonly MatrixEvent[]) => void;
  } = {}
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
      const mapEvent = createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false }));
      const fetchById = async (id: string) => {
        const [error, raw] = await to(mx.fetchRoomEvent(roomId, id, { abortSignal: signal }));
        // The viewer's ignore list can hide a cached event without redacting it.
        if (error instanceof MatrixError && error.errcode === 'M_SENDER_IGNORED') return undefined;
        if (!raw) throw error;
        if (signal.aborted) return undefined;
        const event = mapEvent({ ...raw, room_id: roomId });
        await mx.decryptEventIfNeeded(event);
        return signal.aborted ? undefined : event;
      };
      async function* fetchPages(target: string, relation: RelationType, type: string | null) {
        let from: string | undefined;
        const seen = new Set<string>();
        do {
          if (signal.aborted) return;
          const page = await mx.fetchRelations(roomId, target, relation, type, {
            dir: Direction.Backward,
            limit: 100,
            abortSignal: signal,
            ...(from ? { from } : {}),
          });
          if (signal.aborted) return;
          const mapped = page.chunk
            .filter(
              (raw) =>
                raw.type === 'm.room.encrypted' ||
                isToolApprovalContent(raw.type, raw.content ?? {})
            )
            .map((raw) => mapEvent({ ...raw, room_id: roomId }));
          const decryptions = await Promise.allSettled(
            mapped.map((event) => mx.decryptEventIfNeeded(event))
          );
          decryptionFailed ||= decryptions.some((result) => result.status === 'rejected');
          // Keep unavailable ciphertext: the provider owns late-key subscriptions.
          if (!signal.aborted)
            yield mapped.filter(
              (event) => isToolApprovalEvent(event) || isUndecryptedApprovalCandidate(event)
            );
          from = page.next_batch ?? undefined;
          if (from && seen.has(from))
            throw new Error('Approval history pagination did not advance');
          if (from) seen.add(from);
        } while (from);
      }
      const repair = async (origins: readonly MatrixEvent[]) => {
        const batch = repairOrigins ? [] : [...origins];
        try {
          for (const origin of origins) {
            if (signal.aborted) return;
            const id = origin.getId();
            const { status, auto_approval, thread_id } = origin.getOriginalContent();
            if (
              !id ||
              thread_id !== threadId ||
              origin.isRedacted() ||
              !isToolApprovalEvent(origin) ||
              origin.getRelation()?.rel_type === RelationType.Replace
            )
              continue;
            if (status === 'pending' || auto_approval) {
              const wire = origin.getWireType();
              // A decision can be encrypted even if its card predates room encryption.
              const types =
                wire !== 'm.room.encrypted' && room.hasEncryptionStateEvent()
                  ? [wire, 'm.room.encrypted']
                  : [wire];
              for (const type of types) {
                for await (const edits of fetchPages(id, RelationType.Replace, type))
                  batch.push(
                    ...edits.filter((edit) => {
                      const relation = edit.getRelation();
                      return (
                        edit.getSender() === origin.getSender() &&
                        relation?.rel_type === RelationType.Replace &&
                        relation.event_id === id &&
                        (edit.getType() === origin.getType() ||
                          isUndecryptedApprovalCandidate(edit))
                      );
                    })
                  );
              }
            }
            if (!signal.aborted) repairedEventIds.push(id);
          }
        } finally {
          if (!signal.aborted && batch.length) {
            collected.push(...batch);
            onEvents?.(batch);
          }
        }
      };
      try {
        if (repairOrigins) await repair(repairOrigins);
        else {
          const loaded = !room.hasEncryptionStateEvent() ? loadedReplies : undefined;
          // Complete rows identify notices without a scan, but can miss older redactions.
          for (const event of loaded ?? []) {
            if (signal.aborted) break;
            const id = event.getId();
            if (
              !id ||
              event.status ||
              event.getType() !== 'm.room.message' ||
              !isToolApprovalEvent(event)
            )
              continue;
            const refreshed = await fetchById(id);
            if (refreshed) await repair([refreshed]);
          }
          const type = loaded ? MINDROOM_TOOL_APPROVAL_EVENT : null;
          for await (const page of fetchPages(threadId, RelationType.Thread, type))
            await repair(page);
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
          const refreshed = await fetchById(id);
          if (refreshed) collected.push(refreshed);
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
