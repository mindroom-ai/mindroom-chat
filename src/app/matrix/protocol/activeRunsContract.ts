import {
  ClientEvent,
  SyncState,
  type ClientEventHandlerMap,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isClientClosed, onClientClose } from '../client/closeClient';
import { agentRoomState } from './agentRoomState';

/**
 * Per-agent room state listing threads (or room timeline when `thread_id` is `null`) with active
 * reply runs. Enabled in encrypted rooms too (opaque IDs only; the homeserver can correlate agent,
 * thread, and run duration).
 */
export const MINDROOM_ACTIVE_RUNS_EVENT = 'io.mindroom.active_runs';

export type ActiveRun = { agentId: string; threadId: string | null };
export type RoomActiveRuns = { runs: ActiveRun[]; threads: ReadonlySet<string> };
export type ActiveRunsSnapshot = RoomActiveRuns & { nextExpiryTs: number | undefined };

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Single-timer controller that arms a wake-up at `nextExpiryTs` without rescheduling when unchanged. */
export const createExpiryTimer = (onExpire: () => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let armedExpiry: number | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = armedExpiry = undefined;
  };
  const arm = (nextExpiryTs: number | undefined) => {
    if (nextExpiryTs === armedExpiry && (nextExpiryTs === undefined || timer !== undefined)) return;
    clearTimeout(timer);
    armedExpiry = nextExpiryTs;
    timer =
      nextExpiryTs === undefined
        ? undefined
        : setTimeout(
            () => {
              timer = armedExpiry = undefined;
              onExpire();
            },
            Math.max(0, Math.min(nextExpiryTs - Date.now(), MAX_TIMEOUT_MS))
          );
  };
  return { arm, clear };
};

const EMPTY_SNAPSHOT: ActiveRunsSnapshot = {
  runs: [],
  threads: new Set(),
  nextExpiryTs: undefined,
};

// An error can replace the SDK's sync data before the first live response. Remember the
// cached replay until the server answers, independently of which views have mounted.
type ReplayGate = { replaying: boolean; listeners: Set<() => void> };
const replayGates = new WeakMap<MatrixClient, ReplayGate | null>();
export const isReplayingActiveRuns = (client?: MatrixClient): boolean => {
  if (!client) return false;
  const gate = replayGates.get(client);
  return gate !== null && (gate?.replaying || client.getSyncStateData?.()?.fromCache === true);
};

/** Observe replay before any view mounts, until the client first reaches live sync or closes. */
export const observeActiveRunsSync = (client: MatrixClient): void => {
  if (isClientClosed(client) || replayGates.has(client)) return;
  const gate: ReplayGate = { replaying: isReplayingActiveRuns(client), listeners: new Set() };
  let stopOnClose = () => {};
  const stop = () => {
    client.removeListener(ClientEvent.Sync, onSync);
    stopOnClose();
  };
  const onSync: ClientEventHandlerMap[ClientEvent.Sync] = (state, _previous, data) => {
    if (replayGates.get(client) !== gate) return;
    if (data?.fromCache) {
      gate.replaying = true;
      return;
    }
    if (state !== SyncState.Prepared && state !== SyncState.Syncing) return;
    replayGates.set(client, null);
    stop();
    if (gate.replaying) gate.listeners.forEach((notify) => notify());
    gate.listeners.clear();
  };
  replayGates.set(client, gate);
  client.on(ClientEvent.Sync, onSync);
  stopOnClose = onClientClose(client, () => {
    replayGates.delete(client);
    stop();
    gate.listeners.clear();
  });
};

/** Wake readers after cache replay, even if they attached before it or no run state is repeated. */
export const onActiveRunsLive = (client: MatrixClient, listener: () => void): (() => void) => {
  const replaying = isReplayingActiveRuns(client);
  if (replaying) observeActiveRunsSync(client);
  const gate = replayGates.get(client);
  if (!gate) return () => {};
  gate.replaying ||= replaying;
  gate.listeners.add(listener);
  return () => gate.listeners.delete(listener);
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && Array.from(a).every((id) => b.has(id));
const sameRuns = (a: readonly ActiveRun[], b: readonly ActiveRun[]) =>
  a.length === b.length &&
  a.every((r, i) => r.agentId === b[i]?.agentId && r.threadId === b[i]?.threadId);

/** Parse one vetted agent state event, or `undefined` when malformed or expired at `now`. */
export const parseActiveRunsStateEvent = (
  event: MatrixEvent,
  now: number
): { runs: ActiveRun[]; expiresAt: number } | undefined => {
  const agentId = event.getStateKey();
  const content = event.getContent();
  const ts = event.getTs();
  if (
    !agentId ||
    !isRecord(content) ||
    content.version !== 1 ||
    typeof content.updated_at !== 'number' ||
    !Number.isFinite(content.updated_at) ||
    !Array.isArray(content.threads) ||
    !Number.isFinite(ts) ||
    ts <= 0
  )
    return undefined;
  const rawTtl = content.ttl_ms;
  if (rawTtl !== undefined && (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl)))
    return undefined;
  const ttlMs = rawTtl === undefined ? 180_000 : Math.min(600_000, Math.max(30_000, rawTtl));
  const expiresAt = ts + ttlMs;
  // Compares local clock to origin_server_ts; bounded clock skew shifts expiry by the skew.
  if (now > expiresAt) return undefined;
  const seen = new Set<string | null>();
  const runs: ActiveRun[] = [];
  for (const entry of content.threads) {
    if (!isRecord(entry)) continue;
    const { thread_id: threadId } = entry;
    if (threadId !== null && (typeof threadId !== 'string' || !threadId)) continue;
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    runs.push({ agentId, threadId });
  }
  return { runs, expiresAt };
};

/** Fresh active runs across vetted agent state events at `now`, with earliest expiry wake time. */
export const selectActiveRuns = (events: MatrixEvent[], now = Date.now()): ActiveRunsSnapshot => {
  const runs: ActiveRun[] = [];
  const threads = new Set<string>();
  let nextExpiryTs: number | undefined;
  for (const event of events) {
    const parsed = parseActiveRunsStateEvent(event, now);
    if (!parsed || parsed.runs.length === 0) continue;
    parsed.runs.forEach((run) => {
      runs.push(run);
      if (run.threadId !== null) threads.add(run.threadId);
    });
    const wakeAt = parsed.expiresAt + 1;
    if (nextExpiryTs === undefined || wakeAt < nextExpiryTs) nextExpiryTs = wakeAt;
  }
  return runs.length === 0 ? EMPTY_SNAPSHOT : { runs, threads, nextExpiryTs };
};

const cache = new WeakMap<
  Room,
  { events: MatrixEvent[]; contents: unknown[]; validFrom: number; snapshot: ActiveRunsSnapshot }
>();

/** Active-runs state events from agents in `room` (`agentRoomState`), excluding redacted ones. */
const activeRunsRoomState = (room: Room, cacheTrustBinding = true): MatrixEvent[] =>
  agentRoomState(room, MINDROOM_ACTIVE_RUNS_EVENT, {
    useRoomAwareTrust: true,
    cacheTrustBinding,
  }).filter((event) => !event.isRedacted?.());

let pinnedActiveRunsRoom: Room | null = null;
let pinnedActiveRunsSnapshot: ActiveRunsSnapshot | undefined;

/**
 * Reuses one `roomActiveRuns(room)` snapshot across a synchronous batch (e.g. building all thread
 * records of a room) without bypassing callers or mocks of `getThreadStreamingState`.
 */
export const withRoomActiveRunsSnapshot = <T>(room: Room, fn: () => T): T => {
  if (!room.currentState?.getStateEvents) return fn();
  const prevRoom = pinnedActiveRunsRoom;
  const prevSnapshot = pinnedActiveRunsSnapshot;
  pinnedActiveRunsRoom = room;
  pinnedActiveRunsSnapshot = undefined;
  try {
    return fn();
  } finally {
    pinnedActiveRunsRoom = prevRoom;
    pinnedActiveRunsSnapshot = prevSnapshot;
  }
};

/** Raw per-room state for comparing successive SDK events, including during sync replay. */
function readActiveRuns(room: Room, now?: number): ActiveRunsSnapshot;
function readActiveRuns(room: Room, now: number, peek: true): ActiveRunsSnapshot | undefined;
function readActiveRuns(room: Room, now?: number, peek = false): ActiveRunsSnapshot | undefined {
  const isPinned = now === undefined && room === pinnedActiveRunsRoom;
  if (isPinned && pinnedActiveRunsSnapshot) return pinnedActiveRunsSnapshot;
  const effectiveNow = now ?? Date.now();
  const events = activeRunsRoomState(room, !peek);
  const contents = events.map((e) => e.getContent());
  const prev = cache.get(room);
  if (
    prev &&
    effectiveNow >= prev.validFrom &&
    (prev.snapshot.nextExpiryTs === undefined || effectiveNow < prev.snapshot.nextExpiryTs) &&
    prev.events.length === events.length &&
    events.every((e, i) => e === prev.events[i] && contents[i] === prev.contents[i])
  ) {
    if (isPinned) pinnedActiveRunsSnapshot = prev.snapshot;
    return prev.snapshot;
  }
  if (peek) return undefined;
  const next = selectActiveRuns(events, effectiveNow);
  const sameThreads = !!prev && sameSet(prev.snapshot.threads, next.threads);
  const sameRunList = sameThreads && sameRuns(prev.snapshot.runs, next.runs);
  const snapshot =
    sameRunList && prev.snapshot.nextExpiryTs === next.nextExpiryTs
      ? prev.snapshot
      : sameThreads
        ? {
            runs: sameRunList ? prev.snapshot.runs : next.runs,
            threads: prev.snapshot.threads,
            nextExpiryTs: next.nextExpiryTs,
          }
        : next;
  cache.set(room, { events, contents, validFrom: effectiveNow, snapshot });
  if (isPinned) pinnedActiveRunsSnapshot = snapshot;
  return snapshot;
}

export const readActiveRunsState = (room: Room, now?: number): ActiveRunsSnapshot =>
  readActiveRuns(room, now);

/** Active runs for display. Cached state alone cannot confirm that a run is still going. */
export const roomActiveRuns = (room: Room | null, now?: number): ActiveRunsSnapshot =>
  room && !isReplayingActiveRuns(room.client) ? readActiveRuns(room, now) : EMPTY_SNAPSHOT;

/** Render validation cannot populate or advance the producer cache. */
export const peekRoomActiveRuns = (room: Room, now: number) =>
  isReplayingActiveRuns(room.client) ? EMPTY_SNAPSHOT : readActiveRuns(room, now, true);
