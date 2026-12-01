import { EventType, RelationType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import { matchesEnum } from '../../lib/matchesEnum';
import { isUnreadableYet } from '../../matrix/decryptionWaits';

import type { CostEditRelations } from '../../event-store/threads/threadConversationCost';

type TimelineRelations = Pick<EventTimelineSet, 'relations'>;
export type ThreadServerHead = {
  ts: number;
  knownSdkIds: ReadonlySet<string | undefined>;
  editsAuthoritative: boolean;
};
export const arrivedAfterThreadHead = (
  head: ThreadServerHead,
  id: string | undefined,
  ts: number
) => ts > head.ts && !head.knownSdkIds.has(id);

/** Expose detached edits to the same reader as SDK relations, without aggregating into the SDK. */
export const createEditRelationsView = (edits: readonly MatrixEvent[]) => {
  const byTarget = new Map<string, MatrixEvent[]>();
  for (const edit of edits) {
    const relation = edit.getRelation();
    const target = relation?.event_id;
    if (!target || relation.rel_type !== RelationType.Replace) continue;
    const siblings = byTarget.get(target);
    if (siblings) siblings.push(edit);
    else byTarget.set(target, [edit]);
  }
  return (
    base: TimelineRelations | undefined,
    head?: ThreadServerHead
  ): CostEditRelations | undefined => {
    if (byTarget.size === 0 && !head?.editsAuthoritative) return base;
    const acceptsLiveEdit = head?.editsAuthoritative
      ? (edit: MatrixEvent) => arrivedAfterThreadHead(head, edit.getId(), edit.getTs())
      : undefined;
    const getChildEventsForEvent = (id: string, relationType: string, eventType: string) => {
      const live = base?.relations?.getChildEventsForEvent(id, relationType, eventType);
      const detached = matchesEnum(relationType, RelationType.Replace)
        ? byTarget.get(id)
        : undefined;
      if (!detached && (!acceptsLiveEdit || !matchesEnum(relationType, RelationType.Replace)))
        return live;
      const byId = new Map<string, MatrixEvent>();
      const liveEdits = live?.getRelations() ?? [];
      for (const edit of [
        ...(detached ?? []),
        ...(acceptsLiveEdit ? liveEdits.filter(acceptsLiveEdit) : liveEdits),
      ]) {
        const editId = edit.getId();
        if (!editId) continue;
        const existing = byId.get(editId);
        if (!existing?.isRedacted() && (edit.isRedacted() || !isUnreadableYet(edit) || !existing)) {
          byId.set(editId, edit);
        }
      }
      return {
        getRelations: () =>
          [...byId.values()].filter(
            (edit) =>
              !edit.isRedacted() &&
              (edit.getType() === eventType ||
                (matchesEnum(eventType, EventType.RoomMessage) && isUnreadableYet(edit)))
          ),
      };
    };
    // The room's edit readers use only these two methods of the SDK's relation classes.
    return { relations: { getChildEventsForEvent }, acceptsLiveEdit } as CostEditRelations;
  };
};
