import { CJK_CHAR_PATTERN } from '../../../lib/cjkPattern';

export const KEYWORD_SHARD_SIZE = 2048;
export const KEYWORD_TITLE = 2;
const POSITION_LIMIT = 8192;
// A number marks saturation and counts live contributors until the row is empty.
export type KeywordPositions = Uint8Array | number;
export type PositionChange = { ordinals: readonly number[]; delta: number };
const WORDS = KEYWORD_SHARD_SIZE / 32;
const ORDINAL = 2 ** 32;
export const keywordCjk = new RegExp(`^${CJK_CHAR_PATTERN}`, 'u');
export const keywordTitle = (key: string) => key.startsWith('["title",');
export const reverseKeyword = (word: string) => Array.from(word).reverse().join('');
export const bitHas = (bits: Uint32Array, slot: number) =>
  (bits[slot >>> 5]! & (1 << (slot & 31))) !== 0;
export const bitAdd = (bits: Uint32Array, slot: number) => {
  bits[slot >>> 5] = bits[slot >>> 5]! | (1 << (slot & 31));
};
export function* bitSlots(bits: Uint32Array) {
  for (let i = 0; i < bits.length; i++) {
    let word = bits[i]!;
    while (word) {
      const bit = 31 - Math.clz32(word & -word);
      yield i * 32 + bit;
      word &= word - 1;
    }
  }
}
export type KeywordPosting = Uint16Array | Uint32Array;
export const postingSlots = (row: KeywordPosting) =>
  row.BYTES_PER_ELEMENT === Uint16Array.BYTES_PER_ELEMENT ? row : bitSlots(row as Uint32Array);
export function encodePosting(slots: Set<number>): KeywordPosting {
  if (slots.size <= WORDS * 2) return Uint16Array.from([...slots].sort((a, b) => a - b));
  const bits = new Uint32Array(WORDS);
  slots.forEach((slot) => bitAdd(bits, slot));
  return bits;
}

/** Derived from the matcher's already folded text, also usable to remove an old slot. */
export function keywordRoutes(key: string, folded: string) {
  const post = new Set<string>();
  const title = keywordTitle(key);
  const pos = new Map<string, number[]>();
  for (const [ordinal, word] of folded.trim().split(' ').entries()) {
    if (!word) continue;
    const exact = `w${word}`;
    const occurrences = pos.get(exact);
    if (occurrences) {
      // One excess ordinal is enough to switch the whole row to exact matching.
      if (occurrences.length <= POSITION_LIMIT) occurrences.push(ordinal);
      continue;
    }
    const ordinals = [ordinal];
    pos.set(exact, ordinals);
    post.add(exact);
    if (title) post.add(`t${word}`);
    if (!keywordCjk.test(word)) continue;
    pos.set(`r${reverseKeyword(word)}`, ordinals);
    post.add(`u${word}`);
    for (let at = 0; at < word.length;) {
      const char = String.fromCodePoint(word.codePointAt(at)!);
      for (let n = 0, end = at; n < 3 && end < word.length; n++) {
        end += word.codePointAt(end)! > 0xffff ? 2 : 1;
        post.add(`c${word.slice(at, end)}`);
      }
      at += char.length;
    }
  }
  return { post, pos };
}

// One row contains sorted (slot, word ordinal) occurrences for a single shard.
const positionPair = (slot: number, ordinal: number) => slot * ORDINAL + ordinal;
export const positionSlot = (pair: number) => Math.floor(pair / ORDINAL);
function encodePositions(pairs: number[]) {
  pairs.sort((a, b) => a - b);
  const write = (emit: (value: number) => void) => {
    for (let i = 0, prev = 0; i < pairs.length;) {
      const slot = positionSlot(pairs[i]!);
      let end = i + 1;
      while (end < pairs.length && positionSlot(pairs[end]!) === slot) end++;
      emit(slot - prev);
      emit(end - i);
      for (let ordinal = 0; i < end; i++) {
        const next = pairs[i]! % ORDINAL;
        emit(next - ordinal);
        ordinal = next;
      }
      prev = slot;
    }
  };
  let length = 0;
  write((n) => {
    do length++;
    while ((n >>>= 7));
  });
  const bytes = new Uint8Array(length);
  let at = 0;
  write((n) => {
    for (; n > 127; n >>>= 7) bytes[at++] = (n & 127) | 128;
    bytes[at++] = n;
  });
  return bytes;
}
export function* positionPairs(row: Uint8Array, shift = 0, allowed?: Uint32Array) {
  let at = 0;
  const take = () => {
    let value = 0;
    for (let scale = 1; scale <= 2 ** 28 && at < row.length; scale *= 128) {
      const byte = row[at++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
    throw new Error('Invalid keyword positions');
  };
  for (let slot = 0; at < row.length;) {
    slot += take();
    const count = take();
    if (slot >= KEYWORD_SHARD_SIZE || count === 0) throw new Error('Invalid keyword positions');
    for (let i = 0, ordinal = -shift; i < count; i++) {
      ordinal += take();
      if (ordinal >= 0 && (!allowed || bitHas(allowed, slot))) yield positionPair(slot, ordinal);
    }
  }
}

export function updatePositions(
  previous: KeywordPositions | undefined,
  changes: Map<number, PositionChange>
): KeywordPositions | undefined {
  if (typeof previous === 'number') {
    for (const { delta } of changes.values()) previous += delta;
    return previous || undefined;
  }
  const pairs: number[] = [];
  let documents = 0;
  let last = -1;
  if (previous)
    for (const pair of positionPairs(previous)) {
      const slot = positionSlot(pair);
      if (changes.has(slot)) continue;
      if (slot !== last) {
        documents++;
        last = slot;
      }
      pairs.push(pair);
    }
  let saturated = false;
  changes.forEach(({ ordinals }, slot) => {
    if (!ordinals.length) return;
    documents++;
    if (saturated || pairs.length + ordinals.length > POSITION_LIMIT) saturated = true;
    else ordinals.forEach((ordinal) => pairs.push(positionPair(slot, ordinal)));
  });
  return saturated ? documents : pairs.length ? encodePositions(pairs) : undefined;
}
