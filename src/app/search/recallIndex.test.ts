import { expect, it, vi } from 'vitest';
import {
  RecallIndex,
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

it('ranks a literal phrase across overlapping passages above newer scattered words', () => {
  const index = new RecallIndex();
  index.put('scattered', [{ start: 0, text: 'spark and then blue' }], 100);
  index.put('phrase', [
    { start: 0, text: 'The BLUE spa' },
    { start: 6, text: 'UE spark glows' },
  ]);
  index.put('longer', [{ start: 0, text: 'Blue sparkle' }], 200);
  expect(index.search('blue spark').map(({ key }) => key)).toEqual(['phrase', 'longer', 'scattered']);
  expect(index.search('“blué, spark”').map(({ key }) => key)).toEqual(['phrase']);
  expect(index.search('"blue spa').map(({ key }) => key)).toEqual(['longer', 'phrase', 'scattered']);
  expect(index.search('"blue spa"')).toEqual([]);
});

it('matches joined words separately, and ranks their full phrase above scattered words', () => {
  const index = new RecallIndex();
  index.put('joined', [{ start: 0, text: 'mindroom-chat / ISSUE_211' }]);
  index.put('scattered', [{ start: 0, text: 'mindroom and later chat' }], 100);
  expect(index.search('211')[0]?.key).toBe('joined');
  expect(index.search('chat').map(({ key }) => key)).toContain('joined');
  expect(index.search('mindroom-chat').map(({ key }) => key)).toEqual(['joined', 'scattered']);
});

it('requires repeated words in order and ignores segmentation boundaries in CJK phrases', () => {
  const index = new RecallIndex();
  index.put('repeat', [{ start: 0, text: 'Go go north' }]);
  index.put('single', [{ start: 0, text: 'Go north' }]);
  index.put('japanese', [{ start: 0, text: '東京都に到着した' }]);
  expect(index.search('"go go north"').map(({ key }) => key)).toEqual(['repeat']);
  expect(index.search('"東京"').map(({ key }) => key)).toEqual(['japanese']);
});

it('puts the newest equal message first even beyond the result limit', () => {
  const index = new RecallIndex();
  for (let i = 0; i < 60; i++) {
    index.put(`["message","room","${i}"]`, [{ start: 0, text: 'deploy' }], i);
  }
  const results = index.search('deploy');
  expect(results).toHaveLength(50);
  expect(results[0]?.key).toBe('["message","room","59"]');
});

it('keeps an equally relevant older title ahead of more than 50 messages', () => {
  const index = new RecallIndex();
  for (let i = 0; i < 60; i++) {
    index.put(`["message","room","${i}"]`, [{ start: 0, text: 'deploy' }], i + 1);
  }
  const title = '["title","room","root"]';
  index.put(title, [{ start: 0, text: 'deploy' }]);
  expect(index.search('deploy')[0]?.key).toBe(title);
});

it('ranks a rare term above a common term and counts each document once', () => {
  const index = new RecallIndex();
  index.put('a-common', [{ start: 0, text: 'the room' }], 10);
  index.put('b-common', [{ start: 0, text: 'the guide' }], 20);
  index.put('c-rare', [
    { start: 0, text: 'deploy' },
    { start: 700, text: 'deploy' },
    { start: 1400, text: 'deploy' },
  ]);
  expect(index.search('the deploy').map(({ key }) => key)).toEqual([
    'c-rare',
    'b-common',
    'a-common',
  ]);
});

it('puts a full prefix match above an exact match for one rare term', () => {
  const index = new RecallIndex();
  for (let i = 0; i < 30; i++) index.put(`common${i}`, [{ start: 0, text: 'phone' }]);
  index.put('a-partial', [{ start: 0, text: 'deploy' }]);
  index.put('z-full', [{ start: 0, text: 'phones deployed' }]);
  expect(
    index
      .search('phone deploy')
      .slice(0, 2)
      .map(({ key }) => key)
  ).toEqual(['z-full', 'a-partial']);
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
  const index = new RecallIndex(560);
  const put = (key: string, text: string, timestamp: number) =>
    index.put(key, [{ start: 0, text }], timestamp);
  const title = '["title","room","alpha"]';
  put('current', 'sector current', 2);
  put('old', `sector old ${'sample '.repeat(10)}`, 1);
  expect(index.search('old')[0]?.key).toBe('old');
  expect(put('new', `sector new ${'sample '.repeat(10)}`, 3)).toBe(true);
  expect(put(title, 'sector title', 0)).toBe(true);
  expect(index.search('sector').map(({ key }) => key)).toEqual([title, 'new', 'current']);
  expect(put('lateold', `sector old ${'sample '.repeat(10)}`, 0)).toBe(false);
  index.remove('new');
  expect(index.search('new')).toEqual([]);
});

it('matches typed prefixes in titles and messages, with whole words first', () => {
  const index = new RecallIndex();
  index.put('a', [{ start: 0, text: 'Virtualizer' }]);
  index.put('["title","room","alpha"]', [{ start: 0, text: 'Virtualizer guide' }]);
  index.put('z', [{ start: 0, text: 'Virt' }]);
  expect(index.search('virt').map(({ key }) => key)).toEqual([
    'z',
    '["title","room","alpha"]',
    'a',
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
  index.put('forward', [{ start: 0, text: 'Cameras configured' }]);
  index.put('exact', [{ start: 0, text: 'camera config' }]);
  expect(index.search('camera config').map(({ key }) => key)).toEqual(['exact', title, 'forward']);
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
    'ｒｅｌｅａｓｅ',
    'ｎｏｔｅｓ',
    '请检查数据库',
    '再起動手順',
  ]);
  expect(words.flatMap(recallTerms)).toEqual(terms);
});

it('treats empty quotes as ordinary punctuation and keeps nonempty quotes strict', () => {
  const index = new RecallIndex();
  index.put('hit', [{ start: 0, text: 'A blue spark' }]);
  expect(index.search('"" spark').map(({ key }) => key)).toEqual(['hit']);
  expect(index.search('“ ” "blue spark"').map(({ key }) => key)).toEqual(['hit']);
});
