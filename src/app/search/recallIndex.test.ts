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

it('keeps title-only matches and accounts for excerpts retained outside the worker', () => {
  const index = new RecallIndex(1000);
  expect(index.put('large', [{ start: 0, text: 'a '.repeat(800) }])).toBe(false);
  expect(index.search('a')).toEqual([]);
  expect(index.put('["title","room","root"]', [{ start: 0, text: 'space' }])).toBe(true);
  expect(index.put('["message","room","reply"]', [{ start: 0, text: 'space' }])).toBe(true);
  expect(index.search('space', true).map(({ key }) => key)).toEqual(['["title","room","root"]']);
});

it('charges once per distinct term, scores repetitions, and releases postings and their charge', () => {
  const index = new RecallIndex(394); // Two 86-byte parts plus three 74-byte postings.
  const repeated = [{ start: 0, text: 'alpha alpha' }];
  expect(index.put('single', [{ start: 0, text: 'alpha bravo' }])).toBe(true);
  expect(index.put('repeated', repeated)).toBe(true);
  expect(index.put('over budget', repeated)).toBe(false);
  expect(index.search('alpha').map(({ key, exact }) => [key, exact])).toEqual([
    ['repeated', true],
    ['single', true],
  ]);
  index.remove('repeated');
  expect(index.search('alpha').map(({ key }) => key)).toEqual(['single']);
  expect(index.put('new', repeated)).toBe(true);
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
