import { EventType, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isEventId, isUserId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { parseMatrixConversationPermalink } from '../../matrix/matrix-to';
import {
  MINDROOM_THREAD_LINK,
  MINDROOM_THREAD_ORIGIN,
  readLinkRecord,
  readThreadOrigin,
} from '../../matrix/protocol/threadLinks';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isHiddenReferenceEvent, trimReplyFromBody } from '../../matrix/room';
import { getFormattedMessageBody } from '../../rich-text/parseHtml';
import { extractVisibleBodyUrls } from '../../rich-text/visibleBodyUrls';
import { parseThreadForkRef } from '../threads/threadFork';
import {
  isVisibleThreadReplyEvent,
  isVisibleThreadTextMessageEventType,
} from '../threads/threadUtils';

export type ThreadEndpoint = { roomId: string; threadId: string };
export type LinkKind = 'started' | 'sent' | 'fork' | 'manual' | 'reference';
export type LinkEvidence = {
  kind: LinkKind;
  here: string;
  there: string;
  outgoing: boolean;
  manualId?: string;
};
export type ThreadConnection = { other: ThreadEndpoint; evidence: LinkEvidence[] };
export const hasManualLink = ({ evidence }: ThreadConnection) =>
  evidence.some(({ manualId }) => Boolean(manualId));
export const endpointKey = ({ roomId, threadId }: ThreadEndpoint) =>
  JSON.stringify([roomId, threadId]);

/** Resolve a displayable root or exact thread anchor, not just an event that can carry evidence. */
export const messageThread = (event: MatrixEvent, room?: Room): string | undefined => {
  if (
    isUnreadableYet(event) ||
    event.isState() ||
    event.isRedacted() ||
    isHiddenReferenceEvent(event)
  )
    return undefined;
  const relation = event.getRelation();
  if (relation?.rel_type === RelationType.Replace) return undefined;
  const id = event.getId();
  const threadId = event.threadRootId;
  if (threadId && threadId !== id)
    return isEventId(threadId) && isVisibleThreadReplyEvent(event, room) ? threadId : undefined;
  const type = event.getType();
  return isEventId(id) &&
    (isVisibleThreadTextMessageEventType(type) || matchesEnum(type, EventType.Sticker)) &&
    !isSilentScheduledEvent(event, room)
    ? id
    : undefined;
};

const URL_HINT = /https?:\/\/|matrix:/i;
// Matrix URIs need a colon; web event links need a '$' (possibly URL-encoded).
// Either can be HTML-encoded, and inline markup can split a plain-text scheme.
const FORMATTED_URL_HINT = /[:$]|%24|&(?:#|colon;|dollar;)/;
export const readCitationReferences = (content: Record<string, unknown>) => {
  const { body } = content;
  if (typeof body !== 'string') return [];
  const rendered = getFormattedMessageBody(content);
  if (rendered ? !FORMATTED_URL_HINT.test(rendered) : !URL_HINT.test(body)) return [];
  return extractVisibleBodyUrls(rendered ? '' : trimReplyFromBody(body), rendered, true).flatMap(
    (href) => parseMatrixConversationPermalink(href) ?? []
  );
};

export function readLinkEvidence(
  event: MatrixEvent,
  refs: ReturnType<typeof readCitationReferences>,
  room?: Room
) {
  const sender = event.getSender();
  if (event.isState() || event.isRedacted() || !sender || !isUserId(sender)) return undefined;
  const original = event.getOriginalContent();
  const record = event.getType() === MINDROOM_THREAD_LINK ? readLinkRecord(original) : undefined;
  if (record) return { sender, record };
  if (!matchesEnum(event.getType(), EventType.RoomMessage)) return undefined;
  const threadId = messageThread(event, room);
  if (!threadId) return undefined;
  const origin = readThreadOrigin(original[MINDROOM_THREAD_ORIGIN]);
  const fork = threadId === event.getId() ? parseThreadForkRef(original) : undefined;
  if (origin || fork || refs.length) return { sender, threadId, origin, fork, refs };
  return undefined;
}

export type EvidenceRecord = NonNullable<ReturnType<typeof readLinkEvidence>> & {
  roomId: string;
  eventId: string;
};
type Location = ThreadEndpoint & { eventId: string };
type ProjectReader = {
  locate(room: string, id: string, expectedThread?: string): Location | undefined;
  isIgnored(sender: string): boolean;
  references?(record: EvidenceRecord): EvidenceRecord['refs'];
  onLocalLink?(here: Location, there: Location, kind: LinkKind): void;
};
const ORDER: Record<LinkKind, number> = { started: 0, sent: 1, fork: 2, manual: 3, reference: 4 };

export function projectThreadLinks(
  records: Iterable<EvidenceRecord>,
  { locate, isIgnored, onLocalLink, references = ({ refs }) => refs }: ProjectReader
) {
  const groups = new Map<string, Map<string, ThreadConnection>>();
  const addDirection = (
    here: Location,
    there: Location,
    kind: LinkKind,
    outgoing: boolean,
    manualId?: string
  ) => {
    const key = endpointKey(here);
    const otherKey = endpointKey(there);
    const byOther = groups.get(key) ?? new Map<string, ThreadConnection>();
    groups.set(key, byOther);
    const connection = byOther.get(otherKey) ?? {
      other: { roomId: there.roomId, threadId: there.threadId },
      evidence: [],
    };
    byOther.set(otherKey, connection);
    if (
      !connection.evidence.some(
        (e) =>
          e.kind === kind &&
          e.outgoing === outgoing &&
          e.here === here.eventId &&
          e.there === there.eventId &&
          e.manualId === manualId
      )
    ) {
      connection.evidence.push({
        kind,
        here: here.eventId,
        there: there.eventId,
        outgoing,
        ...(manualId ? { manualId } : {}),
      });
    }
  };
  const connect = (
    here: Location | undefined,
    there: Location | undefined,
    kind: LinkKind,
    manualId?: string
  ) => {
    if (!here || !there || endpointKey(here) === endpointKey(there)) return;
    if (here.roomId === there.roomId) onLocalLink?.(here, there, kind);
    addDirection(here, there, kind, true, manualId);
    addDirection(there, here, kind, false, manualId);
  };
  const pairs = new Map<
    string,
    { id: string; halves: Map<string, Location>; origins: Location[]; destinations: Location[] }
  >();
  const getPair = (sender: string, id: string) => {
    const key = JSON.stringify([sender, id]);
    const pair = pairs.get(key) ?? {
      id,
      halves: new Map<string, Location>(),
      origins: [],
      destinations: [],
    };
    pairs.set(key, pair);
    return pair;
  };
  const unlinks = new Map<string, Set<string>>();
  const originKind = (target: Location): LinkKind =>
    target.threadId === target.eventId ? 'started' : 'sent';
  for (const record of records) {
    const { roomId, sender, eventId } = record;
    if (record.record) {
      const { op, id, threadId } = record.record;
      // An ignored author can't contribute a link between other people's threads. An
      // unlink still suppresses the old pair; ignoring its author must not undo it.
      if (op !== 'unlink' && isIgnored(sender)) continue;
      const root = locate(roomId, threadId, threadId);
      if (!root) continue;
      if (op === 'unlink') {
        const removed = unlinks.get(id) ?? new Set<string>();
        removed.add(endpointKey(root));
        unlinks.set(id, removed);
      } else if (op === 'link') {
        getPair(sender, id).halves.set(endpointKey(root), root);
      } else if (record.record.op === 'origin') {
        const anchor = locate(roomId, record.record.eventId, threadId);
        if (anchor) getPair(sender, id).origins.push(anchor);
      }
      continue;
    }
    const target = locate(roomId, eventId, record.threadId);
    if (!target) continue;
    const { origin, fork } = record;
    if (origin && 'id' in origin) getPair(sender, origin.id).destinations.push(target);
    else if (origin)
      connect(locate(roomId, origin.eventId, origin.threadId), target, originKind(target));
    if (fork) connect(locate(fork.roomId ?? roomId, fork.eventId, fork.threadId), target, 'fork');
    references(record)?.forEach((ref) =>
      connect(target, locate(ref.roomIdOrAlias, ref.eventId, ref.threadId), 'reference')
    );
  }
  for (const { id, halves, origins, destinations } of pairs.values()) {
    if (halves.size === 2 && ![...halves.keys()].some((key) => unlinks.get(id)?.has(key))) {
      const [here, there] = halves.values();
      connect(here, there, 'manual', id);
    }
    const [source] = origins;
    const [target] = destinations;
    if (
      origins.length === 1 &&
      destinations.length === 1 &&
      source &&
      target &&
      source.roomId !== target.roomId
    ) {
      connect(source, target, originKind(target));
    }
  }
  return new Map(
    [...groups].map(([key, byOther]) => {
      const connections = [...byOther.values()];
      connections.forEach(({ evidence }) => evidence.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]));
      connections.sort((a, b) => ORDER[a.evidence[0]!.kind] - ORDER[b.evidence[0]!.kind]);
      return [key, connections];
    })
  );
}
