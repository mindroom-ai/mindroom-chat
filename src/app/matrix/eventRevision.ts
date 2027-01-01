import { MatrixEvent, RelationType, type IEvent, type Room } from 'matrix-js-sdk';
import {
  getSerializedReplacementEvent,
  getShallowSerializedReplacementEvent,
  isKnownRedactedEventId,
  isSameSenderEditEvent,
} from './editEvent';
import { getLatestEdit, isReadableEdit } from './room';
import {
  collectEmbeddedRelationEventIds,
  collectExplicitRedactedEventIds,
  describeRawEventAggregations,
  getReplacementRevision,
  mergeRedactedRawEvent,
  withMergedRelations,
  withRawReplacement,
  withoutRawReplacement,
  type EventRevisionDescriptor,
  type ReplacementRevision,
} from './rawEventRevision';

export { isKnownRedactedEventId } from './editEvent';

// Keep the existing revision API for callers that combine raw and live observations.
export {
  collectEmbeddedRelationEventIds,
  collectExplicitRedactedEventIds,
  collectRawRedactionTargets,
  compareEventRevisions,
  compareReplacementRevision,
  describeRawEventRevision,
  getReplacementRevision,
  hasEventRevisionUpgrade,
  isEditKnownToRevision,
  mergeEventRevisionDescriptors,
  mergeRawEventRevisions,
  stableSerialize,
  stripRedactedRelationsFromRawEvent,
  withoutRawReplacement,
  type EventRevisionDescriptor,
  type RelationSnapshotMode,
  type ReplacementRevision,
} from './rawEventRevision';

/** A readable replacement for the exact message, not its reply fallback. */
export const getReadableReplacementRevision = (
  room: Room,
  id: string,
  sender: string | undefined,
  edit: MatrixEvent,
  type: string
): ReplacementRevision | undefined => {
  const revision = getReplacementRevision(sender, edit.event);
  const target = edit.getRelation();
  if (
    revision &&
    target?.rel_type === RelationType.Replace &&
    target.event_id === id &&
    edit.getType() === type &&
    (!room.roomId || !edit.getRoomId() || edit.getRoomId() === room.roomId) &&
    !edit.isRedacted() &&
    !isKnownRedactedEventId(room, revision.eventId) &&
    isReadableEdit(edit)
  )
    return revision;
  return undefined;
};

/**
 * Union of every event id known to be redacted from the given raw batch: the
 * batch's own explicit redactions (from `unsigned.redacted_because` or
 * `m.room.redaction` records, including `content.redacts` for room-v11) plus
 * embedded relation targets that the live room already reports redacted.
 * Callers use this both to prune stale relation bundles from persisted raws
 * (see `stripRedactedRelationsFromRawEvent`) and to gate live SDK relation
 * application against events the SDK has already redacted.
 */
export const collectKnownRedactedEventIds = (
  room: Room,
  rawEvents: readonly Partial<IEvent>[]
): Set<string> => {
  const knownRedactedIds = collectExplicitRedactedEventIds(rawEvents);
  collectEmbeddedRelationEventIds(rawEvents).forEach((eventId) => {
    if (isKnownRedactedEventId(room, eventId)) knownRedactedIds.add(eventId);
  });
  return knownRedactedIds;
};

/**
 * Returns a predicate that answers whether a live MatrixEvent is redacted in
 * either the SDK-owned instance or in the caller's `knownRedactedIds`
 * (typically built by `collectKnownRedactedEventIds`). The extra room lookup
 * catches an event whose current in-batch instance predates a redaction the
 * live room already applied.
 */
export const createIsKnownRedacted =
  (room: Room, knownRedactedIds: ReadonlySet<string>): ((event: MatrixEvent) => boolean) =>
  (event) => {
    if (event.isRedacted()) return true;
    const eventId = event.getId();
    return !!eventId && (knownRedactedIds.has(eventId) || isKnownRedactedEventId(room, eventId));
  };

export const describeMatrixEventRevision = (event: MatrixEvent): EventRevisionDescriptor => {
  const replacement = getLatestEdit(
    event,
    [event.replacingEvent() ?? undefined, getShallowSerializedReplacementEvent(event)].filter(
      (candidate): candidate is MatrixEvent => isSameSenderEditEvent(event, candidate)
    )
  );

  return {
    redacted: event.isRedacted(),
    replacement: replacement
      ? getReplacementRevision(event.getSender(), replacement.event)
      : undefined,
    aggregations: describeRawEventAggregations(event.event),
  };
};

/** Reuse a settled in-room instance without invoking the SDK mapper's reuse path. */
export const mapEventDetached = (
  room: Room,
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent,
  raw: Partial<IEvent>
): MatrixEvent => {
  const existing = typeof raw.event_id === 'string' ? room.findEventById(raw.event_id) : undefined;
  return existing && !existing.status
    ? existing
    : mapEvent(raw.room_id ? raw : { ...raw, room_id: room.roomId });
};

/** Merge a cached/fetched observation into the SDK-owned same-id instance. */
export const mergeSameIdEventRevision = ({
  liveEvent,
  rawEvent,
  mapEvent,
  room,
  acceptsReplacement,
  preparedReplacement,
}: {
  liveEvent: MatrixEvent;
  rawEvent: Partial<IEvent>;
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent;
  room: Room;
  acceptsReplacement?: (edit: MatrixEvent) => boolean;
  preparedReplacement?: MatrixEvent;
}): MatrixEvent => {
  const mapDetached = (raw: Partial<IEvent>): MatrixEvent => mapEventDetached(room, mapEvent, raw);

  const rawRedactedBecause = rawEvent.unsigned?.redacted_because;
  if (rawRedactedBecause && !liveEvent.isRedacted()) {
    liveEvent.makeRedacted(mapDetached(rawRedactedBecause), room, false);
  }

  if (liveEvent.isRedacted()) {
    const held = liveEvent.event;
    const merged = mergeRedactedRawEvent(held, held, rawEvent, 'partial');
    liveEvent.setUnsigned(merged.unsigned ?? {});
    return liveEvent;
  }

  // Snapshot all replacement candidates before mutating the live event, so a
  // stale bundled edit can never transiently downgrade a newer streamed edit.
  const incomingEvent = new MatrixEvent(rawEvent);
  const incomingReplacement = preparedReplacement ?? getSerializedReplacementEvent(incomingEvent);
  const currentReplacement = liveEvent.replacingEvent() ?? undefined;
  const serializedLiveReplacement = getSerializedReplacementEvent(liveEvent);
  const isKnownRedactedEvent = createIsKnownRedacted(room, new Set<string>());
  const isKnownRedacted = (replacement: MatrixEvent | undefined): boolean =>
    !!replacement && isKnownRedactedEvent(replacement);
  const candidates = [currentReplacement, serializedLiveReplacement, incomingReplacement];
  const redactedReplacementIds = new Set(
    candidates
      .filter(isKnownRedacted)
      .map((candidate) => candidate?.getId())
      .filter((eventId): eventId is string => !!eventId)
  );
  const validCandidates = candidates.filter((candidate): candidate is MatrixEvent => {
    const eventId = candidate?.getId();
    return (
      isSameSenderEditEvent(liveEvent, candidate) &&
      typeof eventId === 'string' &&
      !redactedReplacementIds.has(eventId) &&
      (acceptsReplacement?.(candidate) ?? true)
    );
  });
  const latestReplacement = getLatestEdit(liveEvent, validCandidates);

  // Merge the incoming unsigned onto the live event directly (the same
  // shallow merge the SDK mapper's reuse branch performs), with both sides'
  // `m.replace` bundles stripped first so nothing can eagerly apply the old
  // bundle. The winning replacement is applied explicitly below.
  const rawLiveEvent = liveEvent.event;
  const mergedRawEvent = withMergedRelations(
    rawEvent,
    rawLiveEvent,
    rawEvent,
    undefined,
    'partial'
  );
  const liveWithoutReplacement = withoutRawReplacement(rawLiveEvent);
  if (liveWithoutReplacement !== rawLiveEvent) {
    liveEvent.setUnsigned(liveWithoutReplacement.unsigned ?? {});
  }
  liveEvent.setUnsigned({ ...liveEvent.getUnsigned(), ...(mergedRawEvent.unsigned ?? {}) });

  let resolvedReplacement = latestReplacement;
  if (latestReplacement && latestReplacement !== currentReplacement) {
    const mappedReplacement =
      latestReplacement === preparedReplacement
        ? latestReplacement
        : mapDetached(latestReplacement.event);
    resolvedReplacement =
      isSameSenderEditEvent(liveEvent, mappedReplacement) &&
      !isKnownRedacted(mappedReplacement) &&
      (acceptsReplacement?.(mappedReplacement) ?? true)
        ? mappedReplacement
        : undefined;
  }
  if (currentReplacement !== resolvedReplacement) {
    liveEvent.makeReplaced(resolvedReplacement);
  }

  const liveWithReplacement = withRawReplacement(liveEvent.event, resolvedReplacement?.event);
  if (liveWithReplacement !== liveEvent.event) {
    liveEvent.setUnsigned(liveWithReplacement.unsigned ?? {});
  }
  return liveEvent;
};
