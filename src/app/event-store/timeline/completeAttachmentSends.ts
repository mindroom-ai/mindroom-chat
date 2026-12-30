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

export type CompleteAttachmentSend = {
  anchor: MatrixEvent;
  /** A related send uses its original text as both the anchor and caption. */
  caption: MatrixEvent | undefined;
  /** Anchor first, followed by the other members in display order. */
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

export const isPossibleNativeAttachmentCaption = (
  original: Record<string, unknown>,
  latest: Record<string, unknown>
) =>
  readSubmissionPart(original[SUBMISSION_CONTENT_KEY])?.role === 'caption' &&
  rendersAs(original, 'caption') &&
  rendersAs(latest, 'caption');

/** Read an external identity from the original content, never from a replacement. */
export const relatedAttachmentIdentity = (
  event: MatrixEvent,
  keys: readonly string[],
  original = event.getOriginalContent?.()
) => {
  if (!original || Object.hasOwn(original, SUBMISSION_CONTENT_KEY)) return undefined;
  const ts = event.event.origin_server_ts;
  const sender = event.getSender();
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0 || !sender) return undefined;
  for (const key of keys) {
    const value: unknown = original[key];
    if (Object.hasOwn(original, key) && typeof value === 'string' && value.trim()) {
      return { sender, ts, key, value };
    }
  }
  return undefined;
};

type RelatedMember = { event: MatrixEvent; id: string; scope: Scope };
type RelatedBucket = { anchorIds: Set<string | undefined>; members: Map<string, RelatedMember> };

const completeRelatedGroup = (
  { anchorIds, members }: RelatedBucket,
  invalidIds: ReadonlySet<string>,
  redactedIds: ReadonlySet<string>
): CompleteAttachmentSend | undefined => {
  if (anchorIds.size !== 1) return undefined;
  const anchor = members.get([...anchorIds][0] ?? '');
  const eligible = ({ id }: RelatedMember) => !invalidIds.has(id) && !redactedIds.has(id);
  if (!anchor || !eligible(anchor)) return undefined;
  const files = [...members.values()].filter(
    (file) =>
      file !== anchor &&
      eligible(file) &&
      (file.scope.reply === undefined || file.scope.reply === anchor.scope.reply) &&
      anchor.scope.reply !== file.id
  );
  return files.length
    ? {
        anchor: anchor.event,
        caption: anchor.event,
        members: [anchor.event, ...files.map((f) => f.event)],
      }
    : undefined;
};

type Slot = { event: MatrixEvent; id: string; scope: Scope; part: SubmissionPart };
type Candidate = {
  invalid?: boolean;
  total?: number;
  slots: Map<number, Slot>;
  ids: Set<string>;
};
const sameScope = (a: Scope, b: Scope) => a.thread === b.thread && a.reply === b.reply;
const isSentMessage = (event: MatrixEvent) =>
  event.status == null &&
  !event.isRedacted() &&
  event.getType() === 'm.room.message' &&
  !event.isState();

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
    relatedContentKeys = [],
  }: {
    getContent?: (event: MatrixEvent) => Record<string, unknown>;
    isAvailable?: (event: MatrixEvent) => boolean;
    relatedContentKeys?: readonly string[];
  } = {}
): CompleteAttachmentSend[] => {
  const candidates = new Map<string, Candidate>();
  const redactedIds = new Set<string>();
  const related = relatedContentKeys.length && {
    buckets: new Map<string, RelatedBucket>(),
    copies: new Map<string, string>(),
    invalidIds: new Set<string>(),
  };
  for (const event of events) {
    const id = event.getId();
    if (id && event.isRedacted?.()) redactedIds.add(id);
    const original = event.getOriginalContent?.();
    if (!original) continue;
    if (!Object.hasOwn(original, SUBMISSION_CONTENT_KEY)) {
      if (!related) continue;
      const identity = relatedAttachmentIdentity(event, relatedContentKeys, original);
      const room = event.getRoomId();
      if (!identity || !room) continue;
      const scope = relationScope(event, original);
      const { sender, ts, key, value } = identity;
      const bucketKey = JSON.stringify([room, sender, ts, key, value, scope?.thread ?? '']);
      const text = original.msgtype === 'm.text';
      const role = text ? 'text' : rendersAs(original, 'attachment') ? 'file' : undefined;
      const confirmed = isConfirmedMatrixEventId(id);
      if (confirmed) {
        const signature = JSON.stringify([bucketKey, scope, role]);
        const previous = related.copies.get(id);
        if (previous !== undefined && previous !== signature) related.invalidIds.add(id);
        related.copies.set(id, signature);
      }
      if (!scope) continue;
      const bucket = related.buckets.get(bucketKey) ?? { anchorIds: new Set(), members: new Map() };
      related.buckets.set(bucketKey, bucket);
      if (text) bucket.anchorIds.add(id);
      if (
        !confirmed ||
        !role ||
        scope.thread === id ||
        !isSentMessage(event) ||
        !isAvailable(event)
      )
        continue;
      const latest = getContent(event);
      if (
        text
          ? typeof original.body === 'string' &&
            (latest.msgtype === 'm.text' || latest.msgtype === 'm.file') &&
            rendersAs(latest, 'caption')
          : rendersAs(latest, 'attachment')
      ) {
        if (!bucket.members.has(id)) bucket.members.set(id, { event, id, scope });
      } else {
        // A stale SDK copy must not hide another copy that no longer renders in this role.
        related.invalidIds.add(id);
      }
      continue;
    }
    // A native marker, even an unreadable one, cannot contribute to an external send.
    if (related && id) related.invalidIds.add(id);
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
      !isSentMessage(event) ||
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
  const groups = [...candidates.values()].flatMap((candidate) => {
    if ([...candidate.ids].some((id) => redactedIds.has(id))) return [];
    const group = completeGroup(candidate);
    return group ? [group] : [];
  });
  if (related) {
    for (const bucket of related.buckets.values()) {
      const group = completeRelatedGroup(bucket, related.invalidIds, redactedIds);
      if (group) groups.push(group);
    }
  }
  return groups;
};
