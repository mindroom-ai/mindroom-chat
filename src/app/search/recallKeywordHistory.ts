import { EventType, MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { recallRawBaseEvidence, recallRawEvidence } from '../event-store/cache/recallEvidence';
import { matchesEnum } from '../lib/matchesEnum';
import { getSameSenderBundledEdit } from '../matrix/editEvent';
import {
  compareReplacementRevision,
  getReplacementRevision,
  type ReplacementRevision,
} from '../matrix/eventRevision';
import { recallTargetKey, type KeywordSource } from '../event-store/cache/keywordEntries';
import { getKnownMindroomAgents, isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { recallTerms } from './recallIndex';
import { recallStamp } from './recallRevisionProof';
import { editTarget } from './recallProjection';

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

type KeywordWire = Pick<KeywordSource, 'stamp' | 'bundle'>;
export type KeywordObservation = {
  id: string;
  wire?: KeywordWire;
  sender?: string;
  owner?: string;
  revision?: ReplacementRevision;
};

export async function observeKeywordSource(
  id: string,
  event: MatrixEvent
): Promise<KeywordObservation> {
  const receipt = await keywordWireReceipt(event);
  const owner = editTarget(event);
  const sender = event.getSender();
  return {
    id,
    wire: receipt && { stamp: receipt.stamp, bundle: receipt.bundle },
    owner,
    sender,
    revision: owner && !event.status ? getReplacementRevision(sender, event.event) : undefined,
  };
}

export function matchesKeywordLive(
  live: KeywordObservation | undefined,
  receipt: KeywordWire | undefined
) {
  if (!live) return true;
  const row = live.wire;
  if (!row || !receipt || row.stamp !== receipt.stamp) return false;
  const comparison = compareReplacementRevision(row.bundle, receipt.bundle);
  return !(comparison > 0 || (comparison === 0 && row.bundle?.stamp !== receipt.bundle?.stamp));
}

export async function coveredKeywordEdits(
  edits: readonly KeywordObservation[],
  receipt: KeywordSource | undefined,
  receipts: ReadonlyMap<string, KeywordSource>,
  readOwner: (owner: string, winner: string) => Promise<Partial<IEvent> | undefined>
) {
  const observed = edits.map(({ wire, ...edit }) => ({ ...edit, stamp: wire?.stamp }));
  const folded = observed.filter(({ id, stamp }) => !stamp || stamp !== receipts.get(id)?.stamp);
  if (!folded.length) return [];
  if (!receipt?.bundle) return undefined;
  const { bundle } = receipt;
  const winners = observed.filter(({ id }) => id === bundle.eventId);
  let winner: KeywordObservation | undefined = winners[0];
  if (winner) {
    if (winners.some(({ stamp }) => stamp !== bundle.stamp)) return undefined;
  } else {
    // An older replacement can arrive after the live winner was retired or never loaded.
    const raw = await readOwner(receipt.id, bundle.eventId);
    const cached = raw && (await keywordWireReceipt(new MatrixEvent(raw)));
    const replacement = raw && getSameSenderBundledEdit(raw);
    if (
      !replacement ||
      !cached ||
      cached.stamp !== receipt.stamp ||
      cached.bundle?.stamp !== bundle.stamp ||
      cached.bundle?.eventId !== bundle.eventId
    )
      return undefined;
    winner = await observeKeywordSource(bundle.eventId, new MatrixEvent(replacement));
  }
  if (!winner?.sender || !winner.revision || winner.owner !== receipt.id) return undefined;
  const { sender } = winner;
  for (const { id, owner, sender: editSender, stamp, revision } of folded) {
    if (
      !stamp ||
      !revision ||
      editSender !== sender ||
      receipts.has(id) ||
      owner !== receipt.id ||
      (id !== bundle.eventId && compareReplacementRevision(revision, bundle) >= 0)
    )
      return undefined;
  }
  return folded.map(({ id }) => id);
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
