import { describe, expect, it } from 'vitest';
import {
  getEventElementById,
  isAtLatestEdge,
  isScrollNearBottom,
  isTimelineAtLiveEnd,
  shouldAutoScrollThreadOnLiveEvent,
  TIMELINE_BOTTOM_THRESHOLD_PX,
} from './timelineScrollUtils';

describe('isTimelineAtLiveEnd', () => {
  it('uses the room live timeline state outside thread view', () => {
    expect(
      isTimelineAtLiveEnd({
        threadId: undefined,
        liveTimelineLinked: true,
        rangeAtEnd: true,
        canPaginateThreadFront: true,
        threadTailLoaded: false,
      })
    ).toBe(true);
    expect(
      isTimelineAtLiveEnd({
        threadId: undefined,
        liveTimelineLinked: true,
        rangeAtEnd: false,
        canPaginateThreadFront: false,
        threadTailLoaded: false,
      })
    ).toBe(false);
  });

  it('treats thread view as latest when either the tail is loaded or there is no forward token', () => {
    expect(
      isTimelineAtLiveEnd({
        threadId: '$thread',
        liveTimelineLinked: false,
        rangeAtEnd: false,
        canPaginateThreadFront: false,
        threadTailLoaded: false,
      })
    ).toBe(true);
    expect(
      isTimelineAtLiveEnd({
        threadId: '$thread',
        liveTimelineLinked: true,
        rangeAtEnd: true,
        canPaginateThreadFront: true,
        threadTailLoaded: true,
      })
    ).toBe(true);
    expect(
      isTimelineAtLiveEnd({
        threadId: '$thread',
        liveTimelineLinked: true,
        rangeAtEnd: true,
        canPaginateThreadFront: true,
        threadTailLoaded: false,
      })
    ).toBe(false);
  });
});

describe('isScrollNearBottom', () => {
  it('counts the view as at the bottom up to the threshold Jump to Latest shows beyond', () => {
    expect(
      isScrollNearBottom({
        scrollHeight: 1000,
        scrollTop: 600 - TIMELINE_BOTTOM_THRESHOLD_PX,
        clientHeight: 400,
      })
    ).toBe(true);
    expect(
      isScrollNearBottom({
        scrollHeight: 1000,
        scrollTop: 599 - TIMELINE_BOTTOM_THRESHOLD_PX,
        clientHeight: 400,
      })
    ).toBe(false);
  });
});

it.each([false, true])(
  'uses a 2px follow edge independently of UI proximity (latest at top: %s)',
  (reverse) => {
    for (const gap of [0, 2, 3, 30, 60, 85, 96, 140]) {
      const scroll = {
        scrollHeight: 1000,
        scrollTop: reverse ? gap : 600 - gap,
        clientHeight: 400,
      };
      expect(isAtLatestEdge(scroll, reverse)).toBe(gap <= 2);
      if (!reverse) expect(isScrollNearBottom(scroll)).toBe(gap <= 96);
    }
  }
);

it('reads latest-edge geometry from prototype accessors, as on a real scroll element', () => {
  class ScrollArea {
    get scrollHeight() {
      return 1000;
    }

    get clientHeight() {
      return 400;
    }

    get scrollTop() {
      return 600;
    }
  }
  expect(isAtLatestEdge(new ScrollArea())).toBe(true);
});

describe('shouldAutoScrollThreadOnLiveEvent', () => {
  it('only sticks to bottom for live thread replies when already at the latest edge', () => {
    expect(
      shouldAutoScrollThreadOnLiveEvent({
        relationType: 'm.thread',
        isNearBottom: true,
        isTimelineAtLiveEnd: true,
      })
    ).toBe(true);
    expect(
      shouldAutoScrollThreadOnLiveEvent({
        relationType: 'm.thread',
        isNearBottom: true,
        isTimelineAtLiveEnd: false,
      })
    ).toBe(false);
    expect(
      shouldAutoScrollThreadOnLiveEvent({
        relationType: 'm.replace',
        isNearBottom: true,
        isTimelineAtLiveEnd: true,
      })
    ).toBe(false);
  });
});

describe('thread prepend scroll anchors', () => {
  it('finds message elements by Matrix event id', () => {
    const target = {
      getAttribute: (name: string) => (name === 'data-message-id' ? '$target' : null),
    };
    const other = {
      getAttribute: (name: string) => (name === 'data-message-id' ? '$other' : null),
    };
    const container = {
      querySelectorAll: () => [other, target],
    } as unknown as ParentNode;

    expect(getEventElementById(container, '$target')).toBe(target);
    expect(getEventElementById(container, '$missing')).toBeNull();
  });
});
