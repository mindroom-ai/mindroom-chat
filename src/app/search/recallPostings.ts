import {
  getKeywordRoom,
  keywordRead,
  keywordGateCurrent,
  KEYWORD_BY_KEY,
  type KeywordDoc,
  type KeywordShard,
  type KeywordText,
  requestResult,
  transactionComplete,
  KEYWORD_DOCS,
  KEYWORD_POS,
  KEYWORD_POST,
  KEYWORD_SHARDS,
  KEYWORD_STATE,
  bitAdd,
  bitHas,
  bitSlots,
  KEYWORD_SHARD_SIZE as SHARD,
  KEYWORD_TITLE,
  type KeywordPositions,
  positionPairs,
  positionSlot,
  postingSlots,
  reverseKeyword,
  type KeywordPosting,
} from '../event-store/cache/keywordAccess';
import {
  compareRecallWeight,
  compareRecallWords,
  isRecallTitle,
  matchRecallText,
  PHRASE_TIER,
  recallPartialScore,
  recallPartialWeights,
  RECALL_LIMIT,
  type RecallIndex,
  type RecallQuery,
  type RecallWordRank,
} from './recallIndex';

const WINDOW = 12;
const POSITION_ROWS = 16;
const POSITION_BYTES = 768 * 1024;
const ROUTED_BYTES = 1024 * 1024;
const MASK_LIMIT = 4096;
const DOC_BATCH = 64;
const PARTIAL_CACHE = 256;
const bits = () => new Uint32Array(SHARD / 32);
const intersect = (a: Uint32Array, b: Uint32Array) => {
  for (let i = 0; i < a.length; i++) a[i] = a[i]! & b[i]!;
  return a;
};
const strengthAt = (column: Uint32Array | undefined, slot: number) =>
  ((column?.[slot >>> 4] ?? 0) >>> ((slot & 15) * 2)) & 3;
const strengthen = (column: Uint32Array, slot: number, value: number) => {
  if (strengthAt(column, slot) >= value) return;
  const shift = (slot & 15) * 2;
  column[slot >>> 4] = (column[slot >>> 4]! & ~(3 << shift)) | (value << shift);
};
const upperPrefix = (prefix: string) => {
  for (let i = prefix.length - 1; i >= 0; i--)
    if (prefix.charCodeAt(i) < 65535)
      return prefix.slice(0, i) + String.fromCharCode(prefix.charCodeAt(i) + 1);
  throw new Error('Keyword prefix has no bound');
};

type Route = { word: string; prefix?: boolean; contains?: string };
const contains = (word: string): Route =>
  Array.from(word).length <= 3 ? { word: `c${word}` } : { word: 'u', prefix: true, contains: word };
const routeKey = ({ word, prefix, contains }: Route) =>
  `${prefix ? '+' : '='}${word}\0${contains ?? ''}`;
type Clause = { posts: Route[]; positions: Route[] };
const makeClause = (needle: string, namespace: string): Clause => {
  const left = needle.startsWith(' ');
  const right = needle.endsWith(' ');
  const runs = needle.trim().split(' ');
  return {
    posts: runs.map((word, i) =>
      i === 0 && !left
        ? contains(word)
        : { word: namespace + word, prefix: i === runs.length - 1 && !right }
    ),
    positions:
      runs.length === 1
        ? []
        : runs.map((word, i) =>
            i === 0 && !left
              ? { word: `r${reverseKeyword(word)}`, prefix: true }
              : { word: `w${word}`, prefix: i === runs.length - 1 && !right }
          ),
  };
};
function planQuery(query: RecallQuery, titlesOnly: boolean) {
  const namespace = titlesOnly ? 't' : 'w';
  const full = (query.strict ? query.required : query.whole ? [query.whole] : []).map((phrase) =>
    makeClause(phrase, namespace)
  );
  const prefix =
    !query.strict && query.prefix && query.prefix !== query.whole
      ? makeClause(query.prefix, namespace)
      : undefined;
  const term = query.terms.length === 1 ? query.terms[0] : undefined;
  const fourLetters =
    term && /^ ?\p{L}{4}/u.test(term.exact)
      ? { ...query, terms: [{ ...term, reverse: term.reverse.slice(1) }] }
      : undefined;
  return { namespace, full, prefix, term, fourLetters };
}
type Plan = ReturnType<typeof planQuery>;

type RowKey = [room: string, block: number, word: string];
async function readPrefix<T>(store: IDBObjectStore, key: RowKey, count: number, after?: RowKey) {
  const range = IDBKeyRange.bound(
    after ?? key,
    [key[0], key[1], upperPrefix(key[2])],
    !!after,
    true
  );
  const bulk: IDBObjectStore & {
    getAllRecords?: (options: {
      query: IDBKeyRange;
      count: number;
    }) => IDBRequest<{ key: IDBValidKey; value: unknown }[]>;
  } = store;
  if (bulk.getAllRecords) {
    const records = await requestResult(bulk.getAllRecords({ query: range, count }));
    return records.map(({ key, value }) => ({ key: key as RowKey, value: value as T }));
  }
  const [keys, rows] = await Promise.all([
    requestResult(store.getAllKeys(range, count)),
    requestResult(store.getAll(range, count)) as Promise<T[]>,
  ]);
  return keys.map((key, i) => ({ key: key as RowKey, value: rows[i]! }));
}

async function routeShard(
  post: IDBObjectStore,
  room: string,
  shard: number,
  query: RecallQuery,
  plan: Plan,
  phrases: boolean
) {
  type Effect = {
    accepts?: (word: string) => boolean;
    apply: (slot: number, word: string) => void;
  };
  type Task = { word: string; prefix?: boolean; effects: Effect[] };
  const tasks = new Map<string, Task>();
  const add = ({ word, prefix, contains }: Route, apply: Effect['apply']) => {
    const key = routeKey({ word, prefix });
    const task = tasks.get(key) ?? { word, prefix, effects: [] };
    task.effects.push({
      accepts: contains ? (found) => found.includes(contains, 1) : undefined,
      apply,
    });
    tasks.set(key, task);
  };
  const active = bits();
  const longer = bits();
  const strengths = query.strict ? [] : query.terms.map(() => new Uint32Array(SHARD / 16));
  if (!query.strict)
    query.terms.forEach(({ needle, exact, reverse }, i) => {
      const column = strengths[i]!;
      if (!needle.startsWith(' ')) add(contains(needle), (slot) => strengthen(column, slot, 3));
      else {
        add({ word: plan.namespace + needle.trim(), prefix: true }, (slot, word) =>
          strengthen(column, slot, word === plan.namespace + exact.trim() ? 3 : 2)
        );
        if (reverse.length <= 32)
          reverse.forEach((word, i) =>
            add({ word: `t${word.trim()}` }, (slot) => {
              strengthen(column, slot, 1);
              if (plan.fourLetters && i > 0) bitAdd(longer, slot);
            })
          );
        else {
          const ancestors = new Set(reverse.map((word) => `t${word.trim()}`));
          const first = `t${reverse[0]!.trim()}`;
          add({ word: first, prefix: true }, (slot, word) => {
            if (!ancestors.has(word)) return;
            strengthen(column, slot, 1);
            if (plan.fourLetters && word !== first) bitAdd(longer, slot);
          });
        }
      }
    });
  const clauses = phrases ? [...plan.full, ...(plan.prefix ? [plan.prefix] : [])] : [];
  const phraseBits = new Map<string, Uint32Array>();
  for (const { posts } of clauses)
    for (const route of posts) {
      const key = routeKey(route);
      if (phraseBits.has(key)) continue;
      const set = bits();
      phraseBits.set(key, set);
      add(route, (slot) => bitAdd(set, slot));
    }
  // A whole-word read is already part of the same word's prefix scan.
  const list = [...tasks.values()].filter(({ word, prefix, effects }) => {
    const range = !prefix && tasks.get(routeKey({ word, prefix: true }));
    if (!range) return true;
    for (const { accepts, apply } of effects)
      range.effects.push({
        accepts: (found) => found === word && (!accepts || accepts(found)),
        apply,
      });
    return false;
  });
  const read = async ({ word, prefix, effects }: Task) => {
    const key: RowKey = [room, shard, word];
    const filtered = effects.some(({ accepts }) => !!accepts);
    const apply = (found: string, value: KeywordPosting) => {
      const matching = filtered
        ? effects.filter(({ accepts }) => !accepts || accepts(found))
        : effects;
      if (!matching.length) return;
      for (const slot of postingSlots(value)) {
        bitAdd(active, slot);
        for (const effect of matching) effect.apply(slot, found);
      }
    };
    if (!prefix) {
      const row = await keywordRead<KeywordPosting>(post, key);
      if (row) apply(word, row);
      return;
    }
    let after: RowKey | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await readPrefix<KeywordPosting>(post, key, 32, after);
      rows.forEach(({ key, value }) => apply(key[2], value));
      if (rows.length < 32) return;
      after = rows.at(-1)!.key;
    }
  };
  for (let i = 0; i < list.length; i += 4) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(list.slice(i, i + 4).map(read));
  }
  const candidates = clauses.map(({ posts }) => {
    const hits = phraseBits.get(routeKey(posts[0]!))!.slice();
    for (const route of posts.slice(1)) intersect(hits, phraseBits.get(routeKey(route))!);
    return hits;
  });
  const full = phrases && plan.full.length ? candidates[0]!.slice() : bits();
  for (const required of candidates.slice(1, plan.full.length)) intersect(full, required);
  return {
    active,
    longer,
    strengths,
    full,
    prefix: phrases && plan.prefix ? candidates.at(-1)! : bits(),
    room,
    shard,
  };
}
type Routed = Awaited<ReturnType<typeof routeShard>>;

/** Join contiguous token ordinals, not just documents containing all the words. */
function joinPositions(rows: Uint8Array[][], allowed: Uint32Array) {
  const pairs = rows.map((values, i) => values.map((row) => positionPairs(row, i, allowed)));
  const heads = pairs.map((leg) => leg.map((row) => row.next()));
  const lead = rows.reduce((smallest, leg, i) => {
    const bytes = (values: Uint8Array[]) => values.reduce((n, row) => n + row.byteLength, 0);
    return bytes(leg) < bytes(rows[smallest]!) ? i : smallest;
  }, 0);
  const matched = bits();
  // Process lead rows in ascending pair order so other legs never rewind.
  const base = heads[lead]!;
  for (;;) {
    let winner = -1;
    let at = Infinity;
    base.forEach((head, i) => {
      if (!head.done && head.value < at) {
        winner = i;
        at = head.value;
      }
    });
    if (winner < 0) break;
    base[winner] = pairs[lead]![winner]!.next();
    if (bitHas(matched, positionSlot(at))) continue;
    if (
      heads.every(
        (leg, i) =>
          i === lead ||
          leg.some((head, j) => {
            while (!head.done && head.value < at) head = leg[j] = pairs[i]![j]!.next();
            return !head.done && head.value === at;
          })
      )
    )
      bitAdd(matched, positionSlot(at));
  }
  return matched;
}

/** Share prefix and exact position reads across all clauses in this shard. */
async function resolvePositions(store: IDBObjectStore, row: Routed, plan: Plan) {
  const unknown = bits();
  const clauses = [
    ...plan.full.map((clause) => ({ clause, hits: row.full })),
    ...(plan.prefix ? [{ clause: plan.prefix, hits: row.prefix }] : []),
  ].filter(({ clause, hits }) => clause.positions.length && hits.some(Boolean));
  if (!clauses.length) return unknown;
  const reads = new Map<string, boolean>();
  for (const { clause } of clauses)
    for (const { word, prefix } of clause.positions) reads.set(word, !!(prefix || reads.get(word)));
  // Any shard position row is bounded by the writer's occurrence cap.
  const fetched = new Map<string, { key: RowKey; value: KeywordPositions }[]>();
  if (
    [...reads.values()].reduce((n, prefix) => n + (prefix ? POSITION_ROWS : 1), 0) <=
    2 * POSITION_ROWS + 2
  ) {
    let remaining = POSITION_BYTES;
    const legs = [...reads];
    for (let i = 0; i < legs.length && remaining >= 0; i += 4) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(
        legs.slice(i, i + 4).map(async ([word, prefix]) => {
          const key: RowKey = [row.room, row.shard, word];
          const exact = prefix ? undefined : await keywordRead<KeywordPositions>(store, key);
          const rows = prefix
            ? await readPrefix<KeywordPositions>(store, key, POSITION_ROWS)
            : exact === undefined
              ? []
              : [{ key, value: exact }];
          remaining -= rows.reduce(
            (n, { value }) => n + (typeof value === 'number' ? 8 : value.byteLength),
            0
          );
          fetched.set(word, rows);
        })
      );
    }
    if (remaining < 0) fetched.clear();
  }
  for (const { clause, hits } of clauses) {
    const legs: Uint8Array[][] = [];
    for (const { word, prefix } of clause.positions) {
      const found = fetched.get(word);
      if (!found || (prefix && found.length === POSITION_ROWS)) break;
      const rows = prefix ? found : found[0]?.key[2] === word ? found.slice(0, 1) : [];
      const values = rows
        .map(({ value }) => value)
        .filter((value): value is Uint8Array => typeof value !== 'number');
      if (values.length !== rows.length) break;
      legs.push(values);
    }
    if (legs.length === clause.positions.length) intersect(hits, joinPositions(legs, hits));
    else
      hits.forEach((value, i) => {
        unknown[i] = unknown[i]! | value;
      });
  }
  return unknown;
}

type Slot = [room: string, id: number];
type Rank = RecallWordRank & { title: boolean; disk?: Slot };
const passage = (text: KeywordText, at: number) =>
  text.starts[text.offsets.findLastIndex((offset) => offset <= at)] ?? 0;
const weight = (a: Rank, b: Rank) => compareRecallWeight(a, b, a.title, b.title);
const ref = (row: Routed, slot: number): Slot => [row.room, row.shard * SHARD + slot];
function* candidates(row: Routed, unknown?: Uint32Array) {
  for (const slot of bitSlots(row.active))
    if (
      bitHas(row.full, slot) ||
      bitHas(row.prefix, slot) ||
      (unknown && bitHas(unknown, slot)) ||
      row.strengths.some((column) => strengthAt(column, slot))
    )
      yield slot;
}

/** Retain numeric winners and settle only the ties at the moving cutoff. */
function shortlist(hydrate: (hit: Rank) => Promise<void>) {
  const hits: Rank[] = [];
  let ties: Rank[] = [];
  const offer = (hit: Rank) => {
    let lo = 0,
      hi = hits.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (weight(hit, hits[mid]!) < 0) hi = mid;
      else lo = mid + 1;
    }
    if (lo < RECALL_LIMIT) {
      hits.splice(lo, 0, hit);
      if (hits.length <= RECALL_LIMIT) return;
      // The displaced hit may have been inside a tie that had never reached the cutoff.
      hit = hits.pop()!;
    }
    if (weight(hit, hits.at(-1)!) === 0) ties.push(hit);
  };
  return {
    hits,
    offer,
    get pending() {
      return ties.length;
    },
    async settle() {
      if (!ties.length) return;
      const cutoff = hits.at(-1)!;
      const pending = ties.filter((hit) => weight(hit, cutoff) === 0);
      ties = [];
      if (!pending.length) return;
      const from = hits.findIndex((hit) => weight(hit, cutoff) === 0);
      const tied = hits.slice(from).concat(pending);
      for (let i = 0; i < tied.length; i += DOC_BATCH)
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(tied.slice(i, i + DOC_BATCH).map(hydrate));
      hits.splice(
        from,
        RECALL_LIMIT - from,
        ...tied.sort(compareRecallWords).slice(0, RECALL_LIMIT - from)
      );
    },
  };
}

export async function searchRecallPostings(
  db: IDBDatabase,
  gate: string,
  rooms: ReadonlyMap<string, string>,
  memory: RecallIndex,
  shadows: ReadonlySet<string>,
  query: RecallQuery,
  titlesOnly: boolean
): Promise<RecallWordRank[]> {
  if (!query.terms.length) return [];
  const txn = db.transaction([
    KEYWORD_STATE,
    KEYWORD_DOCS,
    KEYWORD_SHARDS,
    KEYWORD_POST,
    KEYWORD_POS,
  ]);
  const done = transactionComplete(txn);
  void done.catch(() => undefined);
  if (!(await keywordGateCurrent(txn, gate))) return memory.search(query, titlesOnly);
  const docs = txn.objectStore(KEYWORD_DOCS);
  const post = txn.objectStore(KEYWORD_POST);
  const positions = txn.objectStore(KEYWORD_POS);
  const manifests = (
    await Promise.all(
      [...rooms].map(async ([room, epoch]) => {
        const state = await getKeywordRoom(txn, room);
        return state?.epoch === epoch ? state : undefined;
      })
    )
  ).filter((state) => state !== undefined);
  const activeRooms = new Set(manifests.map(({ roomId }) => roomId));
  const byKey = docs.index(KEYWORD_BY_KEY);
  const masks = shadows.size <= MASK_LIMIT ? new Map<string, Set<number>>() : undefined;
  let count = manifests.reduce((n, state) => n + (titlesOnly ? state.titles : state.count), 0);
  /* eslint-disable no-await-in-loop */
  let batch: string[] = [];
  const mask = async (key: string) => {
    const [, room] = JSON.parse(key) as [string, string];
    if (!activeRooms.has(room) || (titlesOnly && !isRecallTitle(key))) return;
    const slot = (await requestResult(byKey.getKey([room, key]))) as Slot | undefined;
    if (!slot) return;
    count--;
    if (masks) {
      const masked = masks.get(room) ?? new Set<number>();
      masked.add(slot[1]);
      masks.set(room, masked);
    }
  };
  for (const key of shadows) {
    batch.push(key);
    if (batch.length === DOC_BATCH) {
      await Promise.all(batch.map(mask));
      batch = [];
    }
  }
  await Promise.all(batch.map(mask));
  const plan = planQuery(query, titlesOnly);
  const frequencies = new Uint32Array(query.terms.length);
  const strengths = new Uint8Array(query.terms.length);
  const read = (slot: Slot) => keywordRead<KeywordDoc>(docs, slot);
  const hydrate = async (hit: Rank) => {
    if (hit.key || !hit.disk) return;
    const doc = await read(hit.disk);
    if (!doc) throw new Error('Missing keyword winner');
    const { tier, at } = matchRecallText(query, doc.folded, hit.title);
    if (tier !== hit.tier) throw new Error('Inconsistent keyword winner');
    hit.key = doc.entry.key;
    hit.start = passage(doc, at);
  };
  const top = shortlist(hydrate);
  const promoted = shortlist(hydrate);
  const settle = async () => {
    await top.settle();
    await promoted.settle();
  };
  let partial: { hit: Rank; strengths: Uint8Array }[] | undefined = [];
  let weights: number[] | undefined;
  const score = (hit: Rank, values: Uint8Array, weights: number[]) => {
    hit.score = recallPartialScore(values, weights);
    top.offer(hit);
  };
  const visit = (hit: Rank, promotes: boolean) => {
    if (!hit.tier) return;
    if (weights) {
      if (hit.tier === 1) score(hit, strengths, weights);
      return;
    }
    if (!query.strict)
      for (let i = 0; i < strengths.length; i++)
        if (strengths[i] || hit.tier >= PHRASE_TIER) frequencies[i] = frequencies[i]! + 1;
    if (hit.tier === 1) {
      if (top.hits.length < RECALL_LIMIT && partial) {
        if (partial.length === PARTIAL_CACHE) partial = undefined;
        else partial.push({ hit, strengths: strengths.slice() });
      }
    } else {
      top.offer(hit);
      if (promotes) promoted.offer(hit);
    }
  };
  const verify = (key: string, ts: number, text: KeywordText, disk?: Slot) => {
    const title = isRecallTitle(key);
    if (titlesOnly && !title) return;
    const { tier, at } = matchRecallText(query, text.folded, title, strengths);
    const promotes =
      !titlesOnly &&
      title &&
      tier >= 2 &&
      tier < PHRASE_TIER &&
      (tier !== 2 ||
        !plan.term ||
        !!(plan.fourLetters && matchRecallText(plan.fourLetters, text.folded, true).tier));
    visit({ key, ts, tier, title, start: passage(text, at), score: 0, disk }, promotes);
  };
  const verifySlots = async (slots: Slot[]) => {
    for (const doc of await Promise.all(slots.map(read))) {
      if (doc && !shadows.has(doc.entry.key))
        verify(doc.entry.key, doc.entry.timestamp, doc, [doc.entry.roomId, doc.slot]);
      if (top.pending + promoted.pending >= DOC_BATCH) await settle();
    }
  };
  const visitMemory = async () => {
    for (const [key, doc] of memory.documents()) {
      if (titlesOnly && !isRecallTitle(key)) continue;
      if (!weights) count++;
      verify(key, doc.ts, doc);
      if (top.pending + promoted.pending >= DOC_BATCH) await settle();
    }
  };
  const windows = function* () {
    let window: Slot[] = [];
    for (const { roomId, next } of manifests)
      for (let shard = 0; shard * SHARD < next; shard++) {
        window.push([roomId, shard]);
        if (window.length === WINDOW) {
          yield window;
          window = [];
        }
      }
    if (window.length) yield window;
  };
  const route = async (window: Slot[], phrases: boolean) =>
    (
      await Promise.all(
        window.map(([room, shard]) => routeShard(post, room, shard, query, plan, phrases))
      )
    ).filter((row) => row.active.some(Boolean));
  const metadata = txn.objectStore(KEYWORD_SHARDS);
  const higher = new Map<string, Set<number>>();
  const rankWindow = async (rows: Routed[]) => {
    const shards = await Promise.all(
      rows.map(({ room, shard }) => keywordRead<KeywordShard>(metadata, [room, shard]))
    );
    for (let start = 0; start < rows.length; start += 3) {
      const group = rows.slice(start, start + 3);
      const unresolved = await Promise.all(
        group.map(async (row, i) => {
          const shard = shards[start + i];
          if (!shard || weights || !masks) return undefined;
          const cutoff = top.hits.length === RECALL_LIMIT ? top.hits.at(-1) : undefined;
          // Only an already full tier-5 list makes all discarded frequencies irrelevant.
          if (cutoff?.tier === PHRASE_TIER + 1)
            for (const slot of candidates(row)) {
              const title = shard.flags[slot] === KEYWORD_TITLE;
              if (title && !titlesOnly && !query.strict) continue;
              if (
                bitHas(row.full, slot) &&
                (title === cutoff.title ? shard.times[slot]! >= cutoff.ts : title)
              )
                continue;
              const word = slot >>> 5,
                keep = ~(1 << (slot & 31));
              row.active[word] = row.active[word]! & keep;
              row.full[word] = row.full[word]! & keep;
              row.prefix[word] = row.prefix[word]! & keep;
            }
          return resolvePositions(positions, row, plan);
        })
      );
      for (const [i, row] of group.entries()) {
        const shard = shards[start + i];
        if (!shard) continue;
        const unknown = unresolved[i];
        const masked = masks?.get(row.room);
        const skip = higher.get(row.room);
        let fallback: Slot[] = [];
        for (const slot of candidates(row, unknown)) {
          const flag = shard.flags[slot];
          const title = flag === KEYWORD_TITLE;
          const id = row.shard * SHARD + slot;
          if (!flag || (titlesOnly && !title) || masked?.has(id) || skip?.has(id)) continue;
          if (!masks || (unknown && bitHas(unknown, slot))) {
            fallback.push([row.room, id]);
            if (fallback.length === DOC_BATCH) {
              await verifySlots(fallback);
              fallback = [];
            }
            continue;
          }
          let coverage = 0,
            exact = 0;
          for (let j = 0; j < row.strengths.length; j++) {
            const value = (strengths[j] = strengthAt(row.strengths[j], slot));
            coverage += Number(value > 0);
            exact += Number(value === 3);
          }
          const tier = weights
            ? Number(coverage > 0)
            : bitHas(row.full, slot)
              ? PHRASE_TIER + 1
              : bitHas(row.prefix, slot)
                ? PHRASE_TIER
                : coverage === strengths.length
                  ? 2 + Number(exact === coverage)
                  : Number(coverage > 0);
          const promotes =
            !titlesOnly &&
            title &&
            (tier === 3 ||
              (tier === 2 &&
                (!plan.term ||
                  !!(plan.fourLetters && (strengths[0] === 2 || bitHas(row.longer, slot))))));
          if (tier)
            visit(
              {
                key: '',
                title,
                ts: shard.times[slot]!,
                tier,
                score: 0,
                start: 0,
                disk: [row.room, id],
              },
              promotes
            );
          if (top.pending + promoted.pending >= DOC_BATCH) await settle();
        }
        if (fallback.length) await verifySlots(fallback);
      }
    }
  };
  await visitMemory();
  let narrow: Slot[] | undefined = [];
  let retained: Routed[][] | undefined = !query.strict && query.terms.length > 1 ? [] : undefined;
  let retainedBytes = 0;
  for (const window of windows()) {
    const routed = await route(window, true);
    if (retained && routed.length) {
      retainedBytes += (routed.length * (query.terms.length + 2) * SHARD) / 4;
      if (retainedBytes > ROUTED_BYTES) retained = undefined;
      else retained.push(routed);
    }
    if (narrow) {
      const prior = narrow.length;
      collect: for (const row of routed)
        for (const slot of candidates(row)) {
          narrow.push(ref(row, slot));
          if (narrow.length > DOC_BATCH) break collect;
        }
      if (narrow.length <= DOC_BATCH) continue;
      narrow.length = prior;
      if (prior) await verifySlots(narrow);
      narrow = undefined;
    }
    await rankWindow(routed);
    if (top.hits.length === RECALL_LIMIT) retained = undefined;
  }
  if (narrow?.length) await verifySlots(narrow);
  if (top.hits.length < RECALL_LIMIT && (!partial || partial.length)) {
    weights = recallPartialWeights(frequencies, count);
    if (partial)
      for (const { hit, strengths } of partial) {
        score(hit, strengths, weights);
        if (top.pending >= DOC_BATCH) await settle();
      }
    else {
      // Every higher rank fits in top. A second pass resolves partials using the final frequencies.
      for (const { disk } of top.hits)
        if (disk) {
          const [room, id] = disk;
          const slots = higher.get(room) ?? new Set<number>();
          slots.add(id);
          higher.set(room, slots);
        }
      await visitMemory();
      if (retained) for (const page of retained) await rankWindow(page);
      else for (const window of windows()) await rankWindow(await route(window, false));
    }
  }
  await settle();
  promoted.hits.forEach((hit) => {
    hit.promoteTitle = true;
  });
  const ranks = [...new Set([...top.hits, ...promoted.hits])];
  for (let i = 0; i < ranks.length; i += DOC_BATCH)
    await Promise.all(ranks.slice(i, i + DOC_BATCH).map(hydrate));
  /* eslint-enable no-await-in-loop */
  await done;
  return ranks.sort(compareRecallWords).map(({ key, tier, start, score, ts, promoteTitle }) => ({
    key,
    tier,
    start,
    score,
    ts,
    ...(promoteTitle && { promoteTitle }),
  }));
}
