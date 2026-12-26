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
const matchStrength = (word: string, term: string, title: boolean) => {
  if (word === term) return 3;
  if (cjk.test(term)) return 0;
  if (word.startsWith(term)) return 2;
  return title && word.length >= 3 && term.startsWith(word) ? 1 : 0;
};
const tokenize = (passage: string, wanted?: ReadonlySet<string>, title = false) => {
  const text = passage.normalize('NFKC');
  const terms: string[] = [];
  const matches = wanted && new Map<string, { strength: number; ranges: TextRange[] }>();
  const emit = (term: string, start: number, end: number) => {
    if (!wanted || !matches) {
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
// Prefer coverage, then exact words, then forward prefixes (at most 40 terms).
const TERM_MATCH = 4096;
const EXACT_MATCH = TERM_MATCH + 64;
const PREFIX_MATCH = TERM_MATCH + 1;

const isTitle = (key: string) => key.startsWith('["title",');
type Put = { key: string; parts: RecallIndexPart[]; ts: number };
type Document = { parts: RecallIndexPart[]; size: number; ts: number };

/** Passages keep folded, space-delimited words so matching can scan strings without tokenizing again. */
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
      const folded = parts.map(({ start, text }) => ({
        start,
        text: ['', ...recallTerms(text), ''].join(' '),
      }));
      const size = 2 * key.length + folded.reduce((n, { text }) => n + 64 + 2 * text.length, 0);
      if (size > budget && !isTitle(key)) continue;
      this.docs.set(key, { parts: folded, size, ts });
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

  search(query: string, titlesOnly = false): RecallRank[] {
    const terms = recallQueryTerms(query).map((term) => {
      const forward = !cjk.test(term);
      return {
        needle: forward ? ` ${term}` : ` ${term} `,
        exact: ` ${term} `,
        forward,
        reverse: forward
          ? Array.from(
              { length: Math.max(0, term.length - 3) },
              (_, i) => ` ${term.slice(0, i + 3)} `
            )
          : [],
      };
    });
    if (!terms.length) return [];
    const winners: (RecallRank & { score: number })[] = [];
    for (const [key, { parts }] of this.docs) {
      const title = isTitle(key);
      if (titlesOnly && !title) continue;
      let best = 0;
      let start = 0;
      for (const part of parts) {
        let score = 0;
        for (const { needle, exact, forward, reverse } of terms) {
          const at = part.text.indexOf(needle);
          if (at >= 0) {
            score +=
              !forward || part.text[at + needle.length] === ' ' || part.text.includes(exact, at + 1)
                ? EXACT_MATCH
                : PREFIX_MATCH;
          } else if (title && reverse.some((short) => part.text.includes(short)))
            score += TERM_MATCH;
        }
        if (score > best) {
          best = score;
          start = part.start;
        }
      }
      if (best)
        winners.push({
          key,
          start,
          score: best,
          exact: terms.length === 1 && best === EXACT_MATCH,
        });
    }
    return winners.sort((a, b) => b.score - a.score || order(a.key, b.key)).slice(0, limit);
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
