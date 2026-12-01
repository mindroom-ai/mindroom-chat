import { EventType, RelationType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import { matchesEnum } from '../../lib/matchesEnum';
import { isUnreadableYet } from '../../matrix/decryptionWaits';

type TimelineRelations = Pick<EventTimelineSet, 'relations'>;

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
  return (base: TimelineRelations | undefined): TimelineRelations | undefined => {
    if (byTarget.size === 0) return base;
    const getChildEventsForEvent = (id: string, relationType: string, eventType: string) => {
      const live = base?.relations?.getChildEventsForEvent(id, relationType, eventType);
      const detached = matchesEnum(relationType, RelationType.Replace)
        ? byTarget.get(id)
        : undefined;
      if (!detached) return live;
      const byId = new Map<string, MatrixEvent>();
      for (const edit of [...detached, ...(live?.getRelations() ?? [])]) {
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
    return { relations: { getChildEventsForEvent } } as TimelineRelations;
  };
};
