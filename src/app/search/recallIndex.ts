import { mergeRanges, originalRanges, type TextRange } from '../lib/fuzzyMatch';

export type RecallRank = { key: string; start: number };
export type RecallWordRank = RecallRank & { ts: number; tier: number; score: number };
export type RecallIndexPart = { start: number; text: string };
export type QuantizedRecallVector = { vector: Int8Array; scale: number };
export type RecallVectorPart = QuantizedRecallVector & RecallRank & { revision: string };

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const cjkWords =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(['ja', 'zh'], { granularity: 'word' })
    : undefined;
const wordPattern = /[\p{L}\p{M}\p{N}]+/gu;
const matchStrength = (word: string, term: string, title: boolean) => {
  if (word === term) return 3;
  if (cjk.test(term)) return 0;
  if (word.startsWith(term)) return 2;
  return title && word.length >= 3 && term.startsWith(word) ? 1 : 0;
};
const tokenize = (
  passage: string,
  wanted?: ReadonlySet<string>,
  title = false,
  onTerm?: (term: string, start: number) => void
) => {
  const text = passage.normalize('NFKC');
  const terms: string[] = [];
  const matches = wanted && new Map<string, { strength: number; ranges: TextRange[] }>();
  const emit = (term: string, start: number, end: number) => {
    if (!wanted || !matches) {
      onTerm?.(term, start);
      terms.push(term);
      return;
    }
    for (const query of wanted) {
      const strength = matchStrength(term, query, title);
      if (!strength) continue;
      const prior = matches.get(query);
      if (strength === prior?.strength) prior.ranges.push([start, end]);
      else if (!prior || strength > prior.strength)
        matches.set(query, { strength, ranges: [[start, end]] });
    }
  };
  for (const { 0: word, index } of text.matchAll(wordPattern)) {
    if (cjkWords && cjk.test(word)) {
      for (const { segment, index: i, isWordLike } of cjkWords.segment(word)) {
        if (isWordLike) emit(segment.toLowerCase(), index + i, index + i + segment.length);
      }
    } else emit(fold(word), index, index + word.length);
  }
  const ranges = matches
    ? [...matches.values()].flatMap((match) => match.ranges).sort(([a], [b]) => a - b)
    : [];
  if (!ranges.length || text === passage) return { terms, ranges: mergeRanges(ranges) };
  // Decomposed lengths align even when compatibility normalization joins two characters.
  const length = (value: string) => value.normalize('NFKD').length;
  const offset = (at: number) => length(text.slice(0, at));
  const spans = ranges.map(([a, b]): TextRange => [offset(a), offset(b)]);
  return { terms, ranges: originalRanges(passage, spans, length) };
};
export const recallTerms = (text: string) => tokenize(text).terms;
export const recallMatchRanges = (passage: string, terms: ReadonlySet<string>, title = false) =>
  tokenize(passage, terms, title).ranges;
export const recallQueryTerms = (text: string) =>
  [...new Set(recallTerms(text.slice(0, 2000)))].slice(0, 40);
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const limit = 50;

const isTitle = (key: string) => key.startsWith('["title",');
type Put = { key: string; parts: RecallIndexPart[]; ts: number };
type Document = { text: string; offsets: number[]; starts: number[]; size: number; ts: number };

export const PHRASE_TIER = 4;
const phraseFinder = (words: string[], whole: boolean) => {
  const phrase = words.join(' ');
  if (!phrase) return () => -1;
  if (!cjk.test(phrase)) return (text: string) => text.indexOf(` ${phrase}${whole ? ' ' : ''}`);
  // Allow different word boundaries within runs of unspaced script, not within Latin words.
  const pattern = phrase.replace(
    /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) ?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu,
    ' ?'
  );
  const start = cjk.test([...phrase][0] ?? '') ? '' : ' ';
  const end = whole && !cjk.test([...phrase].at(-1) ?? '') ? ' ' : '';
  const re = new RegExp(start + pattern + end, 'u');
  return (text: string) => text.search(re);
};

export const parseRecallQuery = (query: string) => {
  const text = query.slice(0, 2000);
  const required = [...text.matchAll(/"([^"“”]*)"|“([^"“”]*)”/gu)]
    .map((m) => recallTerms(m[1] ?? m[2] ?? ''))
    .filter((phrase) => phrase.length)
    .map((phrase) => phraseFinder(phrase, true));
  const words = recallTerms(text);
  const terms = [...new Set(words)].slice(0, 40).map((term) => ({
    needle: cjk.test(term) ? ` ${term} ` : ` ${term}`,
    exact: ` ${term} `,
    reverse: cjk.test(term)
      ? []
      : Array.from({ length: Math.max(0, term.length - 3) }, (_, i) => ` ${term.slice(0, i + 3)} `),
  }));
  return {
    terms,
    strict: required.length > 0,
    required,
    phrase: words.length > 1 ? phraseFinder(words, false) : undefined,
  };
};
type RecallQuery = ReturnType<typeof parseRecallQuery>;
const folded = (text: string) => ` ${recallTerms(text).join(' ')} `;
const match = (query: RecallQuery, text: string, title: boolean, strengths?: Uint8Array) => {
  const phrase = query.required[0]?.(text) ?? query.phrase?.(text) ?? -1;
  if (query.strict && (phrase < 0 || query.required.some((find) => find(text) < 0)))
    return { tier: 0, at: 0 };
  if (phrase >= 0) return { tier: PHRASE_TIER, at: phrase };
  let coverage = 0;
  let whole = 0;
  let best = 0;
  let at = 0;
  query.terms.forEach(({ needle, exact, reverse }, i) => {
    const found = text.indexOf(needle);
    const tail = needle === exact || text[found + needle.length] === ' ';
    const exactAt = found < 0 || tail ? found : text.indexOf(exact, found + 1);
    const short = found < 0 && title ? reverse.find((word) => text.includes(word)) : undefined;
    const strength = exactAt >= 0 ? 3 : found >= 0 ? 2 : short ? 1 : 0;
    if (strengths) strengths[i] = strength;
    coverage += Number(strength > 0);
    whole += Number(strength === 3);
    if (strength > best) {
      best = strength;
      at = exactAt >= 0 ? exactAt : found >= 0 ? found : text.indexOf(short!);
    }
  });
  const all = coverage === query.terms.length;
  return { tier: !coverage ? 0 : all ? 2 + Number(whole === coverage) : 1, at };
};
export const recallTextTier = (query: RecallQuery, text: string, title = false) =>
  match(query, folded(text), title).tier;
export const compareRecallWords = (a: RecallWordRank, b: RecallWordRank) =>
  b.tier - a.tier ||
  (a.tier === 1 ? b.score - a.score : 0) ||
  Number(isTitle(b.key)) - Number(isTitle(a.key)) ||
  b.ts - a.ts ||
  order(a.key, b.key);

/** One folded document, with offsets back to the original excerpt passages. */
export class RecallIndex {
  private readonly docs = new Map<string, Document>();
  private bytes = 0;

  constructor(private budget = 64 * 1024 * 1024) {}

  remove(key: string) {
    this.bytes -= this.docs.get(key)?.size ?? 0;
    this.docs.delete(key);
  }

  put(key: string, parts: RecallIndexPart[], ts = 0) {
    return this.update([{ key, parts, ts }]).admitted.length > 0;
  }

  update(puts: Put[], budget = this.budget) {
    this.budget = budget;
    for (const { key, parts, ts } of puts) {
      this.remove(key);
      const raw = parts.reduce(
        (body, part) =>
          body.padEnd(part.start) + part.text.slice(Math.max(0, body.length - part.start)),
        ''
      );
      const starts = parts.map((part) => part.start);
      const offsets: number[] = [];
      let offset = 0;
      const terms = tokenize(raw, undefined, false, (term, at) => {
        while (starts[offsets.length] !== undefined && starts[offsets.length]! <= at)
          offsets.push(offset);
        offset += term.length + 1;
      }).terms;
      const text = ` ${terms.join(' ')} `;
      const size = 64 + 2 * (key.length + text.length) + 16 * starts.length;
      if (size > budget && !isTitle(key)) continue;
      this.docs.set(key, { text, starts, offsets, size, ts });
      this.bytes += size;
    }
    const evicted: string[] = [];
    if (this.bytes > budget) {
      const oldest = [...this.docs]
        .filter(([key]) => !isTitle(key))
        .sort(([a, x], [b, y]) => x.ts - y.ts || order(a, b));
      for (const [key] of oldest) {
        if (this.bytes <= budget) break;
        this.remove(key);
        evicted.push(key);
      }
    }
    return { admitted: puts.flatMap(({ key }) => (this.docs.has(key) ? [key] : [])), evicted };
  }

  search(text: string, titlesOnly = false): RecallWordRank[] {
    const query = parseRecallQuery(text);
    if (!query.terms.length) return [];
    const frequencies = new Uint32Array(query.terms.length);
    const strengths = new Uint8Array(query.terms.length);
    const winners: RecallWordRank[] = [];
    const partial: { hit: RecallWordRank; strengths: Uint8Array }[] = [];
    let documents = 0;
    for (const [key, doc] of this.docs) {
      const title = isTitle(key);
      if (titlesOnly && !title) continue;
      documents++;
      const { tier, at } = match(query, doc.text, title, strengths);
      if (!tier) continue;
      if (!query.strict) {
        for (let i = 0; i < frequencies.length; i++) {
          if (tier === PHRASE_TIER || strengths[i]) frequencies[i] = frequencies[i]! + 1;
        }
      }
      const start = doc.starts[doc.offsets.findLastIndex((offset) => offset <= at)] ?? 0;
      const hit = { key, ts: doc.ts, tier, start, score: 0 };
      if (tier === 1) partial.push({ hit, strengths: strengths.slice() });
      winners.push(hit);
    }
    const weights = Array.from(frequencies, (count) => 1 + Math.log((documents + 1) / (count + 1)));
    for (const { hit, strengths: matched } of partial) {
      hit.score = matched.reduce(
        (sum, strength, i) => sum + (strength ? 4096 + strength * weights[i]! : 0),
        0
      );
    }
    return winners.sort(compareRecallWords).slice(0, limit);
  }
}

export function quantizeRecallVector(vector: Float32Array): QuantizedRecallVector {
  let peak = 0;
  for (const value of vector) peak = Math.max(peak, Math.abs(value));
  const norm = Math.hypot(...vector);
  const step = peak / 127;
  return {
    vector: Int8Array.from(vector, (value) => Math.round(value / step)),
    scale: step / norm,
  };
}
export const normalizeRecallQuery = (vector: Float32Array) => {
  const norm = Math.hypot(...vector);
  return Float32Array.from(vector, (value) => value / norm);
};
export const recallCosine = (query: Float32Array, row: QuantizedRecallVector) => {
  let dot = 0;
  for (let i = 0; i < query.length; i++) dot += query[i]! * row.vector[i]!;
  return dot * row.scale;
};

export function rankRecallVectors(
  query: Float32Array,
  rows: RecallVectorPart[],
  previous: (RecallRank & { score: number })[]
) {
  const hits = new Map(previous.map((row) => [row.key, row]));
  for (const row of rows) {
    if (row.vector.length !== query.length) continue;
    const score = recallCosine(query, row);
    if (score <= 0 || score <= (hits.get(row.key)?.score ?? 0)) continue;
    hits.set(row.key, { key: row.key, start: row.start, score });
  }
  return [...hits.values()]
    .sort((a, b) => b.score - a.score || order(a.key, b.key))
    .slice(0, limit);
}
