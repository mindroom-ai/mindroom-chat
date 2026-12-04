// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { MatrixEvent, type Thread } from 'matrix-js-sdk';
import type { EventTimelineSet } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_TURN_FOLD_VIEW } from './threadTurnFolds';
import type { TimelineListLedger } from './TimelineViewport';
import { threadReplyAboveCandidates, useThreadReplyAbove } from './useThreadReplyAbove';

const event = (id: string, ts: number, content = {}) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    sender: '@mindroom_scout:example.org',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      ...content,
    },
  });

const edit = (reply: MatrixEvent, id: string, ts: number, status: string) =>
  reply.makeReplaced(
    event(id, ts, {
      'm.relates_to': { rel_type: 'm.replace', event_id: reply.getId() },
      'm.new_content': { msgtype: 'm.text', body: 'Revised', 'io.mindroom.stream_status': status },
    })
  );

const options = {
  threadId: '$root',
  indexOffset: 1,
  timelineSet: {
    relations: { getChildEventsForEvent: () => undefined },
  } as unknown as EventTimelineSet,
  isHidden: (row: MatrixEvent) => row.getId() === '$plugin-hidden',
  folds: EMPTY_TURN_FOLD_VIEW,
};

const stream = () => event('$reply', 100, { 'io.mindroom.stream_status': 'streaming' });
const mid = event('$mid', 110);

describe('a reply above newer rows', () => {
  it('ranks a finish after a newer row but never shows historical or hidden replies', () => {
    const reply = stream();
    const hidden = event('$plugin-hidden', 140);
    const candidates = (...events: MatrixEvent[]) =>
      threadReplyAboveCandidates({ ...options, events });
    expect(candidates(reply, hidden)).toEqual([]);
    expect(candidates(reply, mid)).toMatchObject([
      { replyId: '$reply', kind: 'streaming', index: 1 },
    ]);
    edit(reply, '$finish', 120, 'interrupted');
    const other = event('$other', 105, { 'io.mindroom.stream_status': 'streaming' });
    edit(hidden, '$hidden-finish', 150, 'completed');
    expect(candidates(reply, other, mid, hidden)).toMatchObject([
      { replyId: '$reply', kind: 'stopped', finishId: '$finish', ts: 120 },
      { replyId: '$other', kind: 'streaming' },
    ]);
    expect(candidates(reply, mid, event('$same-time', 120))).toEqual([]);
    expect(candidates(reply, mid, event('$newer', 130))).toEqual([]);
  });

  it('suppresses an already-read finish and remembers a finish once actually in view', () => {
    const reply = stream();
    edit(reply, '$finish', 120, 'error');
    const scroller = document.createElement('div');
    const inner = scroller.appendChild(document.createElement('div'));
    Object.defineProperty(scroller, 'clientHeight', { value: 300 });
    scroller.style.scrollPaddingTop = '20px';
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 200, 300);
    inner.getBoundingClientRect = () => new DOMRect(0, -200, 200, 550);
    const elementsCache = new Map<string, Element>();
    const list = {
      ledger: { virtualInnerRef: { current: inner } },
      virtualizer: { elementsCache, measurementsCache: [undefined, { key: '$reply', end: 110 }] },
    } as unknown as TimelineListLedger;
    const getReadReceiptForUserId = vi.fn<() => { eventId: string } | undefined>(() => ({
      eventId: '$finish',
    }));
    const thread = { getReadReceiptForUserId } as unknown as Thread;
    const { result, rerender, unmount } = renderHook(
      ({ viewKey }) =>
        useThreadReplyAbove({
          ...options,
          viewKey,
          enabled: true,
          viewerId: '@reader:example.org',
          scrollElement: scroller,
          thread,
          list,
          events: [reply, mid],
        }),
      { initialProps: { viewKey: '$read' } }
    );
    expect(result.current.shown).toBeUndefined();
    getReadReceiptForUserId.mockReturnValue(undefined);
    rerender({ viewKey: '$unread' });
    expect(result.current.shown).toMatchObject({ kind: 'failed' });
    document.body.append(scroller);
    try {
      const row = inner
        .appendChild(document.createElement('div'))
        .appendChild(document.createElement('div'));
      row.dataset.messageId = '$reply';
      elementsCache.set('$reply', row.parentElement!);
      row.getBoundingClientRect = () => new DOMRect(0, 0, 200, 20);
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(result.current.shown).toMatchObject({ kind: 'failed' });
      row.getBoundingClientRect = () => new DOMRect(0, 1, 200, 20);
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(result.current.shown).toBeUndefined();
      elementsCache.clear();
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(result.current.shown).toBeUndefined();
    } finally {
      unmount();
      scroller.remove();
    }
  });
});
