import { mergeRanges, originalRanges, type TextRange } from '../lib/fuzzyMatch';
import { keywordCjk, keywordTitle } from '../event-store/cache/keywordCodec';
import type { KeywordText } from '../event-store/cache/keywordEntries';
import { CJK_CHAR_PATTERN } from '../lib/cjkPattern';
import { recallPassage } from './recallText';

export type RecallRank = { key: string; start: number };
export type RecallWordRank = RecallRank & {
  ts: number;
  tier: number;
  score: number;
  promoteTitle?: true;
};
export type QuantizedRecallVector = { vector: Int8Array; scale: number };
export type RecallVectorPart = QuantizedRecallVector & RecallRank & { revision: string };

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const cjkWords =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(['ja', 'zh'], { granularity: 'word' })
    : undefined;
const wordPattern = new RegExp(
  `${CJK_CHAR_PATTERN}+|(?:(?!${CJK_CHAR_PATTERN})[\\p{L}\\p{M}\\p{N}])+`,
  'gu'
);
const matchStrength = (word: string, term: string, title: boolean) => {
  if (word === term) return 3;
  if (word.startsWith(term)) return 2;
  return title && word.length >= 3 && term.startsWith(word) ? 1 : 0;
};
const tokenize = (text: string, emit: (word: string, start: number, end: number) => void) => {
  for (const { 0: word, index } of text.matchAll(wordPattern)) {
    const term = keywordCjk.test(word) ? word : fold(word);
    if (term) emit(term, index, index + word.length);
  }
};
export const recallTerms = (text: string) => {
  const terms: string[] = [];
  tokenize(text.normalize('NFKC'), (word) => terms.push(word));
  return terms;
};
export const recallMatchRanges = (passage: string, terms: ReadonlySet<string>, title = false) => {
  const text = passage.normalize('NFKC');
  const substrings: TextRange[] = [];
  const matches = new Map<string, { strength: number; ranges: TextRange[] }>();
  tokenize(text, (word, start, end) => {
    const unspaced = keywordCjk.test(word);
    for (const term of terms) {
      if (unspaced) {
        for (let at = word.indexOf(term); term && at >= 0; at = word.indexOf(term, at + 1))
          substrings.push([start + at, start + at + term.length]);
        continue;
      }
      const strength = matchStrength(word, term, title);
      if (!strength) continue;
      const prior = matches.get(term);
      if (strength === prior?.strength) prior.ranges.push([start, end]);
      else if (!prior || strength > prior.strength)
        matches.set(term, { strength, ranges: [[start, end]] });
    }
  });
  const ranges = substrings.concat(...[...matches.values()].map(({ ranges }) => ranges));
  ranges.sort(([a], [b]) => a - b);
  if (!ranges.length || text === passage) return mergeRanges(ranges);
  // Decomposed lengths align even when compatibility normalization joins two characters.
  const length = (value: string) => value.normalize('NFKD').length;
  const offset = (at: number) => length(text.slice(0, at));
  return originalRanges(
    passage,
    ranges.map(([a, b]) => [offset(a), offset(b)]),
    length
  );
};
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const RECALL_LIMIT = 50;
export type RecallPut = { key: string; text: string; starts: number[]; ts: number; stamp?: string };
type Document = KeywordText & { size: number; ts: number; stamp?: string };

// These characters decompose to a starter that cannot compose backward.
const nfkcBoundary =
  /[ -~\u00c0-\u024f\u1100-\u115f\u3041-\u3096\u30a1-\u30fa\uac00-\ud7a3\uff66-\uff9d\p{Unified_Ideograph}]/u;
const normalizeStarts = (raw: string, starts: number[]) => {
  let base = 0;
  let length = 0;
  return starts.map((start) => {
    let cut = start;
    while (cut > base && !nfkcBoundary.test(String.fromCodePoint(raw.codePointAt(cut) ?? 32)))
      cut--;
    length += raw.slice(base, cut).normalize('NFKC').length;
    base = cut;
    return length + raw.slice(base, start).normalize('NFKC').length;
  });
};

export const prepareRecallText = ({ key, text: raw, starts, ts }: RecallPut) => {
  const normalized = raw.normalize('NFKC');
  const normalizedStarts = normalized === raw ? starts : normalizeStarts(raw, starts);
  const offsets: number[] = [];
  let folded = ' ';
  tokenize(normalized, (term, at, end) => {
    const edge = keywordCjk.test(term) ? end - 1 : at;
    while ((normalizedStarts[offsets.length] ?? Infinity) <= edge) {
      const start = normalizedStarts[offsets.length]!;
      offsets.push(start <= at ? folded.length - 1 : folded.length + start - at);
    }
    folded += `${term} `;
  });
  const size = 64 + 2 * (key.length + folded.length) + 16 * starts.length;
  return { folded, starts, offsets, size, ts };
};

export const PHRASE_TIER = 4;
const phraseNeedle = (runs: string[]) =>
  `${keywordCjk.test(runs[0]!) ? '' : ' '}${runs.join(' ')}${keywordCjk.test(runs.at(-1)!) ? '' : ' '}`;

export const parseRecallQuery = (query: string) => {
  const text = query.trim();
  const sample = text.slice(0, 2000);
  const required = [...sample.matchAll(/"([^"“”]*)"|“([^"“”]*)”/gu)]
    .map((m) => recallTerms(m[1] ?? m[2] ?? ''))
    .filter((phrase) => phrase.length)
    .map(phraseNeedle);
  const runs = recallTerms(sample);
  const words = runs.flatMap((run) =>
    cjkWords && keywordCjk.test(run)
      ? Array.from(cjkWords.segment(run), ({ segment }) => segment)
      : [run]
  );
  const terms = [...new Set(words)].slice(0, 40).map((term) => {
    if (keywordCjk.test(term)) return { needle: term, exact: term, reverse: [] };
    const reverse = Array.from(
      { length: Math.max(0, term.length - 3) },
      (_, i) => ` ${term.slice(0, i + 3)} `
    );
    return { needle: ` ${term}`, exact: ` ${term} `, reverse };
  });
  const whole = words.length > 1 ? phraseNeedle(runs) : undefined;
  const anchor = required[0] ?? whole;
  const phrase = anchor ? [text.replace(/["“”]/gu, '').trim(), anchor.trim()] : [];
  return { text, terms, strict: !!required[0], required, whole, prefix: whole?.trimEnd(), phrase };
};
export type RecallQuery = ReturnType<typeof parseRecallQuery>;
export const recallTitlePromotion = (query: RecallQuery) => {
  const term = query.terms.length === 1 ? query.terms[0] : undefined;
  const fourLetters =
    term && /^ ?\p{L}{4}/u.test(term.exact)
      ? { ...query, terms: [{ ...term, reverse: term.reverse.slice(1) }] }
      : undefined;
  return { term, fourLetters };
};
export const recallTermTier = (coverage: number, exact: number, total: number) =>
  coverage === 0 ? 0 : coverage === total ? 2 + Number(exact === coverage) : 1;
const folded = (text: string) => ` ${recallTerms(text).join(' ')} `;
export const matchRecallText = (
  query: RecallQuery,
  text: string,
  title: boolean,
  strengths?: Uint8Array
) => {
  const find = (needle: string | undefined) => (needle ? text.indexOf(needle) : -1);
  if (query.required.some((needle) => !text.includes(needle))) return { tier: 0, at: 0 };
  const whole = find(query.required[0] ?? query.whole);
  if (whole >= 0) return { tier: PHRASE_TIER + 1, at: whole };
  const prefix = find(query.prefix);
  if (prefix >= 0) return { tier: PHRASE_TIER, at: prefix };
  let coverage = 0;
  let wholeWords = 0;
  let best = 0;
  let at = 0;
  query.terms.forEach(({ needle, exact, reverse }, i) => {
    const found = text.indexOf(needle);
    const exactAt = found < 0 || needle === exact ? found : text.indexOf(exact, found);
    const short = found < 0 && title ? reverse.find((word) => text.includes(word)) : undefined;
    const strength = exactAt >= 0 ? 3 : found >= 0 ? 2 : short ? 1 : 0;
    if (strengths) strengths[i] = strength;
    coverage += Number(strength > 0);
    wholeWords += Number(strength === 3);
    if (strength > best) {
      best = strength;
      at = exactAt >= 0 ? exactAt : found >= 0 ? found : text.indexOf(short!);
    }
  });
  return { tier: recallTermTier(coverage, wholeWords, query.terms.length), at };
};
export const recallTextTier = (query: RecallQuery, text: string, title = false) =>
  matchRecallText(query, folded(text), title).tier;
type WordWeight = Pick<RecallWordRank, 'tier' | 'score' | 'ts'>;
export const compareRecallWeight = (
  a: WordWeight,
  b: WordWeight,
  aTitle: boolean,
  bTitle: boolean
) =>
  b.tier - a.tier ||
  (a.tier === 1 ? b.score - a.score : 0) ||
  Number(bTitle) - Number(aTitle) ||
  b.ts - a.ts;
export const compareRecallWords = (a: RecallWordRank, b: RecallWordRank) =>
  compareRecallWeight(a, b, keywordTitle(a.key), keywordTitle(b.key)) || order(a.key, b.key);
export const countRecallMatches = (
  frequencies: Uint32Array,
  strengths: Uint8Array,
  tier: number
) => {
  for (let i = 0; i < frequencies.length; i++)
    if (tier >= PHRASE_TIER || strengths[i]) frequencies[i] = frequencies[i]! + 1;
};
export const recallPartialWeights = (frequencies: Uint32Array, count: number) =>
  Array.from(frequencies, (n) => 1 + Math.log((count + 1) / (n + 1)));
export const recallPartialScore = (strengths: Uint8Array, weights: number[]) =>
  strengths.reduce((sum, value, i) => sum + (value ? 4096 + value * weights[i]! : 0), 0);

/** One folded document, with offsets back to the original excerpt passages. */
export class RecallIndex {
  private readonly docs = new Map<string, Document>();
  private bytes = 0;

  constructor(private budget = 64 * 1024 * 1024) {}

  remove(key: string) {
    this.bytes -= this.docs.get(key)?.size ?? 0;
    this.docs.delete(key);
  }

  update(puts: RecallPut[], budget = this.budget) {
    this.budget = budget;
    const evicted = new Set<string>();
    const trim = () => {
      if (this.bytes <= budget) return;
      const oldest = [...this.docs]
        .filter(([key]) => !keywordTitle(key))
        .sort(([a, x], [b, y]) => x.ts - y.ts || order(a, b));
      for (const [key] of oldest) {
        if (this.bytes <= budget * 0.95) break;
        this.remove(key);
        evicted.add(key);
      }
    };
    for (const put of puts) {
      const { key, stamp } = put;
      this.remove(key);
      const prepared = prepareRecallText(put);
      const { size } = prepared;
      if (size > budget && !keywordTitle(key)) continue;
      this.docs.set(key, { ...prepared, stamp });
      this.bytes += size;
      evicted.delete(key);
      trim();
    }
    trim();
    return {
      admitted: puts.flatMap(({ key }) => (this.docs.has(key) ? [key] : [])),
      evicted: [...evicted],
    };
  }

  documents() {
    return this.docs.entries();
  }

  stamp(key: string) {
    return this.docs.get(key)?.stamp;
  }

  search(query: RecallQuery, titlesOnly = false): RecallWordRank[] {
    if (!query.terms.length) return [];
    const frequencies = new Uint32Array(query.terms.length);
    const strengths = new Uint8Array(query.terms.length);
    const winners: RecallWordRank[] = [];
    const partial: { hit: RecallWordRank; strengths: Uint8Array }[] = [];
    let documents = 0;
    for (const [key, doc] of this.docs) {
      const title = keywordTitle(key);
      if (titlesOnly && !title) continue;
      documents++;
      const { tier, at } = matchRecallText(query, doc.folded, title, strengths);
      if (!tier) continue;
      if (!query.strict) countRecallMatches(frequencies, strengths, tier);
      const start = recallPassage(doc, at);
      const hit = { key, ts: doc.ts, tier, start, score: 0 };
      if (tier === 1) partial.push({ hit, strengths: strengths.slice() });
      winners.push(hit);
    }
    const weights = recallPartialWeights(frequencies, documents);
    for (const { hit, strengths: matched } of partial)
      hit.score = recallPartialScore(matched, weights);
    const ranked = winners.sort(compareRecallWords);
    if (titlesOnly) return ranked.slice(0, RECALL_LIMIT);
    const { term, fourLetters } = recallTitlePromotion(query);
    let remaining = RECALL_LIMIT;
    for (const hit of ranked) {
      if (hit.tier < 2) break;
      if (hit.tier >= PHRASE_TIER || !keywordTitle(hit.key)) continue;
      const text = this.docs.get(hit.key)!.folded;
      if (
        hit.tier === 2 &&
        term &&
        (!fourLetters || !matchRecallText(fourLetters, text, true).tier)
      )
        continue;
      hit.promoteTitle = true;
      if (--remaining === 0) break;
    }
    return ranked.filter((hit, i) => i < RECALL_LIMIT || hit.promoteTitle);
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
    .slice(0, RECALL_LIMIT);
}
