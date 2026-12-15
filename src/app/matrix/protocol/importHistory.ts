import type { MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isEventId, isUserId } from '../../lib/matrixIds';
import { readRoomCreators } from './roomCreators';

export const IMPORT_HISTORY_EVENT = 'io.mindroom.import_history';
const MAX_CONTENT_BYTES = 60_000;

export type HistoricalPin = {
  id: string;
  at: number;
  actor: string | null;
  target: string;
  after: string;
};

type ImportHistory = {
  creators: ReadonlySet<string>;
  pins: HistoricalPin[];
  pin_batches: ReadonlySet<string>;
  setup: ReadonlySet<string>;
};

const readPin = (pin: unknown): HistoricalPin | undefined => {
  if (!isRecord(pin)) return undefined;
  const { id, at, actor, target, after } = pin;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    Math.abs(at) > 8.64e15 ||
    (actor !== null && (typeof actor !== 'string' || !isUserId(actor))) ||
    !isEventId(target) ||
    !isEventId(after)
  )
    return undefined;
  return { id, at, actor, target, after };
};

/** A reference-only snapshot, accepted only from a creator of this room. */
export const readImportHistory = (
  roomId: string,
  event: MatrixEvent | undefined,
  create: MatrixEvent | undefined
): ImportHistory | undefined => {
  if (
    !event ||
    event.getRoomId() !== roomId ||
    event.getType() !== IMPORT_HISTORY_EVENT ||
    event.getStateKey() !== '' ||
    event.isRedacted() ||
    !create ||
    create.getRoomId() !== roomId ||
    create.getType() !== 'm.room.create' ||
    create.getStateKey() !== ''
  )
    return undefined;
  const creator = create.getSender();
  const creators = readRoomCreators(create.getWireContent(), creator);
  if (creator) creators.add(creator);
  const sender = event.getSender();
  if (!sender || !creators.has(sender)) return undefined;

  const wire = event.getWireContent();
  const { version, pins, pin_batches: batches, setup } = wire;
  if (
    version !== 1 ||
    !Array.isArray(pins) ||
    !Array.isArray(batches) ||
    !Array.isArray(setup) ||
    !batches.every(isEventId) ||
    !setup.every(isEventId)
  )
    return undefined;
  if (new TextEncoder().encode(JSON.stringify(wire)).length > MAX_CONTENT_BYTES) return undefined;
  const notes: HistoricalPin[] = [];
  const ids = new Set<string>();
  for (const entry of pins) {
    const pin = readPin(entry);
    if (!pin || ids.has(pin.id)) return undefined;
    ids.add(pin.id);
    notes.push(pin);
  }
  return { creators, pins: notes, pin_batches: new Set(batches), setup: new Set(setup) };
};

/** Even an exact reference cannot hide an event of the wrong kind. */
export const isImportSetup = (
  roomId: string,
  event: MatrixEvent,
  history: ImportHistory
): boolean => {
  const id = event.getId();
  if (!id || !history.setup.has(id) || event.getRoomId() !== roomId || event.isRedacted())
    return false;
  const key = event.getStateKey();
  const { replaces_state: replaces, prev_content: prev } = event.getUnsigned();
  const before = event.getPrevContent();
  switch (event.getType()) {
    case 'm.room.name':
    case 'm.room.avatar':
    case 'm.room.topic':
      return (
        key === '' &&
        replaces === undefined &&
        (prev === undefined || (isRecord(prev) && !Object.keys(prev).length))
      );
    case 'm.room.member': {
      if (!isUserId(key)) return false;
      const self = event.getSender() === key;
      const initial = before.membership === undefined && replaces === undefined;
      const followsSetup = typeof replaces === 'string' && history.setup.has(replaces);
      switch (event.getContent().membership) {
        case 'invite':
          return !self && initial;
        case 'join':
          return self && (initial || (before.membership === 'invite' && followsSetup));
        case 'leave':
          return self && before.membership === 'join' && followsSetup;
        default:
          return false;
      }
    }
    default:
      return false;
  }
};
