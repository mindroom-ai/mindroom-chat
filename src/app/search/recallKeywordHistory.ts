import { EventType, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  getKeywordRoom,
  KEYWORD_BY_KEY,
  KEYWORD_BY_TIME,
  keywordRead,
  type KeywordDoc,
  type KeywordEntry,
} from '../event-store/cache/keywordAccess';
import { KEYWORD_DOCS, KEYWORD_STATE } from '../event-store/cache/keywordAccess';
import { transactionComplete } from '../event-store/cache/keywordAccess';
import { recallRawBaseEvidence, recallRawEvidence } from '../event-store/cache/keywordAccess';
import { matchesEnum } from '../lib/matchesEnum';
import { getSameSenderBundledEdit } from '../matrix/editEvent';
import { compareReplacementRevision, getReplacementRevision } from '../matrix/eventRevision';
import type { KeywordSource } from '../event-store/cache/keywordAccess';
import { getKnownMindroomAgents, isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { roomBoundRoster } from '../matrix/protocol/roomAgentTrust';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { recallTerms } from './recallIndex';
import { recallStamp } from './recallRevisionProof';
import { recallTargetKey } from './recallSources';

// Bump on projection or lexical-format changes, including dependencies whose behavior changes.
const VERSION = 2;
const tokenizer = recallTerms('Áﬁ ＡＢＣ İ １２ مُرَحَّبًا Straße ㄱᅡ 猫の生活 𠀀 😀');
export function keywordSignature(mx: MatrixClient, room: Room, ignored: Set<string>) {
  const viewer = mx.getUserId();
  const roster = roomBoundRoster(room);
  const ids = new Set([...(getKnownMindroomAgents(viewer) ?? []), ...(roster?.roster ?? [])]);
  const trusted = [...ids].filter((id) => isTrustedMindroomAgent(id, viewer, room)).sort();
  return recallStamp([VERSION, tokenizer, [...ignored].sort(), trusted]);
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

export async function matchesKeywordSource(
  live: MatrixEvent | undefined,
  edit: MatrixEvent | undefined,
  receipt: KeywordSource | undefined,
  receipts: ReadonlyMap<string, KeywordSource>
) {
  if (live) {
    const row = await keywordWireReceipt(live);
    if (!row || row.stamp !== receipt?.stamp) return false;
    const comparison = compareReplacementRevision(row.bundle, receipt.bundle);
    if (comparison > 0 || (comparison === 0 && row.bundle?.stamp !== receipt.bundle?.stamp))
      return false;
  }
  const id = edit?.getId();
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

export async function hydrateKeywordWinners(
  db: IDBDatabase,
  rooms: ReadonlyMap<string, string>,
  keys: string[],
  getMemory: (key: string) => KeywordEntry | undefined,
  context: boolean
) {
  const txn = db.transaction([KEYWORD_DOCS, KEYWORD_STATE]);
  const done = transactionComplete(txn);
  void done.catch(() => undefined);
  const docs = txn.objectStore(KEYWORD_DOCS).index(KEYWORD_BY_KEY);
  const checked = new Map<string, Promise<boolean>>();
  const read = async (key: string) => {
    const memory = getMemory(key);
    if (memory) return memory;
    const [, room] = JSON.parse(key) as [string, string];
    const epoch = rooms.get(room);
    if (!epoch) return undefined;
    let valid = checked.get(room);
    if (!valid) {
      valid = getKeywordRoom(txn, room).then((state) => state?.epoch === epoch);
      checked.set(room, valid);
    }
    return (await valid) ? (await keywordRead<KeywordDoc>(docs, [room, key]))?.entry : undefined;
  };
  const out = new Map<string, KeywordEntry>();
  const add = async (keys: Iterable<string>) => {
    await Promise.all(
      [...keys].map(async (key) => {
        const entry = await read(key);
        if (entry) out.set(key, entry);
      })
    );
  };
  await add(keys.slice(0, 100));
  if (context) {
    const roots = new Set<string>();
    for (const { kind, roomId, threadRootId, eventId } of out.values())
      if (kind === 'message') {
        const root = threadRootId ?? eventId;
        roots.add(recallTargetKey('title', roomId, root));
        if (root !== eventId) roots.add(recallTargetKey('message', roomId, root));
      }
    await add([...roots].filter((key) => !out.has(key)));
  }
  await done;
  return out;
}

/** Newest candidates are consumed in small pages; a cache entry is not provider consent. */
export type KeywordTimeCursor = [number, string, number];
export async function newestKeywordEntries(
  db: IDBDatabase,
  rooms: ReadonlyMap<string, string>,
  limit: number,
  before?: KeywordTimeCursor
) {
  const txn = db.transaction([KEYWORD_DOCS, KEYWORD_STATE]);
  const done = transactionComplete(txn);
  void done.catch(() => undefined);
  const index = txn.objectStore(KEYWORD_DOCS).index(KEYWORD_BY_TIME);
  const entries: KeywordEntry[] = [];
  let next: KeywordTimeCursor | undefined;
  const request = index.openCursor(
    before ? IDBKeyRange.upperBound(before, true) : undefined,
    'prev'
  );
  const valid = new Map<string, boolean>();
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    const key = cursor.key as KeywordTimeCursor;
    const room = key[1];
    const expected = rooms.get(room);
    const accept = (allowed: boolean) => {
      if (allowed) entries.push((cursor.value as KeywordDoc).entry);
      if (entries.length >= limit) next = key;
      else cursor.continue();
    };
    if (!expected) return cursor.continue();
    const known = valid.get(room);
    if (known !== undefined) return accept(known);
    const state = txn.objectStore(KEYWORD_STATE).get(room);
    state.onsuccess = () => {
      const allowed = (state.result as { epoch?: string } | undefined)?.epoch === expected;
      valid.set(room, allowed);
      accept(allowed);
    };
  };
  await done;
  return { entries, next };
}
