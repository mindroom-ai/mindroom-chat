import type { MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { readEncryptedFile } from '../../matrix/protocol/encryptedFile';
import { getLongTextSource, hasLongTextMetadata } from '../../matrix/protocol/longText';
import {
  readSubmissionPart,
  SUBMISSION_CONTENT_KEY,
  type SubmissionPart,
} from '../../matrix/protocol/submission';
import { isConfirmedMatrixEventId } from '../threads/threadRouteUtils';

export const MAX_ATTACHMENT_PHOTO_PREVIEWS = 4;

export type CompleteAttachmentSend = {
  anchor: MatrixEvent;
  caption: MatrixEvent | undefined;
  /** Indexed in send order, including the anchor and any caption. */
  members: readonly MatrixEvent[];
};

type Scope = { thread?: string; reply?: string };

const relationScope = (
  event: MatrixEvent,
  original: Record<string, unknown>
): Scope | undefined => {
  // In encrypted events the thread/reply relation travels outside the ciphertext.
  const relation: unknown = event.getWireContent()['m.relates_to'] ?? original['m.relates_to'];
  if (relation === undefined) return {};
  if (!isRecord(relation)) return undefined;
  const reply = relation['m.in_reply_to'];
  const target = isRecord(reply) ? reply.event_id : undefined;
  if (reply !== undefined && !isConfirmedMatrixEventId(target)) return undefined;
  if (relation.rel_type === undefined && relation.event_id === undefined) {
    return typeof target === 'string' ? { reply: target } : undefined;
  }
  if (relation.rel_type !== 'm.thread' || !isConfirmedMatrixEventId(relation.event_id))
    return undefined;
  return {
    thread: relation.event_id,
    reply: relation.is_falling_back === true || typeof target !== 'string' ? undefined : target,
  };
};

const isMxc = (value: unknown) =>
  typeof value === 'string' && /^mxc:\/\/[^/\s]+\/[^\s]+$/.test(value);
const attachments = new Set(['m.image', 'm.video', 'm.audio', 'm.file']);
const captions = new Set(['m.text', 'm.emote', 'm.notice']);
const rendersAs = (content: Record<string, unknown>, role: SubmissionPart['role']): boolean => {
  const { msgtype, body, url, file } = content;
  if (typeof body !== 'string' || typeof msgtype !== 'string') return false;
  const hasMedia = () => isMxc(file === undefined ? url : readEncryptedFile(file)?.url);
  if (role === 'attachment') {
    return attachments.has(msgtype) && !hasLongTextMetadata(content) && hasMedia();
  }
  return (
    captions.has(msgtype) || (msgtype === 'm.file' && hasMedia() && !!getLongTextSource(content))
  );
};

type Slot = { event: MatrixEvent; id: string; scope: Scope; part: SubmissionPart };
type Candidate = {
  invalid?: boolean;
  total?: number;
  slots: Map<number, Slot>;
  ids: Set<string>;
};
const sameScope = (a: Scope, b: Scope) => a.thread === b.thread && a.reply === b.reply;

const completeGroup = ({
  invalid,
  total,
  slots,
}: Candidate): CompleteAttachmentSend | undefined => {
  if (invalid || slots.size !== total) return undefined;
  const first = slots.get(0);
  if (!first) return undefined;
  const rootChildScope: Scope = { thread: first.id };
  const peers = [...slots.values()].filter((slot) => slot !== first);
  if (
    !peers.every(({ scope }) => sameScope(first.scope, scope)) &&
    (first.scope.thread || !peers.every(({ scope }) => sameScope(rootChildScope, scope)))
  )
    return undefined;
  // The map already has `total` distinct in-range indices, without allocating from `total`.
  const ordered = [...slots.values()].sort((a, b) => a.part.index - b.part.index);
  const last = ordered.at(-1);
  return {
    anchor: first.event,
    caption: last?.part.role === 'caption' ? last.event : undefined,
    members: ordered.map(({ event }) => event),
  };
};

/** Project only complete loaded sets. Neither arrival order nor the backend's `more` is a slot. */
export const planCompleteAttachmentSends = (
  events: readonly MatrixEvent[],
  {
    getContent = (event: MatrixEvent) => event.getContent(),
    isAvailable = () => true,
  }: {
    getContent?: (event: MatrixEvent) => Record<string, unknown>;
    isAvailable?: (event: MatrixEvent) => boolean;
  } = {}
): CompleteAttachmentSend[] => {
  const candidates = new Map<string, Candidate>();
  const redactedIds = new Set<string>();
  for (const event of events) {
    const id = event.getId();
    if (id && event.isRedacted?.()) redactedIds.add(id);
    const original = event.getOriginalContent?.();
    if (!original) continue;
    const marker: unknown = original[SUBMISSION_CONTENT_KEY];
    if (!isRecord(marker) || typeof marker.id !== 'string' || !marker.id) continue;
    const room = event.getRoomId();
    const sender = event.getSender();
    if (!room || !sender) continue;
    const key = JSON.stringify([room, sender, marker.id]);
    const candidate: Candidate = candidates.get(key) ?? { slots: new Map(), ids: new Set() };
    candidates.set(key, candidate);
    if (candidate.invalid) continue;
    const part = readSubmissionPart(marker);
    const scope = relationScope(event, original);
    if (
      !part ||
      !scope ||
      !isConfirmedMatrixEventId(id) ||
      scope.thread === id ||
      event.status != null ||
      event.isRedacted() ||
      event.getType() !== 'm.room.message' ||
      event.isState() ||
      !isAvailable(event) ||
      !rendersAs(original, part.role) ||
      !rendersAs(getContent(event), part.role) ||
      (candidate.total !== undefined && part.total !== candidate.total)
    ) {
      candidate.invalid = true;
      continue;
    }
    const previous = candidate.slots.get(part.index);
    if (previous?.id === id && sameScope(previous.scope, scope) && previous.part.role === part.role)
      continue;
    if (previous || candidate.ids.has(id)) {
      candidate.invalid = true;
      continue;
    }
    candidate.total = part.total;
    candidate.slots.set(part.index, { event, id, scope, part });
    candidate.ids.add(id);
  }
  return [...candidates.values()].flatMap((candidate) => {
    if ([...candidate.ids].some((id) => redactedIds.has(id))) return [];
    const group = completeGroup(candidate);
    return group ? [group] : [];
  });
};
