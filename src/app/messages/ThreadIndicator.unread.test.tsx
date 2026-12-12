// @vitest-environment jsdom
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { ThreadIndicator, type ThreadIndicatorUnread } from './ThreadIndicator';
import * as css from './ThreadIndicator.css';

const room = {} as Room;

/** The chip, found by the name a screen reader gives it, and its classes. */
const renderChip = (
  name: string,
  props: { unread?: ThreadIndicatorUnread; isResolved?: boolean }
): string[] => {
  render(
    <ThreadIndicator
      as="button"
      room={room}
      threadRootId="$root"
      threadReplyCount={11}
      {...props}
    />
  );
  return [...screen.getByRole('button', { name }).classList];
};

describe('ThreadIndicator while its thread is unread', () => {
  let layoutStyle: HTMLStyleElement;
  beforeAll(() => {
    // Production flex/grid CSS blockifies icon items and folds Badge is inline-flex;
    // jsdom 31 defaults unstyled svg/span to inline when vanilla-extract CSS is absent.
    layoutStyle = document.createElement('style');
    layoutStyle.textContent = '[role="img"] { display: inline-block; }';
    document.head.appendChild(layoutStyle);
  });
  afterAll(() => {
    layoutStyle.remove();
  });
  afterEach(cleanup);

  it('is the plain reply chip while the thread is read', () => {
    const classes = renderChip('Thread 11 replies', {});

    expect(classes).toEqual([css.ThreadIndicator]);
    expect(screen.queryByRole('img', { name: 'Mentions you' })).toBeNull();
  });

  it('keeps the SDK count of an ordinary incomplete thread despite stale bundled totals', () => {
    const rootEvent = new MatrixEvent({
      event_id: '$root',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'ordinary' },
      unsigned: { 'm.relations': { 'm.thread': { count: 20 } } },
    });
    const room = {
      getThread: () => ({ length: 2, rootEvent, events: [], timeline: [] }),
    } as unknown as Room;
    render(<ThreadIndicator as="button" room={room} threadRootId="$root" />);
    expect(screen.getByRole('button', { name: 'Thread 2 replies' })).toBeTruthy();
  });

  it('folds an opening caption against the updated SDK count after a non-tail redaction', () => {
    const submission = (more: boolean) => ({ [SUBMISSION_CONTENT_KEY]: { id: 'send', more } });
    const rootEvent = new MatrixEvent({
      event_id: '$root',
      type: 'm.room.message',
      room_id: '!room:test',
      sender: '@sender:test',
      content: { msgtype: 'm.image', ...submission(true) },
      unsigned: { 'm.relations': { 'm.thread': { count: 3 } } },
    });
    const caption = new MatrixEvent({
      event_id: '$caption',
      type: 'm.room.message',
      room_id: '!room:test',
      sender: '@sender:test',
      content: {
        msgtype: 'm.text',
        ...submission(false),
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const thread = { rootEvent, length: 3, events: [caption] };
    const room = { getThread: () => thread } as unknown as Room;
    const chip = () => <ThreadIndicator as="button" room={room} threadRootId="$root" />;
    const { rerender } = render(chip());
    expect(screen.getByRole('button', { name: 'Thread 2 replies' })).toBeTruthy();

    // The SDK decrements its count, but it keeps the root's original unsigned bundle.
    thread.length = 2;
    rerender(chip());
    expect(screen.getByRole('button', { name: 'Thread 1 reply' })).toBeTruthy();
  });

  it('reads New and takes the accent', () => {
    const classes = renderChip('Thread New · 11 replies', { unread: { mentionsMe: false } });

    expect(classes).toEqual([css.ThreadIndicator, css.ThreadIndicatorUnread]);
    expect(screen.queryByRole('img', { name: 'Mentions you' })).toBeNull();
  });

  it('adds an @ pill when a new reply names the user', () => {
    renderChip('Thread New · 11 replies Mentions you', { unread: { mentionsMe: true } });

    expect(screen.getByRole('img', { name: 'Mentions you' }).textContent).toBe('@');
  });

  it('keeps the resolved check, under the unread tint, while a resolved thread is unread', () => {
    const classes = renderChip('Thread New · 11 replies Resolved thread', {
      isResolved: true,
      unread: { mentionsMe: false },
    });

    expect(classes).toEqual([
      css.ThreadIndicator,
      css.ThreadIndicatorResolved,
      css.ThreadIndicatorUnread,
    ]);
  });
});
