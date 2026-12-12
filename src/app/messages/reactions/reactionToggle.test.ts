import {
  EventStatus,
  EventType,
  MatrixEvent,
  PendingEventOrdering,
  RelationType,
  Room,
  type Relations,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createMatrixClient } from '../../matrix/client/matrixClientFactory';
import { getActiveAnnotationsByKey } from '../../matrix/protocol/reactionAnnotations';
import { aggregateSubmissionReactions } from './aggregateSubmissionReactions';
import { ownReactionKey, toggleReaction } from './reactionToggle';

const ME = '@alice:example.org';
const ROOM_ID = '!room:example.org';

describe('ownReactionKey', () => {
  const own = new MatrixEvent({ sender: ME });
  const annotations = (...entries: [key: string, event?: MatrixEvent][]) =>
    ({
      getSortedAnnotationsByKey: () => entries.map(([key, event = own]) => [key, new Set([event])]),
    }) as unknown as Relations;

  it.each([
    ['❤️', '❤'],
    ['❤', '❤️'],
  ])('finds the exact annotation for %s when the user reacted with %s', (key, existing) => {
    expect(ownReactionKey(annotations([existing]), key, ME)).toBe(existing);
    expect(ownReactionKey(annotations([existing], [key]), key, ME)).toBe(key);
  });

  it('ignores redacted reactions and other users when looking for an exact match', () => {
    const other = new MatrixEvent({ sender: '@bob:example.org' });
    const redacted = new MatrixEvent({ sender: ME });
    vi.spyOn(redacted, 'isRedacted').mockReturnValue(true);
    expect(ownReactionKey(annotations(['❤️', other], ['❤']), '❤️', ME)).toBe('❤');
    expect(ownReactionKey(annotations(['❤️', redacted], ['❤', other]), '❤️', ME)).toBeUndefined();
  });

  it.each([
    ['👍🏻', '👍🏽'],
    ['mxc://example.org/parrot', 'mxc://example.org/parrot\uFE0F'],
  ])('keeps %s distinct from %s', (key, existing) => {
    expect(ownReactionKey(annotations([existing]), key, ME)).toBeUndefined();
    expect(ownReactionKey(annotations([key]), key, ME)).toBe(key);
  });
});

/** A client whose homeserver answers every send with `status`, and a room it knows. */
const setup = async (status: number) => {
  const fetchFn = vi.fn(async () =>
    status === 200
      ? new Response(JSON.stringify({ event_id: '$sent' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      : new Response(JSON.stringify({ errcode: 'M_FORBIDDEN', error: 'Forbidden' }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        })
  );
  const mx = createMatrixClient({
    baseUrl: 'https://matrix.example',
    userId: ME,
    accessToken: 'token',
    fetchFn: fetchFn,
  });
  const room = new Room(ROOM_ID, mx, ME, {
    pendingEventOrdering: PendingEventOrdering.Chronological,
  });
  mx.store.storeRoom(room);
  const message = new MatrixEvent({
    event_id: '$message',
    type: EventType.RoomMessage,
    room_id: ROOM_ID,
    sender: '@bob:example.org',
    origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'Lunch?' },
  });
  await room.addLiveEvents([message], { addToState: false });
  const reactions = () =>
    room
      .getUnfilteredTimelineSet()
      .relations.getChildEventsForEvent('$message', RelationType.Annotation, EventType.Reaction);
  // The chips the message shows.
  const keys = () =>
    getActiveAnnotationsByKey(reactions()).map(([key, events]) => [key, events.size]);
  return { mx, room, reactions, keys, fetchFn };
};

describe('toggleReaction', () => {
  it('sends the reaction, which stays once the server took it', async () => {
    const { mx, room, keys } = await setup(200);

    await expect(toggleReaction(mx, { room, targetEventId: '$message', key: '👍' })).resolves.toBe(
      'added'
    );

    expect(keys()).toEqual([['👍', 1]]);
  });

  it('drops a reaction the server refused, so no chip only this user sees is left', async () => {
    const { mx, room, keys } = await setup(403);

    await expect(
      toggleReaction(mx, { room, targetEventId: '$message', key: '👍' })
    ).rejects.toThrow();

    expect(keys()).toEqual([]);
    expect(
      room
        .getLiveTimeline()
        .getEvents()
        .filter((event) => event.status === EventStatus.NOT_SENT)
    ).toEqual([]);
  });

  it('drops a redaction the server refused, so it is not left unsent', async () => {
    const { mx, room, reactions } = await setup(403);
    const reaction = new MatrixEvent({
      event_id: '$reaction',
      type: EventType.Reaction,
      room_id: ROOM_ID,
      sender: ME,
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$message', key: '👍' },
      },
    });
    await room.addLiveEvents([reaction], { addToState: false });

    await expect(
      toggleReaction(mx, {
        room,
        targetEventId: '$message',
        key: '👍',
        relations: reactions(),
      })
    ).rejects.toThrow();

    expect(reaction.isRedacted()).toBe(false);
    expect(
      room
        .getLiveTimeline()
        .getEvents()
        .filter((event) => event.status === EventStatus.NOT_SENT)
    ).toEqual([]);
  });

  it('takes back a quick reaction from every part of a grouped submission', async () => {
    const { mx, room, reactions, fetchFn } = await setup(200);
    fetchFn.mockResolvedValueOnce(new Response(JSON.stringify({ event_id: '$redacted-file' })));
    const react = (id: string, sender: string, target: string, key = '❤') =>
      new MatrixEvent({
        event_id: id,
        type: EventType.Reaction,
        origin_server_ts: 2,
        sender,
        room_id: ROOM_ID,
        content: { 'm.relates_to': { rel_type: RelationType.Annotation, event_id: target, key } },
      });
    const caption = new MatrixEvent({
      event_id: '$caption',
      type: EventType.RoomMessage,
      room_id: ROOM_ID,
      sender: ME,
      content: { msgtype: 'm.text', body: 'Caption' },
    });
    const first = react('$on-file', ME, '$message');
    const second = react('$on-caption', ME, '$caption');
    const other = react('$other-user', '@other:example.org', '$caption');
    const otherKey = react('$other-key', ME, '$caption', '🎉');
    await room.addLiveEvents([caption, first, second, other, otherKey], { addToState: false });
    const captionReactions = room
      .getUnfilteredTimelineSet()
      .relations.getChildEventsForEvent('$caption', RelationType.Annotation, EventType.Reaction);
    const relations = aggregateSubmissionReactions([reactions(), captionReactions]);
    const key = ownReactionKey(relations, '❤️', ME);
    expect(key).toBe('❤');
    await expect(
      toggleReaction(mx, { room, targetEventId: '$caption', key: key!, relations })
    ).resolves.toBe('removed');
    const urls = fetchFn.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('/redact/%24on-file/');
    expect(urls[1]).toContain('/redact/%24on-caption/');
    // The HTTP response only acknowledges a redaction. The sync echo applies it to the room.
    await room.addLiveEvents(
      urls.map((url, index) => {
        const [, id, txnId] = new URL(url).pathname.match(/\/redact\/([^/]+)\/([^/]+)$/)!;
        return new MatrixEvent({
          event_id: index === 0 ? '$redacted-file' : '$sent',
          type: EventType.RoomRedaction,
          room_id: ROOM_ID,
          sender: ME,
          origin_server_ts: 3 + index,
          redacts: decodeURIComponent(id!),
          content: {},
          unsigned: { transaction_id: decodeURIComponent(txnId!) },
        });
      }),
      { addToState: false }
    );
    expect(new Map(getActiveAnnotationsByKey(relations))).toEqual(
      new Map([
        ['❤', new Set([other])],
        ['🎉', new Set([otherKey])],
      ])
    );
  });

  it.each([false, true])(
    'takes back the earlier reaction before optionally resending (%s)',
    async (resend) => {
      const { mx, room, reactions, fetchFn } = await setup(200);
      const earlier = new MatrixEvent({
        event_id: '$earlier',
        type: EventType.Reaction,
        room_id: ROOM_ID,
        sender: ME,
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$message', key: '🛑' },
        },
      });
      await room.addLiveEvents([earlier], { addToState: false });

      await expect(
        toggleReaction(mx, {
          room,
          targetEventId: '$message',
          key: '🛑',
          relations: reactions(),
          resend,
        })
      ).resolves.toBe(resend ? 'added' : 'removed');

      // The server refuses a second equal reaction: the earlier one is taken back first.
      const urls = fetchFn.mock.calls.map((call) => String((call as unknown[])[0]));
      expect(urls.map((url) => url.match(/\/(redact|send)\//)?.[1])).toEqual(
        resend ? ['redact', 'send'] : ['redact']
      );
      expect(urls[0]).toContain('/redact/%24earlier/');
    }
  );
});
