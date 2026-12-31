import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { openCacheStore } from '../event-store/cache/db/cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from '../event-store/cache/db/cacheStoreSaves';
import { recallRawEvidence } from '../event-store/cache/db/cacheStoreRecallEvidence';
import {
  beginKeywordRoom,
  commitKeywordPage,
  openKeywordGate,
} from '../event-store/cache/db/cacheStoreKeywords';
import { parseRecallQuery, prepareRecallText, RecallIndex } from './recallIndex';
import { searchRecallPostings } from './recallPostings';

it.each([1, 10])(
  'merges real disk and RAM ranks across %s plaintext room partitions',
  async (partitions) => {
    const session = `mixed-keyword-search-${partitions}`;
    const roomIds = Array.from({ length: partitions }, (_, i) => `!plain${i}:example.test`);
    const privateRoom = '!encrypted:example.test';
    const sender = '@writer:example.test';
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
      const key = JSON.stringify([kind, room, id]);
      const ts = i % 7;
      const starts = [0, 10, 25, 720].filter((at) => at < text.length);
      const raw = {
        event_id: id,
        room_id: room,
        type: 'm.room.message',
        origin_server_ts: ts,
        sender,
        content: { msgtype: 'm.text', body: text },
      };
      return {
        disk,
        raw,
        put: { key, ts, starts, text },
        entry: {
          key,
          kind,
          roomId: room,
          eventId: id,
          sourceIds: [id],
          sender,
          timestamp: ts,
          revision: id,
          encrypted: !disk,
          stamp: id,
          text,
        },
      };
    });
    const db = (await openCacheStore(session))!;
    const gate = (await openKeywordGate(db))!;
    const rooms = new Map(
      await Promise.all(
        roomIds.map(async (roomId) => {
          const durable = entries.filter(({ raw }) => raw.room_id === roomId);
          await saveRoomEventsToCacheCommitted(
            session,
            roomId,
            durable.map(({ raw }) => raw)
          );
          let state = (await beginKeywordRoom(db, gate, roomId, 'projection', () => true))!;
          for (let start = 0; start < durable.length; start += 24) {
            const page = durable.slice(start, start + 24).map(({ raw, put, entry }) => ({
              ...prepareRecallText(put),
              entry,
              proof: new Map([[raw.event_id, recallRawEvidence(raw)!]]),
            }));
            // eslint-disable-next-line no-await-in-loop
            state = (await commitKeywordPage(db, gate, state, [], page, null))!.state;
          }
          return [roomId, state.epoch] as const;
        })
      )
    );
    const memory = new RecallIndex(Infinity);
    memory.update(entries.filter(({ disk }) => !disk).map(({ put }) => put));
    const oracle = new RecallIndex(Infinity);
    oracle.update(entries.map(({ put }) => put));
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
              db,
              gate,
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
