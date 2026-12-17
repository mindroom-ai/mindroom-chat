import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMeetingSpool, sweepMeetingSpool } from './meetingSpool';

const name = 'mindroom-meeting-audio-spool';
const lockName = `${name}:v1`;
const session = { sessionId: 'native-private-id', startedAtMs: 1000 };
const stretch = (size = 12_844, source: 'self' | 'remote' = 'self', startedAtMs = 1000) => ({
  ...session,
  type: 'audio-stretch' as const,
  startedAtMs,
  durationMs: 400,
  source,
  wav: new Uint8Array(size).fill(0x37),
});
let locked: boolean;
const make = (gap = vi.fn()) => {
  const spool = createMeetingSpool(session, gap);
  spools.push(spool);
  return spool;
};
const spools: ReturnType<typeof createMeetingSpool>[] = [];
beforeEach(() => {
  locked = false;
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('navigator', {
    locks: {
      async request(
        key: string,
        options: LockOptions,
        run: (lock: object | null) => Promise<void>
      ) {
        expect(key).toBe(lockName);
        expect(options).toMatchObject({ ifAvailable: true, mode: 'exclusive' });
        if (locked) return run(null);
        locked = true;
        try {
          await run({});
        } finally {
          locked = false;
        }
      },
    },
  });
});
afterEach(async () => {
  spools.splice(0).forEach((spool) => spool.close());
  await vi.waitFor(() => expect(locked).toBe(false));
  vi.unstubAllGlobals();
});

it('encrypts exact views, keeps stable FIFO heads and retains quarantine until reset', async () => {
  await sweepMeetingSpool();
  const db = await openDB(name, 1);
  try {
    const spool = make();
    const first = stretch();
    const view = new Uint8Array(first.wav.length + 19);
    view.set(first.wav, 9);
    spool.append({ ...first, wav: view.subarray(9, -10) });
    const head = spool.peek('self')!;
    spool.append(stretch(12_844, 'self', 1500));
    expect(spool.peek('self')).toBe(head);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(2));
    const keys = await db.getAllKeys('stretches');
    expect(keys).toEqual([
      [expect.any(String), 1],
      [expect.any(String), 2],
    ]);
    expect(JSON.stringify(keys)).not.toContain(session.sessionId);
    const [a, b] = await db.getAll('stretches');
    expect(Object.keys(a).sort()).toEqual(['ciphertext', 'iv']);
    expect(a.iv.byteLength).toBe(12);
    expect(a.iv).not.toEqual(b.iv);
    expect(a.ciphertext.byteLength).toBe(first.wav.length + 16);
    expect(await spool.read(head)).toEqual(first);
    await sweepMeetingSpool(); // Another controller must not clear a live owner's rows.
    expect(await db.count('stretches')).toBe(2);
    spool.quarantine(head);
    expect(await spool.read(spool.peek('self')!)).toMatchObject({ startedAtMs: 1500 });
    spool.ack(spool.peek('self')!);
    expect(spool.hasPending()).toBe(false);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(1));
    expect(spool.reset()).toBe(false);
    expect(await spool.read(head)).toBeUndefined();
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(0));
  } finally {
    db.close();
  }
});

it('rejects only the new append when the independent RAM lanes reach their caps', () => {
  vi.stubGlobal('navigator', {});
  const gap = vi.fn();
  const spool = make(gap);
  for (let i = 0; i < 151; i += 1) spool.append(stretch(12_844, 'self', 1000 + i));
  for (let i = 0; i < 3; i += 1) spool.append(stretch(800_044, 'remote', 1000 + i));
  expect(gap).toHaveBeenCalledTimes(2);
  const first = spool.peek('self')!;
  spool.ack(first);
  spool.append(stretch());
  expect(gap).toHaveBeenCalledTimes(2);
  expect(spool.reset()).toBe(true);
  expect(spool.hasPending()).toBe(false);
});

const openSpool = async () => {
  await sweepMeetingSpool();
  return openDB(name, 1);
};

it('clears orphan ciphertext both on controller boot and before a fresh writer', async () => {
  const db = await openSpool();
  const orphan = () =>
    db.put('stretches', { iv: new Uint8Array(12), ciphertext: new ArrayBuffer(16) }, ['orphan', 1]);
  try {
    await orphan();
    await sweepMeetingSpool();
    expect(await db.count('stretches')).toBe(0);
    await orphan();
    const spool = make();
    expect(spool.hasPending()).toBe(false);
    spool.append(stretch());
    await vi.waitFor(async () =>
      expect(await db.getAllKeys('stretches')).toEqual([[expect.not.stringMatching(/^orphan$/), 1]])
    );
    expect(await spool.read(spool.peek('self')!)).toEqual(stretch());
  } finally {
    db.close();
  }
});

it('binds ciphertext to its owner, sequence and capture metadata; corruption quarantines exactly once', async () => {
  const db = await openSpool();
  const gap = vi.fn();
  const spool = make(gap);
  try {
    spool.append(stretch());
    spool.append(stretch(12_844, 'self', 2000));
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(2));
    const [first, second] = await db.getAllKeys('stretches');
    if (first === undefined || second === undefined) throw new Error('Expected two spool rows');
    await db.put('stretches', await db.get('stretches', second), first);
    const head = spool.peek('self')!;
    expect(await spool.read(head)).toBeUndefined();
    expect(await spool.read(head)).toBeUndefined();
    expect(gap).toHaveBeenCalledOnce();
    expect(await spool.read(spool.peek('self')!)).toMatchObject({ startedAtMs: 2000 });
    expect(await db.count('stretches')).toBe(2);
  } finally {
    db.close();
  }
});

it('reads the next committed head without waiting for a timed-out decrypt to settle', async () => {
  const db = await openSpool();
  const gap = vi.fn();
  const spool = make(gap);
  const next = stretch(12_844, 'self', 2000);
  try {
    spool.append(stretch());
    spool.append(next);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(2));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const decrypt = vi
      .spyOn(crypto.subtle, 'decrypt')
      .mockImplementationOnce(() => new Promise(() => {}));
    const first = spool.read(spool.peek('self')!);
    await vi.waitFor(() => expect(decrypt).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toBeUndefined();

    const second = spool.read(spool.peek('self')!);
    await vi.waitFor(() => expect(decrypt).toHaveBeenCalledTimes(2));
    await expect(second).resolves.toEqual(next);
    expect(gap).toHaveBeenCalledOnce();
    expect(await db.count('stretches')).toBe(2);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    db.close();
  }
});

it.each(['settle', 'close'] as const)(
  'keeps later committed heads pending when both read slots have timed out (%s)',
  async (end) => {
    const db = await openSpool();
    const gap = vi.fn();
    const spool = make(gap);
    const next = stretch(12_844, 'self', 3000);
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      spool.append(stretch());
      spool.append(stretch(12_844, 'self', 2000));
      spool.append(next);
      await vi.waitFor(async () => expect(await db.count('stretches')).toBe(3));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      const read = vi
        .spyOn(crypto.subtle, 'decrypt')
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockImplementationOnce(async (...args) => {
          await stalled;
          return decrypt(...args);
        });

      const first = spool.read(spool.peek('self')!);
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(first).resolves.toBeUndefined();
      const second = spool.read(spool.peek('self')!);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(second).resolves.toBeUndefined();

      const head = spool.peek('self')!;
      const third = spool.read(head);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(spool.peek('self')).toBe(head);
      expect(spool.hasPending()).toBe(true);
      expect(gap).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(2);

      if (end === 'close') {
        spool.close();
        await expect(third).resolves.toBeUndefined();
        expect(read).toHaveBeenCalledTimes(2);
      } else {
        release();
        await expect(third).resolves.toEqual(next);
        expect(read).toHaveBeenCalledTimes(3);
      }
      expect(gap).toHaveBeenCalledTimes(2);
    } finally {
      release();
      vi.useRealTimers();
      vi.restoreAllMocks();
      db.close();
    }
  }
);

it.each(['quota', 'aborted commit'] as const)(
  'keeps committed rows readable and uncommitted bytes in RAM after %s',
  async (kind) => {
    const db = await openSpool();
    const gap = vi.fn();
    const spool = make(gap);
    const put = IDBObjectStore.prototype.put;
    try {
      spool.append(stretch());
      await vi.waitFor(async () => expect(await db.count('stretches')).toBe(1));
      const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
        this: IDBObjectStore,
        ...args
      ) {
        if (kind === 'quota')
          throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
        const request = put.apply(this, args);
        this.transaction.abort();
        return request;
      });
      spool.append(stretch(800_044, 'remote'));
      await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
      spool.append(stretch(800_044, 'remote', 1500));
      spool.append(stretch(326_512, 'remote', 2000));
      spool.append(stretch(12_844, 'remote', 2500));
      expect(gap).toHaveBeenCalledOnce(); // Only the 1,926,600 B pressure, not the storage error.
      const self = spool.peek('self')!;
      expect(await spool.read(self)).toEqual(stretch());
      spool.ack(self);
      await vi.waitFor(async () => expect(await db.count('stretches')).toBe(0));
      const remote = spool.peek('remote')!;
      expect(await spool.read(remote)).toEqual(stretch(800_044, 'remote'));
      spool.ack(remote);
      expect(await spool.read(spool.peek('remote')!)).toMatchObject({ startedAtMs: 1500 });
      expect(fail).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  }
);

it('enforces disk entry and byte caps and keeps storage admission independent per lane', async () => {
  const db = await openSpool();
  const gap = vi.fn();
  const spool = make(gap);
  try {
    for (let batch = 0; batch < 4; batch++) {
      for (let i = 0; i < 150; i++) spool.append(stretch());
      await vi.waitFor(async () => expect(await db.count('stretches')).toBe((batch + 1) * 150));
    }
    spool.append(stretch());
    for (let i = 0; i < 9; i++) {
      spool.append(stretch(800_044, 'remote'));
      await vi.waitFor(async () => expect(await db.count('stretches')).toBe(601 + i));
    }
    spool.append(stretch(506_004, 'remote'));
    spool.append(stretch(12_844, 'remote'));
    expect(gap).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(610));
    spool.ack(spool.peek('self')!);
    spool.ack(spool.peek('remote')!);
    spool.append(stretch());
    spool.append(stretch(800_044, 'remote'));
    expect(gap).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(610));
  } finally {
    db.close();
  }
});

it('deletes a write that commits after acknowledgement and never reuses sequence on reset', async () => {
  const db = await openSpool();
  const spool = make();
  const put = IDBObjectStore.prototype.put;
  try {
    const commit = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = put.apply(this, args);
      spool.ack(spool.peek('self')!);
      return request;
    });
    spool.append(stretch());
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(spool.hasPending()).toBe(false);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(0));
    expect(spool.reset()).toBe(false);
    spool.append(stretch(12_844, 'remote'));
    await vi.waitFor(async () =>
      expect(await db.getAllKeys('stretches')).toEqual([[expect.any(String), 2]])
    );
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});

it('fences a decrypt across reset and close and creates a fresh non-extractable epoch key', async () => {
  const db = await openSpool();
  const gap = vi.fn();
  const spool = make(gap);
  try {
    const gen = vi.spyOn(crypto.subtle, 'generateKey');
    spool.append(stretch());
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(1));
    const read = vi
      .spyOn(crypto.subtle, 'decrypt')
      .mockImplementationOnce(() => new Promise(() => {}));
    const stale = spool.read(spool.peek('self')!);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(spool.reset()).toBe(true);
    await expect(stale).resolves.toBeUndefined();
    expect(gap).not.toHaveBeenCalled();
    spool.append(stretch(12_844, 'remote', 1500));
    await vi.waitFor(() => expect(gen).toHaveBeenCalledTimes(2));
    expect(gen.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      ])
    );
    await vi.waitFor(async () =>
      expect(await db.getAllKeys('stretches')).toEqual([[expect.any(String), 2]])
    );
    spool.close();
    spool.append(stretch());
    expect(spool.hasPending()).toBe(false);
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(0));
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});

it('falls back after a stalled database open without holding the writer lock or losing staged PCM', async () => {
  vi.useFakeTimers();
  const stalled = vi.spyOn(indexedDB, 'open').mockReturnValueOnce(new IDBOpenDBRequest());
  try {
    const gap = vi.fn();
    const spool = make(gap);
    spool.append(stretch());
    expect(locked).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(locked).toBe(false);
    expect(stalled).toHaveBeenCalledOnce();
    expect(await spool.read(spool.peek('self')!)).toEqual(stretch());
    expect(gap).not.toHaveBeenCalled();
  } finally {
    stalled.mockRestore();
    vi.useRealTimers();
  }
});

it('aborts a late upgrade after an open spent its budget behind a blocked deletion', async () => {
  const previous = await openSpool();
  const blocked = vi.fn();
  const deletion = deleteDB(name, { blocked });
  await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const open = vi.spyOn(indexedDB, 'open');
  try {
    const spool = make();
    spool.append(stretch());
    expect(locked).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(locked).toBe(false);
    const opened = open.mock.results[0];
    if (opened?.type !== 'return') throw new Error('Expected a delayed open request');
    const request = opened.value;
    const outcome = new Promise<string>((resolve) => {
      request.addEventListener('error', () => resolve(request.error!.name));
      request.addEventListener('success', () => resolve('opened'));
    });
    vi.useRealTimers();
    previous.close();
    await deletion;
    expect(await outcome).toBe('AbortError');
    expect(await spool.read(spool.peek('self')!)).toEqual(stretch());
  } finally {
    previous.close();
    open.mockRestore();
    vi.useRealTimers();
  }
});

it('purges released writes from both lanes on privacy pause and fences an in-flight commit', async () => {
  const db = await openSpool();
  const spool = make();
  const put = IDBObjectStore.prototype.put;
  try {
    spool.append(stretch(12_844, 'remote'));
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(1));
    const commit = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = put.apply(this, args);
      expect(spool.reset()).toBe(true);
      return request;
    });
    spool.append(stretch());
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(spool.peek('self')).toBeUndefined();
    expect(spool.peek('remote')).toBeUndefined();
    await vi.waitFor(async () => expect(await db.count('stretches')).toBe(0));
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});
