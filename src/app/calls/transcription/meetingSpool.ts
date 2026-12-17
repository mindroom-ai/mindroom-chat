import { openDB, type DBSchema, type IDBPDatabase, type IDBPObjectStore } from 'idb';
import { abortDeadline } from '../../lib/combineAbortSignals';
import type { ActiveMeetingSession, MeetingCaptureEvent } from '../../lib/meetingCaptureTypes';
import { untilAborted } from '../../lib/mindroomRequestError';
import { randomUuid } from '../../lib/randomUuid';

type Stretch = Extract<MeetingCaptureEvent, { type: 'audio-stretch' }>;
type Source = Stretch['source'];
type Entry = Omit<Stretch, 'wav' | 'sessionId' | 'type'> & {
  seq: number;
  epoch: number;
  byteLength: number;
  wav?: Uint8Array<ArrayBuffer>;
  quarantined?: boolean;
};
interface Schema extends DBSchema {
  stretches: {
    key: [string, number];
    value: { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };
  };
}
type Disk = IDBPDatabase<Schema>;
const STORE = 'stretches';
const DB = 'mindroom-meeting-audio-spool';
const LOCK = `${DB}:v1`;
const STORAGE_MS = 2_000;
// Per lane: 240 s overall, 60 s uncommitted, including one WAV header per 400 ms slot.
const LANE_ENTRIES = 600;
const LANE_BYTES = 7_706_400;
const RAM_ENTRIES = 150;
const RAM_BYTES = 1_926_600;

async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal) {
  const budget = abortDeadline(STORAGE_MS, parent);
  try {
    return await untilAborted(run(budget.signal), budget.signal);
  } finally {
    budget.stop();
  }
}

function diskAccess(db: Disk) {
  const issued = new Set<Promise<void>>();
  const transact = async <Mode extends IDBTransactionMode, T>(
    mode: Mode,
    signal: AbortSignal,
    run: (store: IDBPObjectStore<Schema, [typeof STORE], typeof STORE, Mode>) => Promise<T>
  ) => {
    signal.throwIfAborted();
    const tx = db.transaction(STORE, mode);
    const abort = () => {
      try {
        tx.abort();
      } catch {
        /* Already settled. */
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    const settled = tx.done
      .catch(() => undefined)
      .finally(() => {
        issued.delete(settled);
      });
    issued.add(settled);
    try {
      const [value] = await Promise.all([run(tx.store), tx.done]);
      return value;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
  const mutate = <T>(
    run: (store: IDBPObjectStore<Schema, [typeof STORE], typeof STORE, 'readwrite'>) => Promise<T>
  ) => bounded((signal) => transact('readwrite', signal, run));
  return { transact, mutate, settle: () => Promise.all(issued) };
}
type DiskAccess = ReturnType<typeof diskAccess>;

async function withDisk(run?: (disk: DiskAccess) => Promise<void>, disable = () => {}) {
  await globalThis.navigator?.locks?.request(
    LOCK,
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) return;
      const blocked = new AbortController();
      let handle: Disk | undefined;
      let opening: Promise<Disk> | undefined;
      let upgrading: Promise<void> | undefined;
      try {
        handle = await bounded((signal) => {
          opening = openDB<Schema>(DB, 1, {
            upgrade: (db, _old, _new, tx) => {
              upgrading = tx.done.catch(() => undefined);
              if (signal.aborted) tx.abort();
              else db.createObjectStore(STORE);
            },
            blocked: () => blocked.abort(),
            blocking: () => {
              disable();
              handle?.close();
            },
            terminated: disable,
          });
          return opening;
        }, blocked.signal);
      } catch {
        // An open itself cannot be canceled. A late upgrade must not mutate the store.
        void opening?.then(
          (late) => late.close(),
          () => undefined
        );
        await upgrading;
        return;
      }
      const disk = diskAccess(handle);
      const clear = () => disk.mutate((store) => store.clear());
      try {
        await clear();
        if (run) {
          try {
            await run(disk);
          } finally {
            await disk.settle();
            await clear().catch(() => undefined);
          }
        }
      } finally {
        // Keep the lock until issued transactions actually settle, even after a deadline.
        await disk.settle();
        handle.close();
      }
    }
  );
}

let sweeping: Promise<void> | undefined;
export function sweepMeetingSpool() {
  sweeping ??= withDisk()
    .catch(() => undefined)
    .finally(() => {
      sweeping = undefined;
    });
  return sweeping;
}
/** A recording owns RAM metadata and the only key to its ciphertext. Nothing is reconstructed on boot. */
export function createMeetingSpool(
  { sessionId, startedAtMs }: Pick<ActiveMeetingSession, 'sessionId' | 'startedAtMs'>,
  onGap: () => void
) {
  const lanes: Record<Source, Entry[]> = { self: [], remote: [] };
  const crypto = globalThis.crypto;
  const owner = (() => {
    try {
      return crypto?.subtle ? randomUuid() : undefined;
    } catch {
      return undefined;
    }
  })();
  const stop = new AbortController();
  const deletes = new Set<number>();
  const reading = { self: new Set<AbortSignal>(), remote: new Set<AbortSignal>() };
  let db: DiskAccess | undefined;
  let key: CryptoKey | undefined;
  let epoch = 0;
  let lifetime = new AbortController();
  let seq = 0;
  let writing = false;
  let disabled = false;
  let clear = false;

  const owns = (entry: Entry) => entry.epoch === epoch && lanes[entry.source].includes(entry);
  const aad = ({ seq, epoch, source, startedAtMs, durationMs, byteLength }: Entry) =>
    new TextEncoder().encode(
      JSON.stringify([1, owner, seq, epoch, source, startedAtMs, durationMs, byteLength])
    );
  const row = ({ seq }: Entry): [string, number] => [owner!, seq];
  const disable = () => {
    disabled = true;
  };
  const kick = async () => {
    const disk = db;
    if (!disk || writing || stop.signal.aborted) return;
    writing = true;
    try {
      while (!stop.signal.aborted) {
        if (clear || deletes.size) {
          const remove = [...deletes];
          deletes.clear();
          if (clear) {
            clear = false;
            await disk.mutate((store) => store.clear());
          } else {
            await disk.mutate(async (store) => {
              await Promise.all(remove.map((seq) => store.delete([owner!, seq])));
            });
          }
          continue;
        }
        if (disabled) return;
        const self = lanes.self.find((item) => item.wav);
        const remote = lanes.remote.find((item) => item.wav);
        const entry = self && remote ? (self.seq < remote.seq ? self : remote) : (self ?? remote);
        if (!entry?.wav) return;
        const generation = epoch;
        const secret =
          key ??
          (await bounded(() =>
            crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
              'encrypt',
              'decrypt',
            ])
          ));
        if (generation !== epoch || stop.signal.aborted) continue;
        key = secret;
        if (!owns(entry) || disabled) continue;
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await bounded(() =>
          crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: aad(entry), tagLength: 128 },
            secret,
            entry.wav!
          )
        );
        if (!owns(entry) || disabled) continue;
        await disk.mutate((store) => store.put({ iv, ciphertext }, row(entry)));
        if (owns(entry)) entry.wav = undefined;
        else if (generation === epoch) deletes.add(entry.seq);
      }
    } catch {
      disable();
      // No new mutation may overtake a timed-out transaction or its abort.
      await disk.settle();
    } finally {
      writing = false;
      if (clear || deletes.size) void kick();
    }
  };

  if (owner && crypto?.subtle) {
    void (async () => {
      if (sweeping) await bounded(() => sweeping!).catch(() => undefined);
      if (stop.signal.aborted) return;
      await withDisk(async (disk) => {
        if (disabled || stop.signal.aborted) return;
        db = disk;
        void kick();
        await new Promise<void>((resolve) =>
          stop.signal.addEventListener('abort', () => resolve(), { once: true })
        );
        db = undefined;
      }, disable);
    })().catch(disable);
  }

  const hasPending = () =>
    Object.values(lanes).some((lane) => lane.some((entry) => !entry.quarantined));
  const reset = () => {
    const dropped = hasPending();
    epoch += 1;
    lifetime.abort();
    lifetime = new AbortController();
    for (const entry of [...lanes.self, ...lanes.remote]) entry.wav = undefined;
    lanes.self = [];
    lanes.remote = [];
    key = undefined;
    deletes.clear();
    clear = true;
    void kick();
    return dropped;
  };
  return {
    append(event: Stretch) {
      if (stop.signal.aborted || event.sessionId !== sessionId || event.startedAtMs < startedAtMs)
        return;
      const { source, startedAtMs: at, durationMs, wav } = event;
      const lane = lanes[source];
      const byteLength = wav.byteLength;
      const ram = lane.filter((entry) => entry.wav);
      if (
        lane.length >= LANE_ENTRIES ||
        lane.reduce((bytes, entry) => bytes + entry.byteLength, byteLength) > LANE_BYTES ||
        ram.length >= RAM_ENTRIES ||
        ram.reduce((bytes, entry) => bytes + entry.byteLength, byteLength) > RAM_BYTES
      ) {
        onGap();
        return;
      }
      const exact =
        wav.buffer instanceof ArrayBuffer && wav.buffer.byteLength === wav.byteLength
          ? new Uint8Array(wav.buffer)
          : Uint8Array.from(wav);
      lane.push({ seq: ++seq, epoch, source, startedAtMs: at, durationMs, byteLength, wav: exact });
      void kick();
    },
    peek: (source: Source) => lanes[source].find((entry) => !entry.quarantined),
    async read(entry: Entry): Promise<Stretch | undefined> {
      if (!owns(entry) || entry.quarantined) return undefined;
      const parent = lifetime.signal;
      const pending = reading[entry.source];
      // The lane pump owns one head at a time. Allow one abandoned physical read alongside
      // that head, but don't accumulate unsettled operations if the recovery read stalls too.
      while (!entry.wav && pending.size >= 2) {
        const wait = AbortSignal.any([parent, ...pending]);
        await new Promise<void>((resolve) =>
          wait.addEventListener('abort', () => resolve(), { once: true })
        );
        if (!owns(entry) || entry.quarantined) return undefined;
      }
      const storedKey = key;
      let { wav } = entry;
      try {
        if (!wav) {
          const disk = db;
          if (!disk || !storedKey) throw new Error('Missing spool audio');
          const settled = new AbortController();
          pending.add(settled.signal);
          wav = new Uint8Array(
            await bounded((signal) => {
              const read = async () => {
                const value = await disk.transact('readonly', signal, (store) =>
                  store.get(row(entry))
                );
                signal.throwIfAborted();
                if (!owns(entry) || !value) throw new Error('Missing spool row');
                return crypto.subtle.decrypt(
                  { name: 'AES-GCM', iv: value.iv, additionalData: aad(entry), tagLength: 128 },
                  storedKey,
                  value.ciphertext
                );
              };
              return read().finally(() => {
                pending.delete(settled.signal);
                settled.abort();
              });
            }, parent)
          );
        }
        if (!owns(entry) || entry.quarantined) return undefined;
        return {
          type: 'audio-stretch',
          sessionId,
          source: entry.source,
          startedAtMs: entry.startedAtMs,
          durationMs: entry.durationMs,
          wav,
        };
      } catch {
        if (!parent.aborted && owns(entry) && !entry.quarantined) {
          disable();
          entry.quarantined = true;
          onGap();
        }
        return undefined;
      }
    },
    ack(entry: Entry) {
      if (!owns(entry) || entry.quarantined) return;
      lanes[entry.source].splice(lanes[entry.source].indexOf(entry), 1);
      if (!entry.wav) deletes.add(entry.seq);
      entry.wav = undefined;
      void kick();
    },
    quarantine(entry: Entry) {
      if (owns(entry)) entry.quarantined = true;
    },
    hasPending,
    reset,
    close() {
      if (stop.signal.aborted) return;
      stop.abort();
      reset();
    },
  };
}
export type MeetingSpool = ReturnType<typeof createMeetingSpool>;
