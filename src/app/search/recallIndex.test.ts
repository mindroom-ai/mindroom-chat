import { expect, it, vi } from 'vitest';
import {
  RecallIndex,
  parseRecallQuery,
  quantizeRecallVector,
  recallCosine,
  recallMatchRanges,
  recallTerms,
} from './recallIndex';
import { splitRecallText } from './recallSources';

const fixtureIndex = (budget?: number, Index = RecallIndex) => {
  const index = new Index(budget);
  return {
    put: (key: string, text: string, ts = 0, starts = [0]) =>
      index.update([{ key, text, starts, ts }]).admitted.length > 0,
    search: (text: string, titlesOnly?: boolean) =>
      index.search(parseRecallQuery(text), titlesOnly),
    remove: (key: string) => index.remove(key),
  };
};

it('loads and matches whole folded terms without Intl.Segmenter', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!;
  vi.resetModules();
  Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
  try {
    const { RecallIndex: CompatibleIndex } = await import('./recallIndex');
    const index = fixtureIndex(undefined, CompatibleIndex);
    index.put('note', '検索結果 Café');
    expect(index.search('検索結果 cafe')[0]?.key).toBe('note');
  } finally {
    Object.defineProperty(Intl, 'Segmenter', descriptor);
    vi.resetModules();
  }
});

it('keeps independent replies and the best passage of a long message', () => {
  const index = fixtureIndex();
  index.put('title', 'release checklist');
  index.put(
    'reply',
    `${'generic release checklist '.repeat(26).padEnd(700)}Solstice upload workaround`,
    0,
    [0, 700]
  );
  index.put('another', 'Solstice workaround');
  const results = index.search('solstice upload');
  expect(results[0]).toMatchObject({ key: 'reply', start: 700 });
  expect(results[1]?.key).toBe('another');
  index.remove('reply');
  expect(index.search('upload')).toEqual([]);
});

it('ranks a whole phrase above a newer prefix and scattered words', () => {
  const index = fixtureIndex();
  index.put('scattered', 'spark and then blue', 100);
  index.put('phrase', 'The BLUE spark glows', 0, [0, 6]);
  index.put('longer', 'Blue sparkle', 200);
  expect(index.search('blue spark').map(({ key }) => key)).toEqual([
    'phrase',
    'longer',
    'scattered',
  ]);
  expect(index.search('“blué, spark”').map(({ key }) => key)).toEqual(['phrase']);
  expect(index.search('"blue spa').map(({ key }) => key)).toEqual([
    'longer',
    'phrase',
    'scattered',
  ]);
  expect(index.search('"blue spa"')).toEqual([]);
});

it('matches joined words separately, and ranks their full phrase above scattered words', () => {
  const index = fixtureIndex();
  index.put('joined', 'mindroom-chat / ISSUE_211');
  index.put('scattered', 'mindroom and later chat', 100);
  expect(index.search('211')[0]?.key).toBe('joined');
  expect(index.search('chat').map(({ key }) => key)).toContain('joined');
  expect(index.search('mindroom-chat').map(({ key }) => key)).toEqual(['joined', 'scattered']);
});

it('requires repeated words in order', () => {
  const index = fixtureIndex();
  index.put('repeat', 'Go go north');
  index.put('single', 'Go north');
  expect(index.search('"go go north"').map(({ key }) => key)).toEqual(['repeat']);
});

it.each([
  ['ー', '3ー0'],
  ['京都', '東京都'],
])('finds the quoted substring %s in downloaded text', (term, text) => {
  const index = fixtureIndex();
  index.put('reply', text);
  expect(index.search(`"${term}"`).map(({ key }) => key)).toEqual(['reply']);
});

it('finds the excerpt passage for a late match in an unbroken CJK run', () => {
  const index = fixtureIndex();
  index.put('reply', `${'山'.repeat(866)}紅葉`, 0, [0, 700]);
  expect(index.search('"紅葉"')[0]).toMatchObject({ key: 'reply', start: 700 });
});

it('does not shift a later passage start when normalization composes across an earlier cut', () => {
  const text =
    `${'x'.repeat(699)}ｶﾞ blue `.padEnd(1399, ' filler') + ' blue spark ' + 'tail '.repeat(30);
  const passages = splitRecallText(text);
  const index = fixtureIndex();
  index.put(
    'reply',
    text,
    0,
    passages.map(({ start }) => start)
  );
  const [hit] = index.search('"blue spark"');
  expect(hit?.start).toBe(1400);
  const { start, end } = passages.find((passage) => passage.start === hit?.start)!;
  expect(text.slice(start, end)).toContain('blue spark');
});

const mixedText = 'plain Café Cafe\u0301 … 京都 ｶﾞ 각 한글 😀';
const everySeventhStart = (text: string) =>
  Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => i * 7);

it('maps mixed-script passage cuts like normalizing each complete prefix', () => {
  const text = mixedText.repeat(47);
  const starts = everySeventhStart(text);
  const expected = new RecallIndex();
  expected.update([
    {
      key: 'mixed',
      text: text.normalize('NFKC'),
      starts: starts.map((start) => text.slice(0, start).normalize('NFKC').length),
      ts: 0,
    },
  ]);
  const index = new RecallIndex();
  index.update([{ key: 'mixed', text, starts, ts: 0 }]);
  expect(index['docs'].get('mixed')?.offsets).toEqual(expected['docs'].get('mixed')?.offsets);
});

it.each([mixedText, '山京都', '각', 'Café'])('normalizes linear text for %s', (seed) => {
  const text = `${seed.repeat(500)}…`;
  let normalized = 0;
  const normalize = String.prototype.normalize;
  const spy = vi.spyOn(String.prototype, 'normalize').mockImplementation(function (
    this: string,
    form
  ) {
    if (form === 'NFKC') normalized += this.length;
    return normalize.call(this, form);
  });
  try {
    new RecallIndex().update([{ key: 'long', text, starts: everySeventhStart(text), ts: 0 }]);
  } finally {
    spy.mockRestore();
  }
  expect(normalized).toBeLessThanOrEqual(text.length * 3);
});

it.each([
  { change: 'shrinks', text: `${'ｶﾞ'.repeat(450)}紅葉`, term: '紅葉' },
  {
    change: 'grows',
    text: `${'…'.repeat(20).padEnd(689, 'a')} beacon${' room'.repeat(40)}`,
    term: 'beacon',
  },
])('shows and highlights the match when normalization $change the text', ({ text, term }) => {
  const passages = splitRecallText(text);
  const index = fixtureIndex();
  index.put(
    'reply',
    text,
    0,
    passages.map(({ start }) => start)
  );
  const [hit] = index.search(`"${term}"`);
  expect(hit?.key).toBe('reply');
  const { start, end } = passages.find((passage) => passage.start === hit?.start)!;
  const excerpt = text.slice(start, end);
  expect(excerpt, `excerpt starting at ${start}`).toContain(term);
  expect(recallMatchRanges(excerpt, new Set([term])).map(([a, b]) => excerpt.slice(a, b))).toEqual([
    term,
  ]);
});

it('ranks a contiguous CJK phrase above its dictionary terms apart', () => {
  const index = fixtureIndex();
  index.put('contiguous', '京都旅行');
  index.put('apart', '京都 旅行', 100);
  expect(index.search('京都旅行').map(({ key }) => key)).toEqual(['contiguous', 'apart']);
  expect(index.search('"京都 旅行"').map(({ key }) => key)).toEqual(['apart']);
});

it('requires a whole spaced word next to a CJK substring in a mixed quoted phrase', () => {
  const index = fixtureIndex();
  index.put('mixed', 'AI研究室');
  index.put('longer', 'XAI研究');
  expect(index.search('"AI研究"').map(({ key }) => key)).toEqual(['mixed']);
});

it('highlights each CJK substring inside its run', () => {
  expect(recallMatchRanges('東京都と東京都', new Set(['京都']))).toEqual([
    [1, 3],
    [5, 7],
  ]);
  expect(recallMatchRanges('3ー0', new Set(['ー']))).toEqual([[1, 2]]);
});

it('keeps a Hindi word with a virama together and skips standalone marks', () => {
  const index = fixtureIndex();
  index.put('reply', 'शक्ति');
  expect(index.search('"शक्ति"').map(({ key }) => key)).toEqual(['reply']);
  expect(index.search('"ति"')).toEqual([]);
  expect(recallTerms('\u0301 शक्ति')).toEqual(['शकत']);
});

it('puts the newest equal message first even beyond the result limit', () => {
  const index = fixtureIndex();
  for (let i = 0; i < 60; i++) {
    index.put(`["message","room","${i}"]`, 'deploy', i);
  }
  const results = index.search('deploy');
  expect(results).toHaveLength(50);
  expect(results[0]?.key).toBe('["message","room","59"]');
});

it('keeps an equally relevant older title ahead of more than 50 messages', () => {
  const index = fixtureIndex();
  for (let i = 0; i < 60; i++) {
    index.put(`["message","room","${i}"]`, 'deploy', i + 1);
  }
  const title = '["title","room","root"]';
  index.put(title, 'deploy');
  expect(index.search('deploy')[0]?.key).toBe(title);
});

it('ranks a rare term above a common term and counts each document once', () => {
  const index = fixtureIndex();
  index.put('a-common', 'the room', 10);
  index.put('b-common', 'the guide', 20);
  index.put('c-rare', `${'deploy'.padEnd(700).repeat(2)}deploy`, 0, [0, 700, 1400]);
  expect(index.search('the deploy').map(({ key }) => key)).toEqual([
    'c-rare',
    'b-common',
    'a-common',
  ]);
});

it('puts a full prefix match above an exact match for one rare term', () => {
  const index = fixtureIndex();
  for (let i = 0; i < 30; i++) index.put(`common${i}`, 'phone');
  index.put('a-partial', 'deploy');
  index.put('z-full', 'phones deployed');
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
  const index = fixtureIndex(1000);
  expect(index.put('large', 'a '.repeat(800))).toBe(false);
  expect(index.search('a')).toEqual([]);
  expect(index.put('["title","room","root"]', 'space')).toBe(true);
  expect(index.put('["message","room","reply"]', 'space')).toBe(true);
  expect(index.search('space', true).map(({ key }) => key)).toEqual(['["title","room","root"]']);
});

it('retains titles and new messages under pressure, independent of scan order', () => {
  const index = fixtureIndex(560);
  const { put } = index;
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

it('makes enough space for another document at the eviction watermark', () => {
  const index = new RecallIndex(3000);
  const docs = Array.from({ length: 32 }, (_, i) => ({
    key: String(i).padStart(2, '0'),
    text: 'word',
    starts: [0],
    ts: i,
  }));
  expect(index.update(docs).evicted).toEqual(['00', '01', '02']);
  expect(index.update([{ ...docs[31]!, key: '32', ts: 32 }]).evicted).toEqual([]);
});

it('evicts during a long batch and never reports a readmitted key as evicted', () => {
  const budget = 500;
  const index = new RecallIndex(budget);
  const docs = Array.from({ length: 100 }, (_, i) => ({
    key: String(i).padStart(3, '0'),
    text: 'word',
    starts: [0],
    ts: i,
  }));
  const one = new RecallIndex();
  one.update([docs[0]!]);
  const remove = index.remove.bind(index);
  let peak = 0;
  vi.spyOn(index, 'remove').mockImplementation((key) => {
    peak = Math.max(peak, index['bytes']);
    remove(key);
  });
  const result = index.update([...docs, { ...docs[0]!, ts: docs.length }]);
  expect(peak).toBeLessThanOrEqual(budget + one['bytes']);
  expect(result.admitted).toContain('000');
  expect(result.evicted).not.toContain('000');
  expect(result.evicted.every((key) => !result.admitted.includes(key))).toBe(true);
});

it('matches typed prefixes in titles and messages, with whole words first', () => {
  const index = fixtureIndex();
  index.put('a', 'Virtualizer');
  index.put('["title","room","alpha"]', 'Virtualizer guide');
  index.put('z', 'Virt');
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
  const index = fixtureIndex();
  const title = '["title","room","partial"]';
  index.put('message', 'Cam conf sheet');
  index.put(title, 'Cam conf sheet');
  index.put('forward', 'Cameras configured');
  index.put('exact', 'camera config');
  expect(index.search('camera config').map(({ key }) => key)).toEqual(['exact', title, 'forward']);
  expect(index.search('sheets', true)[0]?.key).toBe(title);
  expect(index.search('coaster')).toEqual([]);
});

it('finds words within unspaced Chinese and Japanese passages', () => {
  const index = fixtureIndex();
  index.put('chinese', '请检查数据库备份是否成功');
  index.put('japanese', '再起動手順を確認してください');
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
  const index = fixtureIndex();
  index.put('hit', 'A blue spark');
  expect(index.search('"" spark').map(({ key }) => key)).toEqual(['hit']);
  expect(index.search('“ ” "blue spark"').map(({ key }) => key)).toEqual(['hit']);
});

it('keeps up to fifty eligible titles beyond the usual cutoff without displacing or reordering hits', () => {
  const index = fixtureIndex();
  const messages = Array.from({ length: 52 }, (_, i) => `reply-${i}`);
  messages.forEach((key, i) => index.put(key, 'Camera is waiting for configuration', i));
  const titles = Array.from({ length: 53 }, (_, i) => `["title","room","root-${i}"]`);
  titles.forEach((key, i) =>
    index.put(key, i === 0 ? 'Camera configuration specs' : 'Cam conf sheet', i)
  );
  expect(index.search('camera configuration').map(({ key }) => key)).toEqual([
    titles[0],
    ...messages.slice(-49).reverse(),
    ...titles.slice(-50).reverse(),
  ]);
  expect(
    index
      .search('camera configuration')
      .filter(({ promoteTitle }) => promoteTitle)
      .map(({ key }) => key)
  ).toEqual(titles.slice(-50).reverse());
  const titleOnly = index.search('camera configuration', true);
  expect(titleOnly.map(({ key }) => key)).toEqual([titles[0], ...titles.slice(-49).reverse()]);
  expect(titleOnly.some(({ promoteTitle }) => promoteTitle)).toBe(false);
});

it.each([
  ['photography', 'Photo lighting notes', 'Pho lunch', 46],
  ['android', 'Andr dev', 'And then lunch', 52],
] as const)(
  'keeps the eligible %s title instead of five newer three-letter hits',
  (query, title, weak, messages) => {
    const index = fixtureIndex();
    const key = '["title","room","eligible"]';
    index.put(key, title);
    for (let i = 0; i < messages; i++) index.put(`reply-${i}`, query, i);
    for (let i = 0; i < 5; i++) index.put(`["title","room","weak-${i}"]`, weak, i + 1);
    const results = index.search(query);
    expect(results).toHaveLength(51);
    expect(results.at(-1)).toMatchObject({ key, tier: 2, promoteTitle: true });
  }
);
