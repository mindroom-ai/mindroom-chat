import { EventType, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { recallRawBaseEvidence, recallRawEvidence } from '../event-store/cache/recallEvidence';
import { matchesEnum } from '../lib/matchesEnum';
import { getSameSenderBundledEdit } from '../matrix/editEvent';
import { compareReplacementRevision, getReplacementRevision } from '../matrix/eventRevision';
import { recallTargetKey, type KeywordSource } from '../event-store/cache/keywordEntries';
import { getKnownMindroomAgents, isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { recallTerms } from './recallIndex';
import { recallStamp } from './recallRevisionProof';

// Bump on projection or lexical-format changes, including dependencies whose behavior changes.
const VERSION = 3;
const tokenizer = recallTerms('Áﬁ ＡＢＣ İ １２ مُرَحَّبًا Straße ㄱᅡ 猫の生活 𠀀 😀');
export const keywordSignature = (ignored: Set<string>) =>
  recallStamp([VERSION, tokenizer, [...ignored].sort()]);

export function keywordTrust(mx: MatrixClient, room: Room) {
  const viewer = mx.getUserId();
  const roster = roomBoundRoster(room);
  const ids = new Set([...(getKnownMindroomAgents(viewer) ?? []), ...(roster?.roster ?? [])]);
  // Same-server prefix trust is invariant for this account. Only mutable decisions need receipts.
  return [...ids]
    .filter(
      (id) =>
        !isMindroomAgentUserIdForViewer(id, viewer) && isTrustedMindroomAgent(id, viewer, room)
    )
    .sort();
}

export async function keywordWireReceipt(event: MatrixEvent | undefined) {
  const raw = event?.event;
  const proof = recallRawEvidence(raw);
  if (!proof) return undefined;
  const edit = raw && getSameSenderBundledEdit(raw);
  const revision = getReplacementRevision(raw?.sender, edit);
  const [stamp, bundle] = await Promise.all([
    recallStamp(recallRawBaseEvidence(raw)),
    revision && recallStamp(recallRawBaseEvidence(edit)).then((stamp) => ({ ...revision, stamp })),
  ]);
  return { proof, stamp, bundle };
}

export async function matchesKeywordLive(
  live: MatrixEvent | undefined,
  receipt: KeywordSource | undefined
) {
  if (!live) return true;
  const row = await keywordWireReceipt(live);
  if (!row || row.stamp !== receipt?.stamp) return false;
  const comparison = compareReplacementRevision(row.bundle, receipt.bundle);
  return !(comparison > 0 || (comparison === 0 && row.bundle?.stamp !== receipt.bundle?.stamp));
}

export async function matchesKeywordEdit(
  edit: MatrixEvent,
  receipt: KeywordSource | undefined,
  receipts: ReadonlyMap<string, KeywordSource>
) {
  const id = edit.getId();
  if (!id) return true;
  const stamp = await keywordWireReceipt(edit);
  return (
    !!stamp &&
    (stamp.stamp === receipts.get(id)?.stamp ||
      (receipt?.bundle?.eventId === id && stamp.stamp === receipt.bundle.stamp))
  );
}
export const keywordSummaryStamp = (info?: ThreadSummaryInfo) =>
  info
    ? recallStamp([
        info.eventId,
        info.replacingEventId,
        info.summaryText,
        info.eventTs,
        info.generatedTs,
        !!info.isManual,
      ])
    : Promise.resolve(undefined);
export const possibleKeywordSource = (event: MatrixEvent) =>
  matchesEnum(event.getWireType(), EventType.RoomMessage) ||
  event.isEncrypted() ||
  event.isRedaction();
export const keywordKeys = (room: string, id: string) => [
  recallTargetKey('title', room, id),
  recallTargetKey('message', room, id),
];
