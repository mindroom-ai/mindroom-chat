import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { isCacheWritable } from '../event-store/cache/cacheHealth';
import {
  readRecallVectorBlock,
  writeRecallVectors,
  type CachedRecallVector,
} from '../event-store/cache/recallRepository';
import {
  normalizeRecallQuery,
  quantizeRecallVector,
  type RecallRank,
  type RecallVectorPart,
} from './recallIndex';
import { DISK_PAGE, type RecallEntry, type RecallHistory } from './recallHistory';
import {
  RecallProviderError,
  type RecallProvider,
  type RecallProviderState,
} from './recallProvider';
import { splitRecallText } from './recallText';

const rowKey = (key: string, start: number) => JSON.stringify([key, start]);
type Member = { entry: RecallEntry; start: number; end: number };
const parseRowKey = (key: string) => JSON.parse(key) as [string, number];
const CANDIDATE_PAGES = 6;
const FRESH_LIMIT = DISK_PAGE * CANDIDATE_PAGES;
const DELAY = 700; // One background batch at a time, with separate capacity for a settled query.
const metered = () =>
  (navigator as Navigator & { connection?: EventTarget & { saveData?: boolean; type?: string } })
    .connection;

export function createRecallMeaning(
  mx: MatrixClient,
  session: string,
  history: Pick<
    RecallHistory,
    'worker' | 'semanticCurrent' | 'evidence' | 'resolve' | 'semanticRooms' | 'semanticCandidates'
  >,
  authorized: () => boolean,
  changed: () => void,
  onDrift: () => void,
  connection?: { failed: (error: unknown) => void; succeeded: () => void; request: () => void }
) {
  const pending = new Map<string, RecallEntry>();
  const fresh = new Map<string, { hydrated?: true }>();
  let preferFresh = true;
  // Coverage belongs to verified durable rows, not the discovery window or the hot cache.
  const completed = new Map<string, { roomId: string; stamp: string; starts: Set<number> }>();
  const completedRooms = new Set<string>();
  const invalidateRanks = new Set<(key: string) => void>();
  let count = 0;
  const hot = new Map<string, CachedRecallVector>();
  const budget = window.matchMedia('(max-width: 600px)').matches
    ? 6 * 1024 * 1024
    : 24 * 1024 * 1024;
  let bytes = 0;
  let provider: RecallProvider | undefined;
  let state: RecallProviderState | undefined;
  let stopped = false;
  let indexing: { controller: AbortController; keys: Set<string> } | undefined;
  let queryCount = 0;
  let timer: number | undefined;
  let documentRetryAt = 0;
  let cacheLimited = false;
  let refreshAt = 0;
  let refresh = true;
  let projectionRevision = 0;
  type Cursor = Awaited<ReturnType<RecallHistory['semanticCandidates']>>['next'];
  let windowStart: Cursor;
  let older: Cursor;
  const candidateKeys = new Set<string>();
  const needsCandidates = () => !candidateKeys.size && (refresh || !!older);
  const baseAuthority = () =>
    !stopped && !isClientDeactivated(mx) && authorized() && navigator.onLine;
  const active = () => !!provider && baseAuthority();
  const background = () =>
    isCacheWritable() &&
    !cacheLimited &&
    !document.hidden &&
    !metered()?.saveData &&
    metered()?.type !== 'cellular' &&
    mx.getSyncState() === SyncState.Syncing &&
    active();
  const guard = history.semanticCurrent;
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
    provider = undefined;
    indexing?.controller.abort();
    if (state !== 'paused') resetHot();
    if (state === 'changed') onDrift();
    changed();
  };
  const failed = (error: unknown) => (connection?.failed ?? failure)(error);
  const limitCache = () => {
    if (cacheLimited) return;
    cacheLimited = true;
    indexing?.controller.abort();
    changed();
  };
  const fill = async () => {
    if (!background() || indexing || queryCount || !provider) return;
    const batchProvider = provider;
    const forgetPending = (entry: RecallEntry) => {
      if (pending.get(entry.key) !== entry) return;
      pending.delete(entry.key);
      candidateKeys.delete(entry.key);
      if (fresh.get(entry.key)?.hydrated) fresh.delete(entry.key);
    };
    const controller = new AbortController();
    const keys = new Set<string>();
    indexing = { controller, keys };
    const isCurrent = () =>
      background() && provider === batchProvider && !controller.signal.aborted;
    let updated = false;
    const accept = (entry: RecallEntry, start: number, row: CachedRecallVector) => {
      const { key, roomId, stamp } = entry;
      const coverage = completed.get(key) ?? { roomId, stamp, starts: new Set<number>() };
      if (!coverage.starts.has(start)) {
        count++;
        updated = true;
      }
      coverage.starts.add(start);
      completed.set(key, coverage);
      completedRooms.add(roomId);
      remember(row);
    };

    const select = () => {
      const ordered = [...pending.values()].sort(
        (a, b) =>
          (Number(fresh.has(b.key)) - Number(fresh.has(a.key))) * (preferFresh ? 1 : -1) ||
          Number(b.kind === 'title') - Number(a.kind === 'title') ||
          b.timestamp - a.timestamp
      );
      const parts: Member[] = [];
      for (const entry of ordered) {
        if (pending.get(entry.key) !== entry) continue;
        if (!guard(entry)) {
          // A room epoch can expire a hydrated object without changing its passage.
          if (candidateKeys.has(entry.key)) {
            older = windowStart;
            refresh ||= !older;
          }
          forgetPending(entry);
          continue;
        }
        const starts = completed.get(entry.key)?.starts;
        const missing = splitRecallText(entry.text).filter(({ start }) => !starts?.has(start));
        if (!missing.length) forgetPending(entry);
        for (const part of missing) {
          parts.push({ entry, ...part });
          if (parts.length === 256) return parts;
        }
      }
      return parts;
    };
    try {
      if (needsCandidates() && Date.now() >= refreshAt) {
        const start = older;
        const restart = !start;
        if (restart) refresh = false;
        refreshAt = Date.now() + 10_000;
        const revision = projectionRevision;
        const currentWalk = () => isCurrent() && !queryCount && projectionRevision === revision;
        const next = new Map<string, RecallEntry>();
        let before = start;
        for (let page = 0; page < CANDIDATE_PAGES && currentWalk(); page++) {
          // eslint-disable-next-line no-await-in-loop
          const read = await history.semanticCandidates(before).catch(() => undefined);
          if (!read) {
            refresh ||= restart;
            if (currentWalk()) limitCache();
            return;
          }
          for (const entry of read.entries) if (guard(entry)) next.set(entry.key, entry);
          before = read.next;
          if (!before) break;
        }
        // Do not replace a complete window with an interrupted walk, or publish
        // candidates that lost authority while a later page was being read.
        if (!currentWalk() || [...next.values()].some((entry) => !guard(entry))) {
          refresh ||= restart;
          return;
        }
        next.forEach((entry, key) => {
          updated = forgetDrift(entry) || updated;
          pending.set(key, entry);
          candidateKeys.add(key);
        });
        windowStart = start;
        older = before;
      }
      const waiting = [...fresh].filter(([, hint]) => !hint.hydrated).slice(0, DISK_PAGE);
      if (waiting.length) {
        const stale = new Set<string>();
        const entries = await history.resolve(
          waiting.map(([key]) => key),
          false,
          (key) => stale.add(key)
        );
        if (!isCurrent() || queryCount) return;
        for (const [key, hint] of waiting) {
          if (fresh.get(key) !== hint || stale.has(key)) continue;
          const entry = entries.get(key);
          if (!entry || !guard(entry)) fresh.delete(key);
          else {
            updated = forgetDrift(entry) || updated;
            hint.hydrated = true;
            pending.set(key, entry);
          }
        }
      }
      const missing: Member[] = [];
      // Drain reusable disk vectors without spending the network batch cadence on each page.
      while (isCurrent() && !queryCount && !missing.length && pending.size) {
        const parts = select();
        if (!parts.length) break;
        // eslint-disable-next-line no-await-in-loop
        const page = await readRecallVectorBlock(
          session,
          parts.map(({ entry, start }) => [entry.roomId, rowKey(entry.key, start)])
        ).catch(() => {
          if (isCurrent() && parts.some(({ entry }) => guard(entry))) limitCache();
        });
        if (!page || !isCurrent()) return;
        const rows = new Map(page.rows.map((row) => [row.key, row]));
        for (const part of parts) {
          const { entry, start } = part;
          if (!guard(entry)) continue;
          const row = rows.get(rowKey(entry.key, start));
          if (
            row?.revision === entry.stamp &&
            row.signature === batchProvider.signature &&
            row.vector.length === batchProvider.dimensions
          )
            accept(entry, start, row);
          else if (missing.length < batchProvider.maxBatch) missing.push(part);
        }
      }
      const unique = [...new Set(missing.map(({ entry }) => entry))];
      unique.forEach(({ key }) => keys.add(key));
      const proofs = await Promise.all(unique.map((entry) => history.evidence(entry))).catch(() => {
        if (isCurrent()) limitCache();
        return undefined;
      });
      if (!proofs || !isCurrent()) return;
      const admitted = new Map(unique.map((entry, i) => [entry, proofs[i]]));
      unique.forEach((entry) => {
        if (!admitted.get(entry) && guard(entry)) forgetPending(entry);
      });
      const members = missing.filter(({ entry }) => admitted.get(entry));
      const canSend = () => isCurrent() && members.every(({ entry }) => guard(entry));
      if (!members[0] || queryCount || !canSend()) return;
      // Alternate priority so a stream of promotions cannot starve the older window,
      // even when the provider accepts only one passage per batch.
      preferFresh = !fresh.has(members[0].entry.key);
      const vectors = await batchProvider.embed(
        'document',
        members.map(({ entry, start, end }) => entry.text.slice(start, end)),
        controller.signal,
        canSend
      );
      if (!canSend()) return;
      connection?.succeeded();
      await Promise.all(
        unique.map(async (entry) => {
          const proof = admitted.get(entry);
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
            rows.forEach((row) => accept(entry, parseRowKey(row.key)[1], row));
          } catch {
            if (canSend()) limitCache();
          }
        })
      );
    } catch (error) {
      if (isCurrent()) {
        if (error instanceof RecallProviderError && error.httpStatus === 429)
          documentRetryAt = Date.now() + (error.retryAfterMs ?? DELAY);
        else failed(error);
      }
    } finally {
      indexing = undefined;
      if (!stopped) {
        if (updated) changed();
        schedule();
      }
    }
  };
  const schedule = () => {
    if (
      timer !== undefined ||
      (!pending.size && !fresh.size && !needsCandidates()) ||
      indexing ||
      queryCount ||
      !background()
    )
      return;
    const wait = Math.max(
      DELAY,
      provider?.documentIntervalMs ?? 0,
      documentRetryAt - Date.now(),
      pending.size || fresh.size ? 0 : refreshAt - Date.now()
    );
    timer = window.setTimeout(
      () => {
        timer = undefined;
        if (Date.now() < documentRetryAt) schedule();
        else void fill();
      },
      Math.min(2_147_483_647, wait)
    );
  };
  const connectivity = () => {
    if (indexing && !background()) indexing.controller.abort();
    changed();
    schedule();
  };
  const online = () => {
    // A connectivity transition is one opportunity to reopen storage, not an automatic
    // retry loop for every document batch or keystroke while storage is unavailable.
    if (cacheLimited) {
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
  const forget = (key: string) => {
    pending.delete(key);
    candidateKeys.delete(key);
    const starts = completed.get(key)?.starts;
    if (starts) {
      for (const start of starts) {
        const id = rowKey(key, start);
        bytes -= hot.get(id)?.vector.byteLength ?? 0;
        hot.delete(id);
      }
      count -= starts.size;
      completed.delete(key);
    }
    return !!starts;
  };
  const forgetDrift = (entry: RecallEntry) => {
    const previous = completed.get(entry.key);
    return !!previous && previous.stamp !== entry.stamp && forget(entry.key);
  };
  const remove = (key: string) => {
    projectionRevision++;
    invalidateRanks.forEach((invalidate) => invalidate(key));
    // A later cache notice invalidates the row, but an outstanding hint can resolve again.
    if (fresh.has(key)) fresh.set(key, {});
    forget(key);
    if (indexing?.keys.has(key)) indexing.controller.abort();
  };
  return {
    requestConnection: () => connection?.request(),
    ready: (next: RecallProvider) => {
      if (stopped) return;
      provider = next;
      state = undefined;
      schedule();
      changed();
    },
    failure,
    put: (entry: RecallEntry) => {
      if (!guard(entry)) return;
      if (forgetDrift(entry)) changed();
      pending.set(entry.key, entry);
      schedule();
    },
    promote: (keys: string[]) => {
      if (stopped || !keys.length) return;
      if (!pending.size && !fresh.size && timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      for (const key of keys) {
        fresh.delete(key);
        fresh.set(key, {});
      }
      for (const key of fresh.keys()) {
        if (fresh.size <= FRESH_LIMIT) break;
        if (!candidateKeys.has(key)) pending.delete(key);
        fresh.delete(key);
      }
      schedule();
    },
    remove,
    historyChanged: () => {
      const rooms = new Set(history.semanticRooms());
      const dropped = [...completedRooms].filter((roomId) => !rooms.has(roomId));
      if (dropped.length) {
        completed.forEach(({ roomId }, key) => {
          if (!rooms.has(roomId)) remove(key);
        });
        dropped.forEach((roomId) => completedRooms.delete(roomId));
      }
      refresh = true;
      schedule();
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
      pending.clear();
      fresh.clear();
      completed.clear();
      completedRooms.clear();
      candidateKeys.clear();
      count = 0;
    },
    status: () => ({
      state: state ?? (!navigator.onLine ? ('unavailable' as const) : undefined),
      count,
      cacheLimited,
      ready: active(),
    }),
    query: async (text: string, signal: AbortSignal) => {
      const atStart = provider;
      const allowed = () => active() && provider === atStart && !signal.aborted;
      if (!atStart || !allowed()) return undefined;
      queryCount++;
      try {
        const [result] = await atStart.embed('query', [text], signal, allowed);
        if (allowed() && result) {
          connection?.succeeded();
          return normalizeRecallQuery(result);
        }
      } catch (error) {
        if (allowed()) failed(error);
      } finally {
        queryCount--;
        schedule();
      }
      return undefined;
    },
    rank: async (
      query: Float32Array,
      signal: AbortSignal,
      publish: (ranks: RecallRank[], entries: Map<string, RecallEntry>) => void | Promise<void>
    ) => {
      const model = provider;
      const allowed = () =>
        !stopped && !isClientDeactivated(mx) && model === provider && !signal.aborted;
      if (!model || !allowed() || !baseAuthority()) return;
      const removed = new Set<string>();
      const invalidate = (key: string) => {
        removed.add(key);
      };
      let best: (RecallRank & { score: number })[] = [];
      let revisions = new Map<string, string>();
      const score = async (rows: CachedRecallVector[]) => {
        for (let start = 0; start < rows.length && allowed(); start += 48) {
          const parsed = rows
            .slice(start, start + 48)
            .flatMap((row) =>
              row.signature === model.signature && row.vector.length === model.dimensions
                ? [{ row, target: parseRowKey(row.key) }]
                : []
            );
          if (!parsed.length) continue;
          const keys = [
            ...new Set([...parsed.map(({ target }) => target[0]), ...best.map(({ key }) => key)]),
          ];
          // eslint-disable-next-line no-await-in-loop
          const entries = await history.resolve(keys);
          const eligible = (key: string, stamp: string | undefined) => {
            const entry = entries.get(key);
            return entry && !removed.has(key) && entry.stamp === stamp && guard(entry);
          };
          if (!allowed()) return;
          const block = parsed.flatMap(({ row, target: [key, start] }): RecallVectorPart[] =>
            eligible(key, row.revision)
              ? [{ key, start, revision: row.revision, scale: row.scale, vector: row.vector }]
              : []
          );
          const prior = best.filter(({ key }) => eligible(key, revisions.get(key)));
          // eslint-disable-next-line no-await-in-loop
          if (block.length)
            best =
              (await history.worker.send({ action: 'score', query, block, previous: prior }))
                ?.scores ?? prior;
          else best = prior;
          const next = new Map(block.map(({ key, revision }) => [key, revision]));
          revisions = new Map(best.map(({ key }) => [key, next.get(key) ?? revisions.get(key)!]));
        }
      };
      invalidateRanks.add(invalidate);
      try {
        const resident = [...hot.values()];
        const seen = new Map(
          resident
            .filter(
              (row) => row.signature === model.signature && row.vector.length === model.dimensions
            )
            .map((row) => [row.key, row.revision])
        );
        for (let start = 0; start < resident.length && allowed(); start += 256) {
          // eslint-disable-next-line no-await-in-loop
          await score(resident.slice(start, start + 256));
        }
        try {
          if (!cacheLimited) {
            const rooms = history.semanticRooms();
            rooms: for (const roomId of rooms) {
              let after: string | undefined;
              do {
                if (!allowed()) return;
                if (cacheLimited) break rooms;
                // eslint-disable-next-line no-await-in-loop
                const page = await readRecallVectorBlock(session, roomId, after);
                // eslint-disable-next-line no-await-in-loop
                await score(page.rows.filter((row) => seen.get(row.key) !== row.revision));
                after = page.next;
              } while (after);
            }
          }
        } catch {
          if (allowed()) limitCache();
        }
        if (!allowed() || !baseAuthority()) return;
        const entries = await history.resolve(
          best.map(({ key }) => key),
          true
        );
        if (allowed() && baseAuthority())
          await publish(
            best.filter(({ key }) => {
              const entry = entries.get(key);
              return (
                entry && !removed.has(key) && guard(entry) && entry.stamp === revisions.get(key)
              );
            }),
            entries
          );
      } finally {
        invalidateRanks.delete(invalidate);
      }
    },
  };
}
export type RecallMeaning = ReturnType<typeof createRecallMeaning>;
