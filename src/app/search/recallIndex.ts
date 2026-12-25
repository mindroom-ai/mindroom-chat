import { mergeRanges, originalRanges, type TextRange } from '../lib/fuzzyMatch';

export type RecallRank = { key: string; start: number; exact?: boolean };
export type RecallRankedHit = RecallRank & { related: boolean };
export type RecallIndexPart = { start: number; text: string };
export type QuantizedRecallVector = { vector: Int8Array; scale: number };
export type RecallVectorPart = QuantizedRecallVector & RecallRank & { revision: string };

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const cjkWords =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(['ja', 'zh'], { granularity: 'word' })
    : undefined;
const wordPattern = /[\p{L}\p{M}\p{N}]+(?:[_-][\p{L}\p{M}\p{N}]+)*/gu;
const tokenize = (passage: string, wanted?: ReadonlySet<string>) => {
  const text = passage.normalize('NFKC');
  const terms: string[] = [];
  const ranges: TextRange[] = [];
  const emit = (term: string, start: number, end: number) => {
    if (!wanted) terms.push(term);
    else if (wanted.has(term)) ranges.push([start, end]);
  };
  for (const { 0: word, index } of text.matchAll(wordPattern)) {
    if (cjkWords && cjk.test(word)) {
      for (const { segment, index: i, isWordLike } of cjkWords.segment(word)) {
        if (isWordLike) emit(segment.toLowerCase(), index + i, index + i + segment.length);
      }
    } else emit(fold(word), index, index + word.length);
  }
  if (!ranges.length || text === passage) return { terms, ranges: mergeRanges(ranges) };
  // Decomposed lengths align even when compatibility normalization joins two characters.
  const length = (value: string) => value.normalize('NFKD').length;
  const offset = (at: number) => length(text.slice(0, at));
  const spans = ranges.map(([a, b]): TextRange => [offset(a), offset(b)]);
  return { terms, ranges: originalRanges(passage, spans, length) };
};
export const recallTerms = (text: string) => tokenize(text).terms;
export const recallMatchRanges = (passage: string, terms: ReadonlySet<string>) =>
  tokenize(passage, terms).ranges;
export const recallQueryTerms = (text: string) =>
  [...new Set(recallTerms(text.slice(0, 2000)))].slice(0, 40);
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const limit = 50;

type Part = RecallRank & { length: number; textBytes: number; terms: string[] };
const partCost = (part: Part) =>
  64 + part.textBytes + part.terms.reduce((bytes, term) => bytes + 64 + term.length * 2, 0);

/** The worker keeps postings and lengths, not a second copy of the body. */
export class RecallIndex {
  private readonly terms = new Map<string, Map<Part, number>>();
  private readonly docs = new Map<string, Part[]>();
  private length = 0;
  private partCount = 0;
  private bytes = 0;

  constructor(private readonly budget = 24 * 1024 * 1024) {}

  remove(key: string) {
    for (const part of this.docs.get(key) ?? []) {
      for (const term of part.terms) {
        const posting = this.terms.get(term)!;
        posting.delete(part);
        if (!posting.size) this.terms.delete(term);
      }
      this.length -= part.length;
      this.partCount--;
      this.bytes -= partCost(part);
    }
    this.docs.delete(key);
  }

  put(key: string, parts: RecallIndexPart[]) {
    this.remove(key);
    const next = parts.map(({ start, text }) => {
      const tokens = recallTerms(text);
      const counts = new Map<string, number>();
      for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1);
      const terms = [...counts.keys()];
      const part = { key, start, length: tokens.length, textBytes: text.length * 2, terms };
      return { part, counts };
    });
    const size = next.reduce((sum, { part }) => sum + partCost(part), 0);
    if (this.bytes + size > this.budget) return false;
    this.bytes += size;
    this.docs.set(
      key,
      next.map(({ part }) => part)
    );
    for (const { part, counts } of next) {
      this.length += part.length;
      this.partCount++;
      for (const [term, count] of counts) {
        const postings = this.terms.get(term) ?? new Map();
        this.terms.set(term, postings);
        postings.set(part, count);
      }
    }
    return true;
  }

  search(query: string, titlesOnly = false): RecallRank[] {
    const terms = recallQueryTerms(query);
    const average = Math.max(1, this.length / Math.max(1, this.partCount));
    const scores = new Map<Part, number>();
    for (const term of terms) {
      const postings = this.terms.get(term);
      if (!postings) continue;
      const idf = Math.log1p((this.partCount - postings.size + 0.5) / (postings.size + 0.5));
      for (const [part, count] of postings) {
        if (titlesOnly && !part.key.startsWith('["title",')) continue;
        const normalization = 1.2 * (0.25 + (0.75 * part.length) / average);
        scores.set(part, (scores.get(part) ?? 0) + (idf * count * 2.2) / (count + normalization));
      }
    }
    const winners = new Map<string, RecallRank & { score: number }>();
    const exact = terms.length === 1;
    for (const [part, score] of scores) {
      if (score > (winners.get(part.key)?.score ?? 0))
        winners.set(part.key, { key: part.key, start: part.start, score, exact });
    }
    return [...winners.values()]
      .sort((a, b) => b.score - a.score || order(a.key, b.key))
      .slice(0, limit);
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

export const fuseRecallRanks = (word: RecallRank[], meaning: RecallRank[]): RecallRankedHit[] => {
  const hits = new Map<string, RecallRankedHit & { score: number }>();
  word.forEach((entry, rank) =>
    hits.set(entry.key, { ...entry, related: false, score: 1 / (61 + rank) })
  );
  meaning.forEach((entry, rank) => {
    const previous = hits.get(entry.key);
    if (previous) previous.score += 1 / (61 + rank);
    else hits.set(entry.key, { ...entry, related: true, score: 1 / (61 + rank) });
  });
  return [...hits.values()].sort(
    (a, b) => Number(!!b.exact) - Number(!!a.exact) || b.score - a.score || order(a.key, b.key)
  );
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
