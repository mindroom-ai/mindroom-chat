import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { THREAD_SUMMARY_METADATA_KEY } from '../../matrix/protocol/threadSummary';
import { getFoldedThreadReplyCount, getThreadSubmissionDisplay } from './submissionCounts';

const event = (
  id: string,
  submission: string | undefined,
  msgtype: string,
  child = true,
  extra: Record<string, unknown> = {}
) =>
  new MatrixEvent({
    event_id: id,
    origin_server_ts: 1,
    type: 'm.room.message',
    room_id: '!room:test',
    sender: '@sender:test',
    content: {
      msgtype,
      ...(child && {
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true },
      }),
      ...(submission && { [SUBMISSION_CONTENT_KEY]: { id: submission, more: false } }),
      ...extra,
    },
  });

it('excludes a bundled caption even before any reply is loaded, without assuming history is complete', () => {
  const root = event('$root', 'root-send', 'm.image', false);
  const caption = event('$caption', 'root-send', 'm.text');
  expect(getFoldedThreadReplyCount(root, { length: 1, replyToEvent: caption })).toBe(0);
  expect(getFoldedThreadReplyCount(root, { length: 10, replyToEvent: caption })).toBe(9);
});

it('uses the separate bundled conversational reply even when latest_event is a title', () => {
  const root = event('$root', 'root-send', 'm.image', false);
  const caption = event('$caption', 'root-send', 'm.text');
  const title = event('$title', undefined, 'm.notice', true, {
    [THREAD_SUMMARY_METADATA_KEY]: true,
  });
  root.setUnsigned({
    'm.relations': {
      'm.thread': {
        count: 2,
        latest_event: title.event,
        'io.mindroom.latest_reply': caption.event,
      },
    },
  });
  const room = {
    roomId: '!room:test',
    findEventById: () => undefined,
    getThread: () => undefined,
  } as unknown as Room;
  expect(getFoldedThreadReplyCount(root, { length: 2, replyToEvent: title }, 2, { room })).toBe(0);
});

it('counts each distinct non-redacted root child once and grouped replies as a logical reply', () => {
  const root = event('$root', 'root-send', 'm.image', false);
  const caption = event('$caption', 'root-send', 'm.text');
  const image = event('$image', 'reply-send', 'm.image');
  const text = event('$text', 'reply-send', 'm.text');
  expect(getThreadSubmissionDisplay(root, [caption, image, text], caption)).toMatchObject({
    rootCaption: caption,
    visibleLogicalReplyCount: 1,
    knownReduction: 2,
  });
  expect(
    getFoldedThreadReplyCount(
      root,
      { id: '$root', events: [root, caption, image, text], length: 3, initialEventsFetched: true },
      20
    )
  ).toBe(1);
});

it('subtracts a known title only once without removing genuine notices or unknown history', () => {
  const root = event('$root', 'root-send', 'm.image', false);
  const caption = event('$caption', 'root-send', 'm.text');
  const notice = event('$notice', undefined, 'm.notice');
  const title = event('$title', undefined, 'm.notice', true, {
    [THREAD_SUMMARY_METADATA_KEY]: true,
  });
  const events = [root, caption, notice, title];
  expect(
    getFoldedThreadReplyCount(root, { id: '$root', events, length: 3, initialEventsFetched: true })
  ).toBe(1);
  expect(
    getFoldedThreadReplyCount(
      root,
      { length: 12, events: [notice, title], replyToEvent: title },
      undefined,
      {
        cachedReplies: [caption, title],
      }
    )
  ).toBe(10);
  expect(getFoldedThreadReplyCount(root, { length: 12, events: [notice, title] })).toBeUndefined();
});

it('ignores a stale cached copy of a redacted root member', () => {
  const root = event('$root', 'root-send', 'm.image', false);
  const cached = event('$caption', 'root-send', 'm.text');
  const redacted = event('$caption', 'root-send', 'm.text');
  redacted.makeRedacted(
    new MatrixEvent({ type: 'm.room.redaction', redacts: '$caption' }),
    {} as never
  );
  expect(getThreadSubmissionDisplay(root, [cached], redacted)).toMatchObject({
    rootCaption: undefined,
    visibleLogicalReplyCount: 0,
    knownReduction: 0,
  });
});
