import { expect, it, vi } from 'vitest';
import {
  RecallIndex,
  fuseRecallRanks,
  quantizeRecallVector,
  recallCosine,
  recallMatchRanges,
  recallTerms,
} from './recallIndex';

it('loads and matches whole folded terms without Intl.Segmenter', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!;
  vi.resetModules();
  Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
  try {
    const { RecallIndex: CompatibleIndex } = await import('./recallIndex');
    const index = new CompatibleIndex();
    index.put('note', [{ start: 0, text: '検索結果 Café' }]);
    expect(index.search('検索結果 cafe')[0]?.key).toBe('note');
  } finally {
    Object.defineProperty(Intl, 'Segmenter', descriptor);
    vi.resetModules();
  }
});

it('keeps independent replies and the best passage of a long message', () => {
  const index = new RecallIndex();
  index.put('title', [{ start: 0, text: 'release checklist' }]);
  index.put('reply', [
    { start: 0, text: 'generic release checklist'.repeat(22) },
    { start: 700, text: 'Solstice upload workaround' },
  ]);
  index.put('another', [{ start: 0, text: 'Solstice workaround' }]);
  const results = index.search('solstice upload');
  expect(results[0]).toMatchObject({ key: 'reply', start: 700 });
  expect(results[1]?.key).toBe('another');
  index.remove('reply');
  expect(index.search('upload')).toEqual([]);
});

it('protects exact identifiers and ranks a meaning-only match independently', () => {
  const keyword = [
    { key: 'exact', start: 0, exact: true },
    { key: 'words', start: 0 },
  ];
  const semantic = [
    { key: 'paraphrase', start: 700 },
    { key: 'words', start: 0 },
  ];
  expect(fuseRecallRanks(keyword, semantic).map((row) => [row.key, row.related])).toEqual([
    ['exact', false],
    ['words', false],
    ['paraphrase', true],
  ]);
});

it('quantization retains the ordering and approximates cosine', () => {
  const query = Float32Array.of(1, 0, 0);
  const close = quantizeRecallVector(Float32Array.of(4, 3, 0));
  const far = quantizeRecallVector(Float32Array.of(3, 4, 0));
  expect(recallCosine(query, close)).toBeCloseTo(0.8, 2);
  expect(recallCosine(query, close)).toBeGreaterThan(recallCosine(query, far));
});

it('keeps title-only matches and rejects a single oversized document', () => {
  const index = new RecallIndex(1000);
  expect(index.put('large', [{ start: 0, text: 'a '.repeat(800) }])).toBe(false);
  expect(index.search('a')).toEqual([]);
  expect(index.put('["title","room","root"]', [{ start: 0, text: 'space' }])).toBe(true);
  expect(index.put('["message","room","reply"]', [{ start: 0, text: 'space' }])).toBe(true);
  expect(index.search('space', true).map(({ key }) => key)).toEqual(['["title","room","root"]']);
});

it('retains titles and new messages under pressure, independent of scan order', () => {
  const index = new RecallIndex(520);
  const put = (key: string, text: string, timestamp: number) =>
    index.put(key, [{ start: 0, text }], timestamp);
  const title = '["title","room","alpha"]';
  put('current', 'sector current', 2);
  put('old', `sector old ${'sample '.repeat(10)}`, 1);
  expect(index.search('old')[0]?.key).toBe('old');
  expect(put('new', `sector new ${'sample '.repeat(10)}`, 3)).toBe(true);
  expect(put(title, 'sector title', 0)).toBe(true);
  expect(index.search('sector').map(({ key }) => key)).toEqual([title, 'current', 'new']);
  expect(put('lateold', `sector old ${'sample '.repeat(10)}`, 0)).toBe(false);
  index.remove('new');
  expect(index.search('new')).toEqual([]);
});

it('matches typed prefixes in titles and messages, with whole words first', () => {
  const index = new RecallIndex();
  index.put('a', [{ start: 0, text: 'Virtualizer' }]);
  index.put('["title","room","alpha"]', [{ start: 0, text: 'Virtualizer guide' }]);
  index.put('z', [{ start: 0, text: 'Virt' }]);
  expect(index.search('virt').map(({ key, exact }) => [key, exact])).toEqual([
    ['z', true],
    ['["title","room","alpha"]', false],
    ['a', false],
  ]);
  expect(index.search('virtualiz', true)[0]?.key).toBe('["title","room","alpha"]');
  expect(index.search('irtual')).toEqual([]);
  expect(recallMatchRanges('The vírtualizer', new Set(['virtualiz']))).toEqual([[4, 15]]);
});

it('allows a reverse prefix of at least three characters only for history titles', () => {
  const index = new RecallIndex();
  const title = '["title","room","partial"]';
  index.put('message', [{ start: 0, text: 'Cam conf sheet' }]);
  index.put(title, [{ start: 0, text: 'Cam conf sheet' }]);
  index.put('exact', [{ start: 0, text: 'camera config' }]);
  expect(index.search('camera config').map(({ key }) => key)).toEqual(['exact', title]);
  expect(index.search('sheets', true)[0]?.key).toBe(title);
  expect(index.search('coaster')).toEqual([]);
});

it('finds words within unspaced Chinese and Japanese passages', () => {
  const index = new RecallIndex();
  index.put('chinese', [{ start: 0, text: '请检查数据库备份是否成功' }]);
  index.put('japanese', [{ start: 0, text: '再起動手順を確認してください' }]);
  expect(index.search('数据库').map(({ key }) => key)).toEqual(['chinese']);
  expect(index.search('手順').map(({ key }) => key)).toEqual(['japanese']);
});

it('maps the indexed terms back to their original spelling in mixed text', () => {
  const text = '😀 café Cafe\u0301 ﬁle ™ ｒｅｌｅａｓｅ＿ｎｏｔｅｓ 请检查数据库 再起動手順';
  const terms = recallTerms(text);
  const ranges = recallMatchRanges(text, new Set(terms));
  const words = ranges.map(([start, end]) => text.slice(start, end));
  expect(words).toEqual([
    'café',
    'Cafe\u0301',
    'ﬁle',
    '™',
    'ｒｅｌｅａｓｅ＿ｎｏｔｅｓ',
    '请检查数据库',
    '再起動手順',
  ]);
  expect(words.flatMap(recallTerms)).toEqual(terms);
});
