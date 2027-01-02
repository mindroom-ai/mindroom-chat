import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { recordDeepTraceEvent } from '../../diagnostics/deepTrace';
import { getPendingPinnedEventIds } from '../../event-store/threads/threadPinning';
import { abortableDelay } from '../../lib/waitForScheduledWork';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { isSilentRunAuditCandidate } from '../../matrix/protocol/silentScheduleRun';
import { receiptEventsVersion } from '../../matrix/receiptReadTs';
import { getSeenThreadRootIdsAfter } from '../../matrix/seenThreadRoots';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import { areCrossRoomThreadIndexEntriesEquivalent } from '../cross-room/crossRoomThreadIndex';
import { canTrackSignals, getThreadSignalChangeReader } from '../cross-room/threadSignalsReader';
import { getPendingThreadTagsVersion } from '../tags/threadTagPending';
import { scanStandaloneThreadEntries, type StandaloneRoomEntries } from './standaloneThreadEntries';

// The check behind a returning list waits for its slide, then works in slices.
const RECHECK_DELAY_MS = 1000;
const RECHECK_SLICE_MS = 6;

type KeptRows = { rows: StandaloneRoomEntries; evidence: readonly unknown[] | undefined };
/** What was read of each room. The rows last as long as the session's room, not as a screen. */
const keptRows = new WeakMap<Room, KeptRows>();

/**
 * What moves when something a row shows may have changed. An input of the scan that is missing here
 * shows late, when `recheckStandaloneRows` reads every room again behind the list. That is no
 * option for deleted or edited words, so each message's content object is compared as well.
 */
const readEvidence = (mx: MatrixClient, room: Room, userId: string) => {
  if (!canTrackSignals(mx)) return undefined;
  const live = room.getLiveTimeline?.();
  const events = live?.getEvents?.() ?? [];
  return [
    userId,
    // Messages, decryption, edits, local echoes, redactions, own receipts and members.
    getThreadSignalChangeReader(mx)(room.roomId),
    // What this device changed without a room event: roots taken for read, unsent tags and pins.
    getSeenThreadRootIdsAfter(userId, room.roomId, -Infinity).join(),
    getPendingThreadTagsVersion(room),
    getPendingPinnedEventIds(room)?.join(),
    getAgentTrustVersion(room.roomId),
    room.redactionVersion,
    room.redactedBundledEdits?.size,
    receiptEventsVersion(room),
    live,
    events.length,
    // Any state: tags, schedules, runs, jobs, pins and power levels.
    room.currentState,
    room.currentState?.getLastModifiedTime?.(),
    // The same set while the same threads run. The clock and a replayed sync end runs too.
    roomActiveRuns(room).threads,
    room.name,
    // A new object after an edit, a decryption or a redaction, also where no event tells of it.
    ...events.map((event) => event.getContent?.()),
  ];
};

const readRows = (
  mx: MatrixClient,
  room: Room,
  userId: string,
  onRoot?: (root: MatrixEvent) => void
) => {
  // Taken first, so a change during the scan is seen by the next comparison.
  const evidence = readEvidence(mx, room, userId);
  const rows = scanStandaloneThreadEntries(room, userId, onRoot);
  const before = keptRows.get(room)?.rows;
  rows.entries = rows.entries.map((entry, i) => {
    const old = before?.entries[i];
    return old && areCrossRoomThreadIndexEntriesEquivalent(old, entry) ? old : entry;
  });
  const same =
    before?.entries.length === rows.entries.length &&
    before.nextScheduleExpiryTs === rows.nextScheduleExpiryTs &&
    before.entries.every((entry, i) => entry === rows.entries[i]);
  const kept = same ? before : rows;
  keptRows.set(room, { rows: kept, evidence });
  return kept;
};

/** Reads the room again. Rows that show the same stay the same objects. */
export const scanStandaloneRows = (mx: MatrixClient, room: Room, userId: string) =>
  readRows(mx, room, userId, (event) => {
    // Only try loaded standalone roots once. The SDK owns retries when keys arrive, and
    // the Decrypted listener rescans without using the marker as a visibility rule.
    if (
      isSilentRunAuditCandidate(event.event) &&
      event.shouldAttemptDecryption?.() &&
      room.client?.getCrypto?.()
    ) {
      void room.client.decryptEventIfNeeded?.(event).catch(() => undefined);
    }
  });

/** The rows of every room that some list has read. */
export const keptStandaloneRows = (rooms: readonly Room[]) => {
  const rows = new Map<string, StandaloneRoomEntries>();
  rooms.forEach((room) => {
    const kept = keptRows.get(room);
    if (kept) rows.set(room.roomId, kept.rows);
  });
  return rows;
};

const looksCurrent = (mx: MatrixClient, room: Room, userId: string, kept: KeptRows) =>
  !!kept.evidence &&
  (kept.rows.nextScheduleExpiryTs ?? Infinity) > Date.now() &&
  !!readEvidence(mx, room, userId)?.every((value, i) => Object.is(value, kept.evidence?.[i]));

/** Reads the rooms that changed or expired since some list read them. */
export const catchUpStandaloneRows = (mx: MatrixClient, rooms: readonly Room[], userId: string) =>
  rooms.forEach((room) => {
    const kept = keptRows.get(room);
    if (kept && !looksCurrent(mx, room, userId, kept)) readRows(mx, room, userId);
  });

/**
 * The full scan that used to come before a returning list, now behind it: reads the rooms again in
 * slices, and not while someone scrolls or touches.
 */
export const recheckStandaloneRows = async (
  mx: MatrixClient,
  rooms: readonly Room[],
  userId: string,
  signal: AbortSignal,
  onDone: () => void
) => {
  const waiting = rooms.filter((room) => keptRows.has(room));
  if (!(await abortableDelay(RECHECK_DELAY_MS, signal))) return;
  let sliceEnd = 0;
  let missed = 0;
  for (const room of waiting) {
    if (performance.now() >= sliceEnd) {
      // eslint-disable-next-line no-await-in-loop
      await abortableDelay(0, signal).then(() =>
        waitForInteractionIdle(signal, isBackgroundInteractionBusy)
      );
      sliceEnd = performance.now() + RECHECK_SLICE_MS;
    }
    if (signal.aborted) return;
    const kept = keptRows.get(room)!;
    const trusted = looksCurrent(mx, room, userId, kept);
    if (scanStandaloneRows(mx, room, userId) !== kept.rows && trusted) missed += 1;
  }
  // The evidence lacks something if this shows up often.
  if (missed) recordDeepTraceEvent('all_threads.rows_corrected', { rooms: missed });
  onDone();
};
