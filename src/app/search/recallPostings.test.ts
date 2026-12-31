import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { openCacheStore } from '../event-store/cache/db/cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from '../event-store/cache/db/cacheStoreSaves';
import { recallRawEvidence } from '../event-store/cache/recallEvidence';
import {
  beginKeywordRoom,
  commitKeywordPage,
  openKeywordGate,
} from '../event-store/cache/db/cacheStoreKeywords';
import { parseRecallQuery, prepareRecallText, RecallIndex, type RecallPut } from './recallIndex';
import { recallTargetKey } from '../event-store/cache/keywordEntries';
import { KeywordSnapshot } from '../event-store/cache/keywordSnapshot';
import { searchRecallPostings } from './recallPostings';

function fixture(
  room: string,
  id: string,
  text: string,
  ts = 0,
  kind: 'message' | 'title' = 'message',
  starts = [0]
) {
  const key = recallTargetKey(kind, room, id);
  const raw = {
    event_id: id,
    room_id: room,
    type: 'm.room.message',
    origin_server_ts: ts,
    sender: '@writer:example.test',
    content: { msgtype: 'm.text', body: text },
  };
  return {
    raw,
    put: { key, ts, starts, text },
    entry: {
      key,
      kind,
      roomId: room,
      eventId: id,
      sourceIds: [id],
      sender: raw.sender,
      timestamp: ts,
      revision: id,
      encrypted: false,
      stamp: id,
      text,
    },
  };
}

async function seedRoom(
  db: IDBDatabase,
  session: string,
  gate: string,
  room: string,
  rows: ReturnType<typeof fixture>[]
) {
  await saveRoomEventsToCacheCommitted(
    session,
    room,
    rows.map(({ raw }) => raw)
  );
  let state = (await beginKeywordRoom(db, gate, room, 'projection', () => true))!;
  for (let start = 0; start < rows.length; start += 24) {
    const page = rows.slice(start, start + 24).map(({ raw, put, entry }) => ({
      ...prepareRecallText(put),
      entry,
      proof: new Map([[raw.event_id, recallRawEvidence(raw)!]]),
    }));
    // eslint-disable-next-line no-await-in-loop
    state = (await commitKeywordPage(db, gate, state, [], page, null))!.state;
  }
  return [room, state.epoch] as const;
}

async function setupPostings(session: string, groups: [string, ReturnType<typeof fixture>[]][]) {
  const db = (await openCacheStore(session))!;
  const gate = (await openKeywordGate(db))!;
  const rooms = new Map(
    await Promise.all(groups.map(([room, rows]) => seedRoom(db, session, gate, room, rows)))
  );
  return { rooms, snapshot: new KeywordSnapshot(db, gate) };
}

const oracleIndex = (puts: RecallPut[]) => {
  const oracle = new RecallIndex(Infinity);
  oracle.update(puts);
  return oracle;
};

it.each([1, 10])(
  'merges real disk and RAM ranks across %s plaintext room partitions',
  async (partitions) => {
    const session = `mixed-keyword-search-${partitions}`;
    const roomIds = Array.from({ length: partitions }, (_, i) => `!plain${i}:example.test`);
    const privateRoom = '!encrypted:example.test';
    const entries = Array.from({ length: 390 }, (_, i) => {
      const disk = i % 3 !== 0;
      const id = `$event${i}`;
      const text = [
        'separate amber and neptune words',
        'near amber',
        'nebula',
        'amber neptunes',
        'Ａｍｂｅｒ neptune',
        '猫の生活🌺日本語と猫',
        'season carnival',
        'carn',
        'car',
        '𠀀𠁠北欧東南 青い海と空',
        'test ' + 'amber '.repeat(500) + 'distant neptune',
      ][i % 11]!;
      const kind = i % 5 === 0 ? ('title' as const) : ('message' as const);
      const room = disk ? roomIds[Math.floor(i / 3) % partitions]! : privateRoom;
      const starts = [0, 10, 25, 720].filter((at) => at < text.length);
      return { disk, ...fixture(room, id, text, i % 7, kind, starts) };
    });
    const { snapshot, rooms } = await setupPostings(
      session,
      roomIds.map((room) => [room, entries.filter(({ raw }) => raw.room_id === room)])
    );
    const memory = new RecallIndex(Infinity);
    memory.update(entries.filter(({ disk }) => !disk).map(({ put }) => put));
    const oracle = oracleIndex(entries.map(({ put }) => put));
    const inputs = [
      'nep',
      'amber neptune',
      'nebu amber missing',
      '"amber neptune"',
      '"amber neptune" "separate amber"',
      '"amber amber amber amber amber"',
      '"amber distant"',
      '生活 猫',
      '𠁠北欧東',
      '"東南 青い海"',
      'carnival',
      '海と空',
      `${'unused '.repeat(47)}amber`,
      'amber distant nep',
      'ca',
      '"amber neptune" cat',
    ];
    const results = await Promise.all(
      inputs.flatMap((input) =>
        [false, true].map(async (titlesOnly) => {
          const query = parseRecallQuery(input);
          return {
            input,
            titlesOnly,
            actual: await searchRecallPostings(
              snapshot,
              rooms,
              memory,
              new Set(),
              query,
              titlesOnly
            ),
            expected: oracle.search(query, titlesOnly),
          };
        })
      )
    );
    for (const { input, titlesOnly, actual, expected } of results)
      expect(actual, `${input} (${titlesOnly})`).toEqual(expected);
  }
);

it('settles a lexical tie that becomes the cutoff after a better hit displaces it', async () => {
  const session = 'keyword-cutoff';
  const room = '!cutoff:example.test';
  const entries = [
    ...Array.from({ length: 48 }, (_, i) => fixture(room, `$later${i}`, 'granite', 2)),
    fixture(room, '$z', 'granite', 1),
    fixture(room, '$a', 'granite', 1),
    ...Array.from({ length: 20 }, (_, i) => fixture(room, `$lower${i}`, 'granite')),
    fixture(room, '$newest', 'granite', 3),
  ];
  const { snapshot, rooms } = await setupPostings(session, [[room, entries]]);
  const query = parseRecallQuery('granite');
  const oracle = oracleIndex(entries.map(({ put }) => put));
  const stamps = new Map<string, string>();
  const ranks = await searchRecallPostings(
    snapshot,
    rooms,
    new RecallIndex(),
    new Set(),
    query,
    false,
    { stamps }
  );
  expect(ranks).toEqual(oracle.search(query));
  expect(ranks.at(-1)?.key).toBe(entries[49]!.put.key);
  expect(stamps).toEqual(
    new Map(
      ranks.map(({ key }) => [key, entries.find(({ entry }) => entry.key === key)!.entry.stamp])
    )
  );
});

it.each([2, 4097])(
  'scores shadowed fallback and partial matches exactly with %s masks',
  async (size) => {
    const session = `keyword-shadow-${size}`;
    const room = '!shadow:example.test';
    const entries = Array.from({ length: 330 }, (_, i) =>
      fixture(
        room,
        `$shadow${i}`,
        i < 2
          ? 'quartz blue'
          : i === 2
            ? `${'quartz '.repeat(8300)}blue`
            : i % 3
              ? 'quartz'
              : 'bluebells',
        i % 7,
        i % 4 === 0 ? 'title' : 'message',
        i === 2 ? [0, 49800] : [0]
      )
    );
    const shadowed = entries.slice(0, 2).map(({ put }) => put.key);
    const shadows = new Set([
      ...shadowed,
      ...Array.from({ length: size - 2 }, (_, i) =>
        recallTargetKey('message', '!other:example.test', `$unused${i}`)
      ),
    ]);
    const replacements: RecallPut[] = [
      { ...entries[0]!.put, text: 'bluebells elsewhere', ts: 20 },
      fixture('!memory:example.test', '$ram', 'quartz blue', 10).put,
    ];
    const { snapshot, rooms } = await setupPostings(session, [[room, entries]]);
    const memory = new RecallIndex();
    memory.update(replacements);
    const oracle = oracleIndex([...entries.slice(2).map(({ put }) => put), ...replacements]);
    for (const input of ['quartz blue absent', '"quartz blue"', 'blue']) {
      const query = parseRecallQuery(input);
      // eslint-disable-next-line no-await-in-loop
      expect(await searchRecallPostings(snapshot, rooms, memory, shadows, query, false)).toEqual(
        oracle.search(query)
      );
    }
  }
);

it('verifies a wide phrase prefix without admitting intervening words', async () => {
  const session = 'keyword-wide-prefix';
  const room = '!prefix:example.test';
  const exact = fixture(room, '$exact', 'amber pebble');
  const entries = [
    exact,
    ...Array.from({ length: 72 }, (_, i) =>
      fixture(room, `$variant${i}`, `amber ${i % 2 ? 'tin ' : ''}pebble${i}`, i)
    ),
  ];
  const { snapshot, rooms } = await setupPostings(session, [[room, entries]]);
  const oracle = oracleIndex(entries.map(({ put }) => put));
  const query = parseRecallQuery('amber pebble');
  const ranks = await searchRecallPostings(
    snapshot,
    rooms,
    new RecallIndex(),
    new Set(),
    query,
    false
  );
  expect(ranks).toEqual(oracle.search(query));
  expect(ranks[0]?.key).toBe(exact.put.key);
  expect(ranks.filter(({ tier }) => tier === 4)).toHaveLength(36);
});
