import { MatrixEvent, RoomMember, type MatrixClient, type Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { storeThreadSummaryInState } from '../../event-store/threads/threadSummaryState';
import i18n from '../../i18n/i18n';
import french from '../../i18n/locales/fr.json';
import { createSessionId } from '../../matrix/session/sessions';
import { getRoomInputDraftKey, getSpaceThreadsDraftKey } from '../roomInputDrafts';
import { resolveErrorTarget } from './dictationErrorTarget';

const userId = '@alice:example.org';
const roomId = '!design:example.org';
const threadId = '$release';
const ownerKey = getRoomInputDraftKey(userId, roomId, threadId);
const baseUrl = 'https://example.org';

const client = (...rooms: Partial<Room>[]) =>
  ({
    getRoom: (id: string) => rooms.find((room) => room.roomId === id) ?? null,
    getHomeserverUrl: () => baseUrl,
    getUserId: () => userId,
  }) as unknown as MatrixClient;

it('trims a space name and reveals its direction controls', () => {
  const spaceId = '!engineering:example.org';
  const mx = client({ roomId: spaceId, name: '  Engineering \u202Eteam  ' });
  expect(
    resolveErrorTarget({ mx, roomId, ownerKey: getSpaceThreadsDraftKey(userId, spaceId) })
  ).toEqual({
    kind: 'spaceThreads',
    spaceId,
    spaceName: 'Engineering <U+202E>team',
  });
});

it('gets the title of a cross-room fork from the source thread', () => {
  const sourceRoomId = '!notes:example.org';
  const root = new MatrixEvent({
    event_id: threadId,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Release \u202Echecklist' },
  });
  const mx = client({
    roomId: sourceRoomId,
    findEventById: () => root,
    getThread: () => null,
  });
  const forkFrom = { roomId: sourceRoomId, threadId, eventId: '$notes' };
  expect(resolveErrorTarget({ mx, roomId, ownerKey, forkFrom })).toEqual({
    kind: 'fork',
    roomId,
    forkFrom,
    threadTitle: 'Release <U+202E>checklist',
  });
});

it('shows member names in a title drawn from the thread root', () => {
  const id = '$review';
  const member = new RoomMember(roomId, '@reviewer:example.org');
  member.rawDisplayName = 'Example Reviewer';
  const root = new MatrixEvent({
    event_id: id,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Can @reviewer:example.org check this?' },
  });
  const mx = client({
    roomId,
    getThread: () => null,
    findEventById: () => root,
    getMember: (id) => (id === member.userId ? member : null),
  });
  expect(resolveErrorTarget({ mx, ownerKey, roomId, threadId: id })).toMatchObject({
    threadTitle: 'Can Example Reviewer check this?',
  });
});

it('shows member names in a thread summary where member lookup is available', () => {
  const id = '$review-summary';
  const member = new RoomMember(roomId, '@reviewer:example.org');
  member.rawDisplayName = 'Example Reviewer';
  const getMember = (id: string) => (id === member.userId ? member : null);
  const target = (...rooms: Partial<Room>[]) =>
    resolveErrorTarget({
      mx: client(...rooms),
      ownerKey: getRoomInputDraftKey(userId, roomId, id),
      roomId,
      threadId: id,
    });
  storeThreadSummaryInState(createSessionId(baseUrl, userId), roomId, id, {
    summaryText: '  Notes for @reviewer:example.org \u202Eapproved  ',
  });

  expect(target({ roomId, getThread: () => null, getMember })).toMatchObject({
    threadTitle: 'Notes for Example Reviewer <U+202E>approved',
  });
  expect(target({ roomId, getMember })).toMatchObject({
    threadTitle: 'Notes for Example Reviewer <U+202E>approved',
  });
  expect(target({ roomId, getThread: () => null })).toMatchObject({
    threadTitle: 'Notes for @reviewer:example.org <U+202E>approved',
  });
  expect(target()).toMatchObject({
    threadTitle: 'Notes for @reviewer:example.org <U+202E>approved',
  });
});

it('falls back to the cached title when a room with bundled previews has no getThread', () => {
  const root = new MatrixEvent({
    event_id: threadId,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Release notes' },
    unsigned: {
      'm.relations': {
        'm.thread': {
          'io.mindroom.latest_reply': {
            event_id: '$reply',
            sender: userId,
            type: 'm.room.message',
            origin_server_ts: 1,
            content: {
              msgtype: 'm.text',
              body: 'Reviewed',
              'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
            },
          },
        },
      },
    },
  });
  const mx = client({ roomId, findEventById: () => root });
  storeThreadSummaryInState(createSessionId(baseUrl, userId), roomId, threadId, {
    summaryText: '  Cached \u202Etitle  ',
  });
  expect(resolveErrorTarget({ mx, ownerKey, roomId, threadId })).toEqual({
    kind: 'thread',
    roomId,
    threadId,
    threadTitle: 'Cached <U+202E>title',
  });
});

it('localizes a voice fallback without translating user-written text', async () => {
  i18n.addResourceBundle('fr', 'translation', french);
  await i18n.changeLanguage('fr');
  try {
    const cases = [
      [{ msgtype: 'm.audio', 'm.voice': {}, 'm.audio': { duration: 1200 } }, 'Message vocal'],
      [{ msgtype: 'm.text', body: 'Voice message' }, 'Voice message'],
    ] as const;
    for (const [content, threadTitle] of cases) {
      const id = '$voice';
      const root = new MatrixEvent({ event_id: id, type: 'm.room.message', content });
      const mx = client({ roomId, findEventById: () => root, getThread: () => null });
      expect(resolveErrorTarget({ mx, ownerKey, roomId, threadId: id })).toEqual({
        kind: 'thread',
        roomId,
        threadId: id,
        threadTitle,
      });
    }
  } finally {
    await i18n.changeLanguage('en');
    i18n.removeResourceBundle('fr', 'translation');
  }
});
