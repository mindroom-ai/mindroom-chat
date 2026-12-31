import {
  getKeywordRoom,
  keywordRead,
  keywordGateCurrent,
  KEYWORD_BY_KEY,
  type KeywordDoc,
  type KeywordShard,
  type KeywordText,
} from '../event-store/cache/keywordAccess';
import { requestResult, transactionComplete } from '../event-store/cache/keywordAccess';
import {
  KEYWORD_DOCS,
  KEYWORD_POS,
  KEYWORD_POST,
  KEYWORD_SHARDS,
  KEYWORD_STATE,
} from '../event-store/cache/keywordAccess';
import {
  bitAdd,
  bitHas,
  bitSlots,
  KEYWORD_SHARD_SIZE as SHARD,
  KEYWORD_TILE_SIZE as TILE,
  positionPairs,
  positionSlot,
  postingSlots,
  reverseKeyword,
  type KeywordPosting,
} from '../event-store/cache/keywordAccess';
import {
  compareRecallWords,
  isRecallTitle,
  matchRecallText,
  PHRASE_TIER,
  RECALL_LIMIT,
  type RecallIndex,
  type RecallQuery,
  type RecallWordRank,
} from './recallIndex';

const WINDOW = 8;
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
  type Effect = (slot: number, word: string) => void;
  const tasks = new Map<string, Route & { effects: Effect[] }>();
  const add = (route: Route, effect: Effect) => {
    const key = routeKey(route);
    const task = tasks.get(key);
    if (task) task.effects.push(effect);
    else tasks.set(key, { ...route, effects: [effect] });
  };
  const active = bits();
  const longer = bits();
  const strengths = query.terms.map(() => new Uint32Array(SHARD / 16));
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
  const list = [...tasks.values()];
  const read = async ({ word, prefix, contains, effects }: (typeof list)[number]) => {
    const key: RowKey = [room, shard, word];
    const apply = (word: string, value: KeywordPosting) => {
      if (contains && !word.includes(contains, 1)) return;
      for (const slot of postingSlots(value)) {
        bitAdd(active, slot);
        effects.forEach((effect) => effect(slot, word));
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
  const matched = new Uint32Array(TILE / 32);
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

async function resolveClause(
  store: IDBObjectStore,
  routed: Routed,
  clause: Clause,
  candidates: Uint32Array,
  unknown: Uint32Array
) {
  const { room, shard } = routed;
  if (!clause.positions.length) return;
  for (let local = 0; local < SHARD; local += TILE) {
    const from = local / 32;
    const allowed = candidates.slice(from, from + TILE / 32);
    if (!allowed.some(Boolean)) continue;
    const fallback = () => {
      allowed.forEach((value, i) => {
        unknown[from + i] = unknown[from + i]! | value;
      });
    };
    if (clause.positions.length > 64) {
      fallback();
      continue;
    }
    const tile = (shard * SHARD + local) / TILE;
    const routes = new Map(clause.positions.map((route) => [routeKey(route), route]));
    // One tile at a time. A wide lexical edge uses the bounded exact matcher fallback.
    // eslint-disable-next-line no-await-in-loop
    const found = await Promise.all(
      [...routes].map(async ([name, { word, prefix }]) => {
        const key: RowKey = [room, tile, word];
        const value = prefix
          ? (await readPrefix<Uint8Array>(store, key, 16)).map(({ value }) => value)
          : [await keywordRead<Uint8Array>(store, key)].filter((row): row is Uint8Array => !!row);
        return [name, value] as const;
      })
    );
    if (found.some(([, rows]) => rows.length === 16)) {
      fallback();
      continue;
    }
    const byRoute = new Map(found);
    const matched = joinPositions(
      clause.positions.map((route) => byRoute.get(routeKey(route))!),
      allowed
    );
    candidates.set(matched, from);
  }
}

type Rank = RecallWordRank & { disk?: [string, number] };
const passage = (text: KeywordText, at: number) =>
  text.starts[text.offsets.findLastIndex((offset) => offset <= at)] ?? 0;
function offer(top: Rank[], hit: Rank) {
  let lo = 0,
    hi = top.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareRecallWords(hit, top[mid]!) < 0) hi = mid;
    else lo = mid + 1;
  }
  if (lo >= RECALL_LIMIT) return;
  top.splice(lo, 0, hit);
  if (top.length > RECALL_LIMIT) top.pop();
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
  const masked = await Promise.all(
    [...shadows].map(async (key) => {
      const [, room] = JSON.parse(key) as [string, string];
      return (
        activeRooms.has(room) &&
        (!titlesOnly || isRecallTitle(key)) &&
        (await requestResult(byKey.getKey([room, key]))) !== undefined
      );
    })
  );
  let count =
    manifests.reduce((n, state) => n + (titlesOnly ? state.titles : state.count), 0) -
    masked.filter(Boolean).length;
  const plan = planQuery(query, titlesOnly);
  const frequencies = new Uint32Array(query.terms.length);
  const strengths = new Uint8Array(query.terms.length);
  const top: Rank[] = [];
  const promoted: Rank[] = [];
  let partial: { hit: Rank; strengths: Uint8Array }[] = [];
  let overflow = false;
  const visit = (hit: Rank, promotes: boolean, values: Uint8Array) => {
    if (!hit.tier) return;
    if (!query.strict)
      for (let i = 0; i < values.length; i++) {
        if (values[i] || hit.tier >= PHRASE_TIER) frequencies[i] = frequencies[i]! + 1;
      }
    if (hit.tier === 1) {
      if (!overflow && top.length < RECALL_LIMIT) {
        if (partial.length === PARTIAL_CACHE) {
          overflow = true;
          partial = [];
        } else partial.push({ hit, strengths: values.slice() });
      }
    } else {
      offer(top, hit);
      if (promotes) offer(promoted, hit);
    }
  };
  const verify = (key: string, ts: number, text: KeywordText) => {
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
    visit({ key, ts, tier, start: passage(text, at), score: 0 }, promotes, strengths);
  };
  for (const [key, doc] of memory.documents()) {
    if (titlesOnly && !isRecallTitle(key)) continue;
    count++;
    verify(key, doc.ts, doc);
  }
  const read = (room: string, slot: number) => keywordRead<KeywordDoc>(docs, [room, slot]);
  const windows = function* () {
    let window: [string, number][] = [];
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
  const route = (window: [string, number][], phrases: boolean) =>
    Promise.all(window.map(([room, shard]) => routeShard(post, room, shard, query, plan, phrases)));
  const meta = (row: Routed) =>
    keywordRead<KeywordShard>(txn.objectStore(KEYWORD_SHARDS), [row.room, row.shard]);
  const candidates = function* (row: Routed) {
    for (const slot of bitSlots(row.active))
      if (
        bitHas(row.full, slot) ||
        bitHas(row.prefix, slot) ||
        (!query.strict && row.strengths.some((column) => strengthAt(column, slot)))
      )
        yield slot;
  };
  /* eslint-disable no-await-in-loop */
  for (const window of windows()) {
    const routed = await route(window, true);
    const narrow: [string, number][] = [];
    outer: for (const row of routed)
      for (const slot of candidates(row)) {
        narrow.push([row.room, row.shard * SHARD + slot]);
        if (narrow.length > DOC_BATCH) break outer;
      }
    if (narrow.length <= DOC_BATCH) {
      const rows = await Promise.all(narrow.map(([room, slot]) => read(room, slot)));
      rows.forEach((doc) => {
        if (doc && !shadows.has(doc.entry.key)) verify(doc.entry.key, doc.entry.timestamp, doc);
      });
      continue;
    }
    for (const row of routed) {
      if (!row.active.some(Boolean)) continue;
      const shard = await meta(row);
      if (!shard) continue;
      const unknown = bits();
      for (const clause of plan.full)
        await resolveClause(positions, row, clause, row.full, unknown);
      if (plan.prefix) await resolveClause(positions, row, plan.prefix, row.prefix, unknown);
      let fallback: number[] = [];
      const verifyFallback = async () => {
        const decoded = await Promise.all(fallback.map((slot) => read(row.room, slot)));
        decoded.forEach((doc) => {
          if (doc && !shadows.has(doc.entry.key)) verify(doc.entry.key, doc.entry.timestamp, doc);
        });
        fallback = [];
      };
      for (const slot of bitSlots(row.active)) {
        const key = shard.keys[slot];
        if (!key || shadows.has(key) || (titlesOnly && !isRecallTitle(key))) continue;
        const id = row.shard * SHARD + slot;
        if (bitHas(unknown, slot)) {
          fallback.push(id);
          if (fallback.length === DOC_BATCH) await verifyFallback();
          continue;
        }
        let coverage = 0,
          exact = 0;
        if (!query.strict)
          for (let i = 0; i < strengths.length; i++) {
            const value = (strengths[i] = strengthAt(row.strengths[i], slot));
            coverage += Number(value > 0);
            exact += Number(value === 3);
          }
        const tier = bitHas(row.full, slot)
          ? 5
          : bitHas(row.prefix, slot)
            ? 4
            : !coverage
              ? 0
              : coverage === strengths.length
                ? 2 + Number(exact === coverage)
                : 1;
        if (!tier) continue;
        const title = isRecallTitle(key);
        const promotes =
          !titlesOnly &&
          title &&
          (tier === 3 ||
            (tier === 2 &&
              (!plan.term ||
                !!(plan.fourLetters && (strengths[0] === 2 || bitHas(row.longer, slot))))));
        visit(
          { key, ts: shard.times[slot]!, tier, score: 0, start: 0, disk: [row.room, id] },
          promotes,
          strengths
        );
      }
      if (fallback.length) await verifyFallback();
    }
  }
  if (top.length < RECALL_LIMIT && (partial.length || overflow)) {
    const weights = Array.from(frequencies, (n) => 1 + Math.log((count + 1) / (n + 1)));
    const score = (hit: Rank, values: Uint8Array) => {
      hit.score = values.reduce(
        (sum, value, i) => sum + (value ? 4096 + value * weights[i]! : 0),
        0
      );
      offer(top, hit);
    };
    if (!overflow) partial.forEach(({ hit, strengths }) => score(hit, strengths));
    else {
      // With fewer than fifty higher ranks, every phrase hit is already in top.
      const higher = new Set(top.map(({ key }) => key));
      for (const [key, doc] of memory.documents()) {
        if (higher.has(key) || (titlesOnly && !isRecallTitle(key))) continue;
        const { tier, at } = matchRecallText(query, doc.folded, isRecallTitle(key), strengths);
        if (tier === 1)
          score({ key, ts: doc.ts, tier, start: passage(doc, at), score: 0 }, strengths);
      }
      for (const window of windows())
        for (const row of await route(window, false)) {
          if (!row.active.some(Boolean)) continue;
          const shard = await meta(row);
          if (!shard) continue;
          for (const slot of bitSlots(row.active)) {
            const key = shard.keys[slot];
            if (!key || higher.has(key) || shadows.has(key) || (titlesOnly && !isRecallTitle(key)))
              continue;
            for (let i = 0; i < strengths.length; i++)
              strengths[i] = strengthAt(row.strengths[i], slot);
            if (!strengths.some(Boolean)) continue;
            score(
              {
                key,
                ts: shard.times[slot]!,
                tier: 1,
                start: 0,
                score: 0,
                disk: [row.room, row.shard * SHARD + slot],
              },
              strengths
            );
          }
        }
    }
  }
  const selected = new Map(top.map((hit) => [hit.key, hit]));
  promoted.forEach((hit) => {
    hit.promoteTitle = true;
    selected.set(hit.key, hit);
  });
  const ranks = [...selected.values()].sort(compareRecallWords);
  for (let i = 0; i < ranks.length; i += DOC_BATCH)
    await Promise.all(
      ranks.slice(i, i + DOC_BATCH).map(async (hit) => {
        if (!hit.disk) return;
        const doc = await read(...hit.disk);
        if (!doc) throw new Error('Missing keyword winner');
        const { tier, at } = matchRecallText(query, doc.folded, isRecallTitle(hit.key));
        if (tier !== hit.tier) throw new Error('Inconsistent keyword winner');
        hit.start = passage(doc, at);
      })
    );
  /* eslint-enable no-await-in-loop */
  await done;
  return ranks.map(({ key, tier, start, score, ts, promoteTitle }) => ({
    key,
    tier,
    start,
    score,
    ts,
    ...(promoteTitle && { promoteTitle }),
  }));
}
