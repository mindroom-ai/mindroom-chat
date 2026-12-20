import { isRecord } from '../../lib/isRecord';
import { stringifyJsonSnapshot } from '../../lib/jsonSnapshot';
import { snapshotEventSource } from '../../matrix/protocol/eventSourceSnapshot';
import type { MatrixEvent } from 'matrix-js-sdk';

export type EventSourceDocKind =
  'event' | 'original' | 'latestEdit' | 'decrypted' | 'decryptionError' | 'encrypted';

export type EventSourceDoc = { kind: EventSourceDocKind; data: unknown; rawJson: string };
export type EventSourceBundle = {
  docs: [EventSourceDoc, ...EventSourceDoc[]];
  rawAll: string;
  isEdited: boolean;
  isEncrypted: boolean;
};
export type EventSummary = { eventId?: string; type?: string; sender?: string; timestamp?: number };

export const MIN_TIMESTAMP_MS = 1e12;
export const MAX_TIMESTAMP_MS = 1e14;

export const isValidTimestampMs = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= MIN_TIMESTAMP_MS &&
  value <= MAX_TIMESTAMP_MS;

const nullProto = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;
const makeDoc = (kind: EventSourceDocKind, raw: unknown): EventSourceDoc => {
  const data = snapshotEventSource(raw);
  return { kind, data, rawJson: stringifyJsonSnapshot(data) };
};

const readEffective = (mEvent: MatrixEvent): unknown => {
  try {
    return mEvent.getEffectiveEvent?.();
  } catch {
    return undefined;
  }
};

const ENCRYPTION_WIRE_KEYS = new Set([
  'algorithm',
  'ciphertext',
  'device_id',
  'sender_key',
  'session_id',
]);

/** Restore pre-edit content using only detached event snapshots. */
const restoreOriginalContent = (mEvent: MatrixEvent, effective: unknown, wire: unknown) => {
  if (!isRecord(effective) || typeof mEvent.getOriginalContent !== 'function') return;
  const original = snapshotEventSource(mEvent.getOriginalContent());
  const content = isRecord(original) ? original : nullProto();
  if (isRecord(wire) && isRecord(wire.content)) {
    for (const [key, value] of Object.entries(wire.content)) {
      if (!ENCRYPTION_WIRE_KEYS.has(key) && content[key] === undefined) content[key] = value;
    }
  }
  effective.content = content;
};

/** Extracts structured source documents and `rawAll` (preserving `{ encrypted, decrypted }` parity). */
export const buildEventSourceBundle = (mEvent: MatrixEvent): EventSourceBundle => {
  const edit = mEvent.replacingEvent?.() ?? undefined;
  const editDoc = edit
    ? makeDoc('latestEdit', edit.isEncrypted() ? (readEffective(edit) ?? edit.event) : edit.event)
    : undefined;
  const editDocs = editDoc ? [editDoc] : [];
  const withEditRaw = (base: string) => (editDoc ? `${base}\n\n${editDoc.rawJson}` : base);

  if (!mEvent.isEncrypted()) {
    const wireDoc = makeDoc(editDoc ? 'original' : 'event', mEvent.event);
    return {
      docs: [wireDoc, ...editDocs],
      rawAll: withEditRaw(wireDoc.rawJson),
      isEdited: Boolean(editDoc),
      isEncrypted: false,
    };
  }

  const failed = Boolean(mEvent.isDecryptionFailure?.());
  const encryptedDoc = makeDoc('encrypted', mEvent.event);
  const effectiveData = snapshotEventSource(readEffective(mEvent));
  if (edit) restoreOriginalContent(mEvent, effectiveData, encryptedDoc.data);
  const effectiveRaw = stringifyJsonSnapshot(effectiveData);
  const differs = effectiveData !== undefined && effectiveRaw !== encryptedDoc.rawJson;
  const hasClear =
    !failed &&
    differs &&
    (typeof mEvent.getClearContent !== 'function' || Boolean(mEvent.getClearContent()));
  const rawAll = withEditRaw(
    stringifyJsonSnapshot(
      Object.assign(nullProto(), { encrypted: encryptedDoc.data, decrypted: effectiveData })
    )
  );

  let docs: [EventSourceDoc, ...EventSourceDoc[]] = [encryptedDoc, ...editDocs];
  if (hasClear) {
    docs = [
      { kind: editDoc ? 'original' : 'decrypted', data: effectiveData, rawJson: effectiveRaw },
      ...editDocs,
      encryptedDoc,
    ];
  } else if (failed && differs) {
    docs = [
      { kind: 'decryptionError', data: effectiveData, rawJson: effectiveRaw },
      encryptedDoc,
      ...editDocs,
    ];
  }
  return { docs, rawAll, isEdited: Boolean(editDoc), isEncrypted: true };
};

export const extractEventSummary = (data: unknown): EventSummary => {
  if (!isRecord(data)) return {};
  const str = (key: string) => {
    const v = Object.hasOwn(data, key) ? data[key] : undefined;
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  };
  const ts = Object.hasOwn(data, 'origin_server_ts') ? data.origin_server_ts : undefined;
  return {
    eventId: str('event_id'),
    type: str('type'),
    sender: str('sender'),
    timestamp: typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : undefined,
  };
};
