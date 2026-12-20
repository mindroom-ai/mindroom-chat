import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import {
  readRecallVectorBlock,
  writeRecallVectors,
  type CachedRecallVector,
} from '../event-store/cache/eventRepository';
import {
  normalizeRecallQuery,
  quantizeRecallVector,
  type RecallRank,
  type RecallVectorPart,
} from './recallIndex';
import type { RecallEntry, RecallHistory } from './recallHistory';
import {
  RecallProviderError,
  type RecallProvider,
  type RecallProviderState,
} from './recallProvider';
import { splitRecallText } from './recallSources';

const rowKey = (key: string, start: number) => JSON.stringify([key, start]);
const parseRowKey = (key: string) => JSON.parse(key) as [string, number];
const DELAY = 700; // One background batch at a time, with separate capacity for a settled query.
const metered = () =>
  (navigator as Navigator & { connection?: EventTarget & { saveData?: boolean; type?: string } })
    .connection;

export function createRecallMeaning(
  mx: MatrixClient,
  session: string,
  history: Pick<RecallHistory, 'worker' | 'entries' | 'current' | 'evidence'>,
  authorized: () => boolean,
  changed: () => void,
  onDrift: () => void
) {
  const pending = new Map<string, RecallEntry>();
  const completed = new Map<string, string>();
  const roomReads = new Map<string, Promise<void>>();
  const hot = new Map<string, CachedRecallVector>();
  const budget = window.matchMedia('(max-width: 600px)').matches
    ? 6 * 1024 * 1024
    : 24 * 1024 * 1024;
  let bytes = 0;
  let provider: RecallProvider | undefined;
  let state: RecallProviderState | undefined;
  let stopped = false;
  let pausedUntil = 0;
  let indexing: { controller: AbortController; keys: Set<string> } | undefined;
  let queryCount = 0;
  let timer: number | undefined;
  let cacheLimited = false;
  const baseAuthority = () =>
    !stopped && !isClientDeactivated(mx) && authorized() && navigator.onLine;
  const active = () =>
    baseAuthority() && !!provider && (!state || (state === 'paused' && Date.now() >= pausedUntil));
  const background = () =>
    active() &&
    !cacheLimited &&
    !document.hidden &&
    !metered()?.saveData &&
    metered()?.type !== 'cellular' &&
    mx.getSyncState() === SyncState.Syncing;
  const guard = (entry: RecallEntry) => history.current(entry) && !entry.encrypted;
  const resetHot = () => {
    hot.clear();
    bytes = 0;
  };
  const remember = (row: CachedRecallVector) => {
    const old = hot.get(row.key);
    if (old) bytes -= old.vector.byteLength;
    hot.delete(row.key);
    hot.set(row.key, row);
    bytes += row.vector.byteLength;
    while (bytes > budget) {
      const oldest = hot.keys().next().value;
      if (!oldest) break;
      bytes -= hot.get(oldest)!.vector.byteLength;
      hot.delete(oldest);
    }
  };
  const failure = (error: unknown) => {
    state = error instanceof RecallProviderError ? error.state : 'unavailable';
    if (state === 'paused')
      pausedUntil =
        Date.now() +
        Math.max(
          DELAY,
          error instanceof RecallProviderError ? (error.retryAfterMs ?? 30_000) : 30_000
        );
    else {
      provider = undefined;
      indexing?.controller.abort();
      resetHot();
      if (state === 'changed') onDrift();
    }
    changed();
  };
  const limitCache = () => {
    if (cacheLimited) return;
    cacheLimited = true;
    indexing?.controller.abort();
    changed();
  };
  const scanKnown = (roomId: string) => {
    const existing = roomReads.get(roomId);
    if (existing) return existing;
    const scan = async () => {
      let after: string | undefined;
      try {
        do {
          // eslint-disable-next-line no-await-in-loop
          const page = await readRecallVectorBlock(session, roomId, after);
          if (!baseAuthority()) return;
          for (const row of page.rows) {
            if (
              !provider ||
              row.signature !== provider.signature ||
              row.vector.length !== provider.dimensions
            )
              continue;
            completed.set(row.key, row.revision);
            remember(row);
          }
          after = page.next;
        } while (after);
      } catch {
        limitCache();
      }
    };
    const task = scan();
    roomReads.set(roomId, task);
    return task;
  };
  const fill = async () => {
    if (!background() || indexing || queryCount || !provider) return;
    const batchProvider = provider;
    const forgetPending = (entry: RecallEntry) => {
      if (pending.get(entry.key) === entry) pending.delete(entry.key);
    };
    const controller = new AbortController();
    const keys = new Set<string>();
    indexing = { controller, keys };
    const isCurrent = () =>
      background() && provider === batchProvider && !controller.signal.aborted;
    const unique = [...pending.values()].slice(0, batchProvider.maxBatch);
    let committed = false;
    try {
      await Promise.all([...new Set(unique.map((entry) => entry.roomId))].map(scanKnown));
      if (!isCurrent()) return;
      const members: { entry: RecallEntry; start: number; end: number }[] = [];
      const proofs = await Promise.all(unique.map((entry) => history.evidence(entry))).catch(() => {
        if (isCurrent()) limitCache();
        return undefined;
      });
      if (!proofs || !isCurrent()) return;
      unique.forEach((entry, i) => {
        if (!guard(entry)) {
          forgetPending(entry);
          return;
        }
        if (!proofs[i]) {
          forgetPending(entry);
          return;
        }
        for (const part of splitRecallText(entry.text)) {
          if (members.length === batchProvider.maxBatch) break;
          if (completed.get(rowKey(entry.key, part.start)) !== entry.stamp)
            members.push({ entry, ...part });
        }
        if (
          !members.some((member) => member.entry === entry) &&
          members.length < batchProvider.maxBatch
        )
          forgetPending(entry);
      });
      members.forEach(({ entry }) => keys.add(entry.key));
      const canSend = () => isCurrent() && members.every(({ entry }) => guard(entry));
      if (!members.length || !canSend()) return;
      const vectors = await batchProvider.embed(
        'document',
        members.map(({ entry, start, end }) => entry.text.slice(start, end)),
        controller.signal,
        canSend
      );
      if (!canSend()) return;
      const resumed = state === 'paused';
      state = undefined;
      if (resumed) changed();
      await Promise.all(
        unique.map(async (entry, i) => {
          const proof = proofs[i];
          if (!proof) return;
          const rows = members.flatMap((member, index): CachedRecallVector[] =>
            member.entry === entry
              ? [
                  {
                    ...quantizeRecallVector(vectors[index]!),
                    roomId: entry.roomId,
                    key: rowKey(entry.key, member.start),
                    signature: batchProvider.signature,
                    revision: entry.stamp,
                    sourceIds: entry.sourceIds,
                  },
                ]
              : []
          );
          if (!rows.length) return;
          try {
            if (
              !(await writeRecallVectors(
                session,
                entry.roomId,
                proof.lease,
                proof.proof,
                rows,
                canSend
              ))
            ) {
              if (canSend()) forgetPending(entry);
              return;
            }
            if (!canSend()) return;
            committed = true;
            rows.forEach((row) => {
              completed.set(row.key, row.revision);
              remember(row);
            });
          } catch {
            if (canSend()) limitCache();
          }
        })
      );
    } catch (error) {
      if (isCurrent()) failure(error);
    } finally {
      indexing = undefined;
      if (!stopped) {
        if (committed) changed();
        schedule();
      }
    }
  };
  const schedule = () => {
    if (
      timer !== undefined ||
      !pending.size ||
      cacheLimited ||
      stopped ||
      !provider ||
      indexing ||
      queryCount ||
      !baseAuthority() ||
      document.hidden ||
      metered()?.saveData ||
      metered()?.type === 'cellular' ||
      mx.getSyncState() !== SyncState.Syncing
    )
      return;
    timer = window.setTimeout(
      () => {
        timer = undefined;
        void fill();
      },
      Math.min(2147483647, Math.max(DELAY, pausedUntil - Date.now()))
    );
  };
  const connectivity = () => {
    if (!background()) indexing?.controller.abort();
    changed();
    schedule();
  };
  const online = () => {
    // A connectivity transition is one opportunity to reopen storage, not an automatic
    // retry loop for every document batch or keystroke while storage is unavailable.
    if (cacheLimited) {
      roomReads.clear();
      cacheLimited = false;
    }
    connectivity();
  };
  const network = metered();
  network?.addEventListener('change', connectivity);
  document.addEventListener('visibilitychange', connectivity);
  window.addEventListener('online', online);
  window.addEventListener('offline', connectivity);
  mx.on(ClientEvent.Sync, connectivity);
  return {
    ready: (next: RecallProvider) => {
      if (stopped) return;
      provider = next;
      state = undefined;
      schedule();
      changed();
    },
    failure,
    put: (entry: RecallEntry) => {
      pending.set(entry.key, entry);
      schedule();
    },
    remove: (key: string) => {
      pending.delete(key);
      if (indexing?.keys.has(key)) indexing.controller.abort();
    },
    stop: () => {
      stopped = true;
      indexing?.controller.abort();
      window.clearTimeout(timer);
      network?.removeEventListener('change', connectivity);
      document.removeEventListener('visibilitychange', connectivity);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', connectivity);
      mx.off(ClientEvent.Sync, connectivity);
      resetHot();
    },
    status: () => ({
      state: state ?? (!navigator.onLine ? ('unavailable' as const) : undefined),
      count: completed.size,
      cacheLimited,
      ready: !!provider,
    }),
    query: async (text: string, signal: AbortSignal) => {
      const atStart = provider;
      const allowed = () => active() && provider === atStart && !signal.aborted;
      if (!atStart || !allowed()) return undefined;
      queryCount++;
      try {
        const [result] = await atStart.embed('query', [text], signal, allowed);
        if (allowed() && result) {
          if (state) {
            state = undefined;
            changed();
          }
          return normalizeRecallQuery(result);
        }
      } catch (error) {
        if (allowed()) failure(error);
      } finally {
        queryCount--;
        schedule();
      }
      return undefined;
    },
    rank: async (
      query: Float32Array,
      signal: AbortSignal,
      publish: (ranks: RecallRank[]) => void
    ) => {
      const pin = provider?.signature;
      const allowed = () => baseAuthority() && pin === provider?.signature && !signal.aborted;
      let best: (RecallRank & { score: number })[] = [];
      const score = async (rows: CachedRecallVector[]) => {
        if (!allowed()) return;
        const block = rows.flatMap((row): RecallVectorPart[] => {
          if (row.signature !== pin) return [];
          const [key, start] = parseRowKey(row.key);
          const entry = history.entries.get(key);
          if (!entry || !guard(entry) || entry.stamp !== row.revision) return [];
          return [{ key, start, revision: row.revision, scale: row.scale, vector: row.vector }];
        });
        if (block.length)
          best =
            (await history.worker.send({ action: 'score', query, block, previous: best }))
              ?.scores ?? best;
        if (allowed()) publish(best);
      };
      const resident = [...hot.values()];
      const seen = new Set(resident.map((row) => row.key));
      for (let start = 0; start < resident.length && allowed(); start += 256) {
        // eslint-disable-next-line no-await-in-loop
        await score(resident.slice(start, start + 256));
      }
      if (cacheLimited) return;
      const rooms = new Set(
        [...history.entries.values()].filter(guard).map((entry) => entry.roomId)
      );
      try {
        for (const roomId of rooms) {
          let after: string | undefined;
          do {
            if (!allowed() || cacheLimited) return;
            // eslint-disable-next-line no-await-in-loop
            const page = await readRecallVectorBlock(session, roomId, after);
            // eslint-disable-next-line no-await-in-loop
            await score(page.rows.filter((row) => !seen.has(row.key)));
            after = page.next;
          } while (after);
        }
      } catch {
        if (allowed()) limitCache();
      }
    },
  };
}
export type RecallMeaning = ReturnType<typeof createRecallMeaning>;
