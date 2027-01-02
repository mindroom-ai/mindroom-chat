// @vitest-environment jsdom
import React from 'react';
import { getDefaultStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Direction, MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import {
  markMainTimelineAsRead,
  markRoomAndThreadsAsRead,
  markShownThreadRepliesAsRead,
  markThreadAsRead,
} from '../notifications/readReceipts';
import type { DesktopShellEvent } from '../lib/desktopBridge';
import { useTimelineReadReceiptController } from './timelineReadReceiptController';
import { useReaderSees } from './useReaderSees';
import { phoneNavDrawerOpenAtom } from '../navigation/phoneNavDrawer';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
} from '../navigation/conversationCover';
import {
  ConversationViewContext,
  shownConversationViewsAtom,
} from '../navigation/conversationView';

vi.mock('../notifications/readReceipts', () => ({
  markMainTimelineAsRead: vi.fn(),
  markRoomAndThreadsAsRead: vi.fn(),
  markShownThreadRepliesAsRead: vi.fn(),
  markThreadAsRead: vi.fn(),
}));

/** Each wait for the scroll area to rest, until the test lets it rest. */
const { rests } = vi.hoisted(() => ({ rests: [] as Array<() => void> }));
vi.mock('./scrollQuiescence', () => ({
  waitForScrollQuiescence: () => new Promise<void>((resolve) => rests.push(resolve)),
}));

/** The observers the hook creates, with their callbacks, newest last. */
const observers: FakeObserver[] = [];

class FakeObserver {
  observe = vi.fn();

  unobserve = vi.fn();

  disconnect = vi.fn();

  constructor(
    readonly report: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit
  ) {
    observers.push(this);
  }
}

const anchor = document.createElement('span');
const anchorRef = { current: anchor };
const atBottomRef = { current: false };
const atLiveEndRef = { current: false };
const readUptoEventIdRef: { current: string | undefined } = { current: undefined };
const room = { roomId: '!room:example.org' } as Room;
const mx = {} as MatrixClient;
const getScrollElement = () => null;
const handleOpenEvent = () => undefined;

function Harness({
  atLiveEnd,
  setAtBottom,
}: {
  atLiveEnd: boolean;
  setAtBottom: (atBottom: React.SetStateAction<boolean>) => void;
}) {
  atLiveEndRef.current = atLiveEnd;
  useTimelineReadReceiptController({
    atBottom: false,
    atBottomAnchorRef: anchorRef,
    atBottomRef,
    atLiveEndRef,
    getScrollElement,
    handleOpenEvent,
    hideActivity: false,
    mx,
    readUptoEventIdRef,
    room,
    setAtBottom,
    threadEvents: [],
    threadEventsLength: 0,
    threadInitialRenderMode: 'live',
    threadTailLoaded: true,
    timelineAtLiveEnd: atLiveEnd,
  });
  return null;
}

describe('useTimelineReadReceiptController', () => {
  let renderer: ReactTestRenderer | undefined;

  beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal('IntersectionObserver', FakeObserver);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  });

  it('reports the bottom anchor again once the window is back at the live end', () => {
    const setAtBottom = vi.fn();
    act(() => {
      renderer = create(<Harness atLiveEnd={false} setAtBottom={setAtBottom} />);
    });
    const [bottomObserver, readEdgeObserver] = observers.slice(-2);
    expect(bottomObserver?.observe).toHaveBeenCalledWith(anchor);
    expect(readEdgeObserver?.observe).toHaveBeenCalledWith(anchor);
    expect(bottomObserver?.unobserve).not.toHaveBeenCalled();
    expect(readEdgeObserver?.unobserve).not.toHaveBeenCalled();

    // The reader stayed at the bottom while the window left the live end and came back: the
    // anchor never left the margin, so only a fresh report can show them at the bottom.
    act(() => renderer?.update(<Harness atLiveEnd setAtBottom={setAtBottom} />));
    expect(observers.slice(-2)).toEqual([bottomObserver, readEdgeObserver]);
    expect(bottomObserver?.unobserve).toHaveBeenCalledWith(anchor);
    expect(bottomObserver?.observe).toHaveBeenLastCalledWith(anchor);
    expect(readEdgeObserver?.unobserve).toHaveBeenCalledWith(anchor);
    expect(readEdgeObserver?.observe).toHaveBeenLastCalledWith(anchor);

    act(() =>
      bottomObserver?.report(
        [{ target: anchor, isIntersecting: true } as unknown as IntersectionObserverEntry],
        bottomObserver as unknown as IntersectionObserver
      )
    );
    expect(setAtBottom).toHaveBeenCalledWith(true);
  });
});

type ControllerOptions = Parameters<typeof useTimelineReadReceiptController>[0];

/** The four sides of a CSS margin shorthand, as top, right, bottom and left. */
const marginSides = (margin = '') => {
  const [top = '0px', right = top, bottom = top, left = right] = margin.trim().split(/\s+/);
  return { top, right, bottom, left };
};

/** A timeline double whose forward neighbour is `next`. */
const timelineDouble = (next?: object) => ({
  getNeighbouringTimeline: (direction: Direction) =>
    direction === Direction.Forward ? (next ?? null) : null,
});

const liveTimeline = timelineDouble();
const loadedTimelines: Record<string, object> = {
  // Older history whose forward links run into the live timeline.
  $linked: timelineDouble(timelineDouble(liveTimeline)),
  // History the reader jumped to, cut off from the live end.
  $detached: timelineDouble(),
};
const roomWithTimelines = {
  roomId: room.roomId,
  getLiveTimeline: () => liveTimeline,
  getUnfilteredTimelineSet: () => ({
    getTimelineForEvent: (eventId: string) => loadedTimelines[eventId] ?? null,
  }),
} as unknown as Room;

describe('useTimelineReadReceiptController bottom detection and receipts', () => {
  let probe: ReactTestRenderer | undefined;
  let frames: FrameRequestCallback[] = [];
  let markAsRead: (() => void) | undefined;

  function Probe({ options }: { options: ControllerOptions }) {
    markAsRead = useTimelineReadReceiptController(options).handleMarkAsRead;
    return null;
  }

  const optionsWith = (overrides: Partial<ControllerOptions> = {}): ControllerOptions => ({
    atBottom: true,
    atBottomAnchorRef: { current: anchor },
    atBottomRef: { current: true },
    atLiveEndRef: { current: true },
    getScrollElement,
    handleOpenEvent: vi.fn(),
    hideActivity: false,
    mx,
    readUptoEventIdRef: { current: undefined },
    room,
    setAtBottom: vi.fn(),
    threadEvents: [],
    threadEventsLength: 0,
    threadInitialRenderMode: 'live',
    threadTailLoaded: true,
    timelineAtLiveEnd: true,
    ...overrides,
  });

  const mount = (options: ControllerOptions) => {
    act(() => {
      probe = create(<Probe options={options} />);
    });
  };
  const rerender = (options: ControllerOptions) => {
    act(() => probe?.update(<Probe options={options} />));
  };
  const bottomObserver = () => observers.at(-2);
  const readEdgeObserver = () => observers.at(-1);
  const reportObserver = (
    observer: FakeObserver | undefined,
    isIntersecting: boolean,
    target: Element = anchor
  ) => {
    act(() =>
      observer?.report(
        [{ target, isIntersecting } as unknown as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver
      )
    );
  };
  const reportAnchor = (isIntersecting: boolean, target: Element = anchor) => {
    reportObserver(bottomObserver(), isIntersecting, target);
    reportObserver(readEdgeObserver(), isIntersecting, target);
  };
  const runFrames = () => frames.splice(0).forEach((frame) => frame(0));
  const restScroll = () =>
    act(async () => {
      rests.splice(0).forEach((resolve) => resolve());
      await Promise.resolve();
    });
  const focusWindow = () => {
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
  };

  beforeEach(() => {
    observers.length = 0;
    frames = [];
    rests.length = 0;
    vi.clearAllMocks();
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });

  afterEach(() => {
    act(() => probe?.unmount());
    probe = undefined;
    Reflect.deleteProperty(window, 'mindroomDesktop');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('bottom detection', () => {
    const awayFromLiveEnd = { atLiveEndRef: { current: false }, timelineAtLiveEnd: false };

    it.each([
      { reports: [false, true], atBottom: true },
      { reports: [true, false], atBottom: false },
    ])('uses the last anchor report in a batch: $reports', ({ reports, atBottom }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const setAtBottom = vi.fn();
      mount(optionsWith({ setAtBottom }));
      const observer = bottomObserver();
      const bounds = new DOMRect(0, 0, 100, 100);
      act(() => {
        observer?.report(
          reports.map((isIntersecting, time) => ({
            target: anchor,
            isIntersecting,
            time,
            boundingClientRect: bounds,
            intersectionRect: bounds,
            rootBounds: bounds,
            intersectionRatio: isIntersecting ? 1 : 0,
          })),
          observer as unknown as IntersectionObserver
        );
        vi.advanceTimersByTime(500);
      });
      expect(setAtBottom).toHaveBeenLastCalledWith(atBottom);
    });

    it('shows the reader at the bottom at once and away only after 500 ms without a report', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const setAtBottom = vi.fn();
      mount(optionsWith({ setAtBottom }));

      reportAnchor(true);
      expect(setAtBottom).toHaveBeenCalledWith(true);

      setAtBottom.mockClear();
      reportAnchor(false);
      act(() => {
        vi.advanceTimersByTime(499);
      });
      expect(setAtBottom).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(setAtBottom).toHaveBeenCalledWith(false);
    });

    it('keeps the reader at the bottom when the anchor is back within 500 ms', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const setAtBottom = vi.fn();
      mount(optionsWith({ setAtBottom }));

      reportAnchor(false);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      reportAnchor(true);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(setAtBottom).toHaveBeenCalledWith(true);
      expect(setAtBottom).not.toHaveBeenCalledWith(false);
    });

    it('keeps Jump to Latest offered at the end of rows away from the live end', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const setAtBottom = vi.fn();
      mount(optionsWith({ ...awayFromLiveEnd, setAtBottom }));

      // A message link's window: its newest loaded row, and the anchor after it, are in view.
      reportAnchor(true);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(setAtBottom).not.toHaveBeenCalled();
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it('sets nothing when the view unmounts within the 500 ms', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const setAtBottom = vi.fn();
      mount(optionsWith({ ...awayFromLiveEnd, setAtBottom }));

      reportAnchor(false);
      act(() => probe?.unmount());
      probe = undefined;
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(setAtBottom).not.toHaveBeenCalled();
    });

    it('ignores reports about other elements', () => {
      const setAtBottom = vi.fn();
      mount(optionsWith({ setAtBottom }));

      reportAnchor(true, document.createElement('div'));
      runFrames();
      expect(setAtBottom).not.toHaveBeenCalled();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it('watches the anchor from the scroll area at 96 px for Jump to Latest and 2 px for read receipts, and starts over with a new scroll area', () => {
      const firstArea = document.createElement('div');
      const options = optionsWith({ getScrollElement: () => firstArea });
      mount(options);
      const firstBottom = bottomObserver();
      const firstReadEdge = readEdgeObserver();
      expect(firstBottom?.options?.root).toBe(firstArea);
      expect(marginSides(firstBottom?.options?.rootMargin)).toEqual({
        top: '0px',
        right: '0px',
        bottom: '96px',
        left: '0px',
      });
      expect(firstBottom?.observe).toHaveBeenCalledWith(anchor);
      expect(firstReadEdge?.options?.root).toBe(firstArea);
      expect(marginSides(firstReadEdge?.options?.rootMargin)).toEqual({
        top: '0px',
        right: '0px',
        bottom: '2px',
        left: '0px',
      });
      expect(firstReadEdge?.observe).toHaveBeenCalledWith(anchor);

      const secondArea = document.createElement('div');
      rerender({ ...options, getScrollElement: () => secondArea });
      const secondBottom = bottomObserver();
      const secondReadEdge = readEdgeObserver();
      expect(secondBottom).not.toBe(firstBottom);
      expect(secondReadEdge).not.toBe(firstReadEdge);
      expect(firstBottom?.disconnect).toHaveBeenCalled();
      expect(firstReadEdge?.disconnect).toHaveBeenCalled();
      expect(secondBottom?.options?.root).toBe(secondArea);
      expect(secondReadEdge?.options?.root).toBe(secondArea);
      expect(secondBottom?.observe).toHaveBeenCalledWith(anchor);
      expect(secondReadEdge?.observe).toHaveBeenCalledWith(anchor);
    });

    it('uses the viewport as root while there is no scroll area', () => {
      mount(optionsWith());
      expect(bottomObserver()?.options?.root).toBeNull();
      expect(readEdgeObserver()?.options?.root).toBeNull();
    });
  });

  describe('reaching the bottom of the room', () => {
    it('reads the main timeline on the next frame when the reader has no read marker', () => {
      mount(optionsWith({ hideActivity: true }));

      reportAnchor(true);
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      runFrames();
      expect(markMainTimelineAsRead).toHaveBeenCalledTimes(1);
      expect(markMainTimelineAsRead).toHaveBeenCalledWith(mx, room.roomId, true);
    });

    it('reads nothing without window focus', () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      mount(optionsWith());

      reportAnchor(true);
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it('reads nothing when the reader scrolled away before the frame comes', () => {
      mount(optionsWith());

      reportAnchor(true);
      const away = vi
        .spyOn(anchor, 'getBoundingClientRect')
        .mockReturnValue({ top: 5_000 } as DOMRect);
      runFrames();
      away.mockRestore();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it('reads nothing when the window loses its focus before the frame comes', () => {
      mount(optionsWith());

      reportAnchor(true);
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it('reads nothing away from the live end', () => {
      mount(optionsWith({ atLiveEndRef: { current: false }, timelineAtLiveEnd: false }));

      reportAnchor(true);
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it.each([
      ['in history linked to the live timeline', '$linked', 1],
      ['in history cut off from the live timeline', '$detached', 0],
      ['not loaded', '$unloaded', 0],
    ])('with the read marker %s (%s), sends %i main receipts', (_where, marker, receipts) => {
      mount(optionsWith({ room: roomWithTimelines, readUptoEventIdRef: { current: marker } }));

      reportAnchor(true);
      runFrames();
      expect(markMainTimelineAsRead).toHaveBeenCalledTimes(receipts);
    });

    it('reads another room the view shows from a fresh report of the anchor', () => {
      const options = optionsWith();
      mount(options);
      const observer = observers.at(-1);
      const unobserved = observer?.unobserve.mock.calls.length ?? 0;

      // The view stays mounted from one room to the next, at the live end of each: the anchor
      // stays within reach, so only observing it afresh makes it report for the next room.
      const next = { roomId: '!next:example.org' } as Room;
      rerender({ ...options, room: next });
      expect(observers.at(-1)).toBe(observer);
      expect(observer?.unobserve).toHaveBeenCalledTimes(unobserved + 1);
      expect(observer?.observe).toHaveBeenLastCalledWith(anchor);

      reportAnchor(true);
      runFrames();
      expect(markMainTimelineAsRead).toHaveBeenCalledWith(mx, next.roomId, false);
    });

    it('reads the room from the fresh report once the view is back at its live end', () => {
      const options = optionsWith({ atLiveEndRef: { current: false }, timelineAtLiveEnd: false });
      mount(options);
      const observer = observers.at(-1);

      options.atLiveEndRef.current = true;
      rerender({ ...options, timelineAtLiveEnd: true });
      expect(observers.at(-1)).toBe(observer);
      expect(observer?.unobserve).toHaveBeenCalledWith(anchor);
      expect(observer?.observe).toHaveBeenLastCalledWith(anchor);

      reportAnchor(true);
      runFrames();
      expect(markMainTimelineAsRead).toHaveBeenCalledWith(mx, room.roomId, false);
    });

    it('does not mark the room or classic thread replies read when re-observed 60-90 px above the bottom', () => {
      const area = document.createElement('div');
      vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 500));
      // Reader scrolled 60 px up and a 30 px grouped thread reply arrived (anchor now 90 px below
      // the viewport: still inside the 96 px Jump-to-Latest band, outside the 2 px read edge).
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 590, 400, 0));
      const reply = { getId: () => '$classic-reply' } as unknown as MatrixEvent;
      const setAtBottom = vi.fn();
      const options = optionsWith({
        atLiveEndRef: { current: false },
        classicRows: () => [reply],
        getScrollElement: () => area,
        setAtBottom,
        timelineAtLiveEnd: false,
      });
      mount(options);

      // Window extends to the live end, triggering unobserve/observe on both observers.
      options.atLiveEndRef.current = true;
      rerender({ ...options, timelineAtLiveEnd: true });
      reportObserver(bottomObserver(), true);
      reportObserver(readEdgeObserver(), false);
      runFrames();

      expect(setAtBottom).toHaveBeenCalledWith(true);
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();

      // Even if a stale read-edge report or window refocus fires while 90 px up, stillReading
      // refuses receipts outside the 2 px follow edge.
      reportObserver(readEdgeObserver(), true);
      focusWindow();
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();
    });

    it('marks the room and classic thread replies read once a reader 10 px up scrolls down to the exact bottom edge', () => {
      const area = document.createElement('div');
      vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 500));
      const placeAnchor = (top: number) =>
        vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 400, 0));
      // Reader is 10 px up, then a short 30 px message arrives (anchor at 540, still inside 96 px).
      placeAnchor(510);
      const reply = { getId: () => '$classic-reply' } as unknown as MatrixEvent;
      mount(
        optionsWith({
          classicRows: () => [reply],
          getScrollElement: () => area,
        })
      );

      // 96 px observer stays intersecting throughout; 2 px observer is not intersecting.
      reportObserver(bottomObserver(), true);
      reportObserver(readEdgeObserver(), false);
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();

      // Short arrival pushes anchor to 40 px below viewport (still inside 96 px).
      placeAnchor(540);
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();

      // Reader scrolls down to exact bottom (0 px): 96 px observer stays silent, 2 px observer fires.
      placeAnchor(500);
      reportObserver(readEdgeObserver(), true);
      runFrames();
      expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(mx, room.roomId, false);
      expect(markShownThreadRepliesAsRead).toHaveBeenCalledExactlyOnceWith(
        mx,
        room.roomId,
        [reply],
        false
      );
    });
  });

  describe('a thread at its bottom', () => {
    const openThread = { threadId: '$thread', threadEventsLength: 2 };
    /** Lets the scroll area come to rest, then runs the frames that rest scheduled. */
    const rest = async () => {
      await restScroll();
      runFrames();
    };
    /** A scroll area whose lower edge is at 500 px. */
    const restingArea = () => {
      const area = document.createElement('div');
      vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 500));
      return area;
    };
    const anchorAt = (top: number) =>
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 400, 0));

    it('waits for opening scroll corrections to settle before reading the thread', async () => {
      const area = document.createElement('div');
      mount(optionsWith({ ...openThread, getScrollElement: () => area }));
      runFrames();
      expect(markThreadAsRead).not.toHaveBeenCalled();

      await rest();
      expect(markThreadAsRead).toHaveBeenCalledTimes(1);
    });

    it('waits until a landing correction brings the newest reply into view before reading the thread', async () => {
      const area = restingArea();
      // The view rests 38 px short of the bottom, within the 96 px that count as at the bottom.
      anchorAt(538);
      mount(optionsWith({ ...openThread, getScrollElement: () => area }));
      runFrames();
      await rest();
      expect(markThreadAsRead).not.toHaveBeenCalled();

      // The correction lands the view at the newest reply.
      anchorAt(500);
      await rest();
      expect(markThreadAsRead).toHaveBeenCalledTimes(1);
    });

    it('reads the thread after a few rests when the reader stays within the 2 px follow edge', async () => {
      const area = restingArea();
      anchorAt(502);
      mount(optionsWith({ ...openThread, getScrollElement: () => area }));
      runFrames();
      for (let time = 0; time < 3; time += 1) {
        // eslint-disable-next-line no-await-in-loop
        await rest();
        expect(markThreadAsRead).not.toHaveBeenCalled();
      }
      await rest();
      expect(markThreadAsRead).toHaveBeenCalledTimes(1);
    });

    it('does not read the thread when the reader stays 38 px above the bottom', async () => {
      const area = restingArea();
      anchorAt(538);
      mount(optionsWith({ ...openThread, getScrollElement: () => area }));
      runFrames();
      for (let time = 0; time < 4; time += 1) {
        // eslint-disable-next-line no-await-in-loop
        await rest();
        expect(markThreadAsRead).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['its newest replies are not loaded', { threadTailLoaded: false }],
      ['it is still loading', { threadInitialRenderMode: 'loading' as const }],
      ['it has no rows', { threadEventsLength: 0 }],
    ])('is not read while %s', (_why, overrides: Partial<ControllerOptions>) => {
      mount(optionsWith({ ...openThread, ...overrides }));

      reportAnchor(true);
      focusWindow();
      runFrames();
      expect(markThreadAsRead).not.toHaveBeenCalled();
    });

    it.each([
      ['a phone navigation drawer covers', phoneNavDrawerOpenAtom],
      ["a plugin's cover hides", conversationCoveredAtom],
    ])('leaves a reply unread while %s it, then reads it', (_what, atom) => {
      const store = getDefaultStore();
      const rows = [
        { getId: () => '$thread' },
        { getId: () => '$reply-1' },
      ] as unknown as MatrixEvent[];
      const options = optionsWith({ ...openThread, threadEvents: rows });
      act(() => store.set(atom, true));
      try {
        mount(options);
        runFrames();
        const moreRows = [...rows, { getId: () => '$reply-2' } as unknown as MatrixEvent];
        rerender({ ...options, threadEventsLength: 3, threadEvents: moreRows });
        runFrames();
        expect(markThreadAsRead).not.toHaveBeenCalled();

        act(() => store.set(atom, false));
        runFrames();
        expect(markThreadAsRead).toHaveBeenCalledTimes(1);
      } finally {
        act(() => store.set(atom, false));
      }
    });

    it("is read in another conversation view while a side panel hides the room's page, and not while that view does not show", () => {
      const store = getDefaultStore();
      const inView = (options: ControllerOptions) => (
        <ConversationViewContext.Provider value="thread-view">
          <Probe options={options} />
        </ConversationViewContext.Provider>
      );
      act(() => store.set(conversationBehindPanelAtom, true));
      try {
        // Mounted, the view does not show yet: a folded side panel keeps it out of sight.
        act(() => {
          probe = create(inView(optionsWith(openThread)));
        });
        runFrames();
        expect(markThreadAsRead).not.toHaveBeenCalled();
        act(() => probe?.unmount());
        act(() =>
          store.set(shownConversationViewsAtom, [
            { view: 'thread-view', roomId: room.roomId, threadId: '$thread' },
          ])
        );
        act(() => {
          probe = create(inView(optionsWith(openThread)));
        });
        runFrames();
        expect(markThreadAsRead).toHaveBeenCalledTimes(1);

        // A phone's navigation drawer hides it, and a new reply waits until the drawer goes.
        act(() => store.set(phoneNavDrawerOpenAtom, true));
        const rows = [
          { getId: () => '$thread' },
          { getId: () => '$reply-1' },
          { getId: () => '$reply-2' },
        ] as unknown as MatrixEvent[];
        act(() =>
          probe?.update(
            inView(optionsWith({ ...openThread, threadEventsLength: 3, threadEvents: rows }))
          )
        );
        runFrames();
        expect(markThreadAsRead).toHaveBeenCalledTimes(1);
        act(() => store.set(phoneNavDrawerOpenAtom, false));
        runFrames();
        expect(markThreadAsRead).toHaveBeenCalledTimes(2);
        expect(vi.mocked(markThreadAsRead).mock.lastCall?.[5]).toBe(rows);
      } finally {
        act(() => store.set(conversationBehindPanelAtom, false));
        act(() => store.set(phoneNavDrawerOpenAtom, false));
        act(() => store.set(shownConversationViewsAtom, []));
      }
    });

    it('is read on the next frame when it opens there, and again for each new reply', () => {
      const rows = [
        { getId: () => '$thread' },
        { getId: () => '$reply-1' },
      ] as unknown as MatrixEvent[];
      const options = optionsWith({ ...openThread, threadEvents: rows });
      mount(options);
      expect(markThreadAsRead).not.toHaveBeenCalled();

      runFrames();
      expect(markThreadAsRead).toHaveBeenCalledTimes(1);
      // As far as the rows it renders.
      expect(markThreadAsRead).toHaveBeenLastCalledWith(
        mx,
        room.roomId,
        '$thread',
        false,
        undefined,
        rows
      );

      const moreRows = [...rows, { getId: () => '$reply-2' } as unknown as MatrixEvent];
      rerender({ ...options, threadEventsLength: 3, threadEvents: moreRows });
      runFrames();
      expect(markThreadAsRead).toHaveBeenCalledTimes(2);
      expect(markThreadAsRead).toHaveBeenLastCalledWith(
        mx,
        room.roomId,
        '$thread',
        false,
        undefined,
        moreRows
      );
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    it('is not read when the reader left the thread before the frame comes', () => {
      const options = optionsWith(openThread);
      mount(options);
      rerender({ ...options, threadId: '$other-thread' });
      frames.splice(1);

      runFrames();
      expect(markThreadAsRead).not.toHaveBeenCalled();
    });

    it('is not read when the reader scrolled away before the frame comes', () => {
      mount(optionsWith(openThread));
      const away = vi
        .spyOn(anchor, 'getBoundingClientRect')
        .mockReturnValue({ top: 5_000 } as DOMRect);

      runFrames();
      away.mockRestore();
      expect(markThreadAsRead).not.toHaveBeenCalled();
    });

    it('is not read when the view left the live end or unmounted before the frame comes', () => {
      const atLiveEndRef = { current: true };
      mount(optionsWith({ ...openThread, atLiveEndRef }));
      atLiveEndRef.current = false;
      runFrames();
      act(() => probe?.unmount());

      mount(optionsWith(openThread));
      act(() => probe?.unmount());
      probe = undefined;
      runFrames();
      expect(markThreadAsRead).not.toHaveBeenCalled();
    });

    it('is not read when the window loses its focus before the frame comes', () => {
      // A busy machine: the window lost its focus, and the reply finished, before the frame.
      mount(optionsWith(openThread));
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);

      runFrames();
      expect(markThreadAsRead).not.toHaveBeenCalled();
    });

    it('is not read while the window has no focus', () => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      mount(optionsWith(openThread));

      reportAnchor(true);
      runFrames();
      expect(markThreadAsRead).not.toHaveBeenCalled();
    });

    it('leaves an open thread unread while the desktop window is hidden even if document.hasFocus() is true, then reads it on window-focus', () => {
      let windowFocused = false;
      let shellListener: ((event: DesktopShellEvent) => void) | undefined;
      Object.defineProperty(window, 'mindroomDesktop', {
        configurable: true,
        value: {
          isWindowFocused: () => windowFocused,
          onShellEvent: (listener: (event: DesktopShellEvent) => void) => {
            shellListener = listener;
            return () => {
              shellListener = undefined;
            };
          },
        },
      });

      let readerSees: (() => boolean) | undefined;
      function ReaderSeesProbe({ options }: { options: ControllerOptions }) {
        readerSees = useReaderSees();
        markAsRead = useTimelineReadReceiptController(options).handleMarkAsRead;
        return null;
      }

      const store = getDefaultStore();
      act(() => store.set(conversationCoveredAtom, true));
      try {
        act(() => {
          probe = create(<ReaderSeesProbe options={optionsWith(openThread)} />);
        });
        expect(readerSees?.()).toBe(false);

        act(() => store.set(conversationCoveredAtom, false));
        expect(readerSees?.()).toBe(false);
        reportAnchor(true);
        runFrames();
        expect(markThreadAsRead).not.toHaveBeenCalled();

        windowFocused = true;
        expect(readerSees?.()).toBe(true);
        act(() => {
          shellListener?.({ type: 'window-focus', focused: true });
        });
        runFrames();
        expect(markThreadAsRead).toHaveBeenCalledTimes(1);
      } finally {
        act(() => store.set(conversationCoveredAtom, false));
      }
    });
  });

  describe('coming back to the window', () => {
    const liveMarkerOptions = (eventId = '$marker', readUpTo = eventId) => {
      const events = ['$marker', '$arrival', '$latest'].map(
        (id) => new MatrixEvent({ event_id: id, sender: '@writer:example.org' })
      );
      const live = {
        ...timelineDouble(),
        getEvents: () => events,
      };
      return {
        room: {
          roomId: room.roomId,
          myUserId: '@reader:example.org',
          getEventReadUpTo: () => readUpTo,
          getLiveTimeline: () => live,
          getUnfilteredTimelineSet: () => ({
            getLiveTimeline: () => live,
            getTimelineForEvent: (id: string) => (id === '$detached' ? loadedTimelines[id] : live),
          }),
        } as unknown as Room,
        readUptoEventIdRef: { current: eventId },
        unreadInfo: { inLiveTimeline: true, readUptoEventId: eventId },
      };
    };

    const focusArea = (gap = 0) => {
      const area = document.createElement('div');
      vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 800));
      const anchorRect = vi.spyOn(anchor, 'getBoundingClientRect');
      const placeEdge = (gap: number) =>
        anchorRect.mockReturnValue(new DOMRect(0, 800 + gap, 400, 0));
      placeEdge(gap);
      return { area, placeEdge };
    };

    it.each([
      { gap: 0, buttonAtBottom: false },
      { gap: 900, buttonAtBottom: true },
    ])('reads on return when the unread jump leaves a $gap px gap', ({ gap, buttonAtBottom }) => {
      const { area, placeEdge } = focusArea();
      const handleOpenEvent = vi.fn<ControllerOptions['handleOpenEvent']>(
        (_eventId, _highlight, onScroll) => {
          placeEdge(gap);
          onScroll?.(gap > 0);
        }
      );
      const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      mount(
        optionsWith({
          ...liveMarkerOptions(),
          atBottomRef: { current: buttonAtBottom },
          getScrollElement: () => area,
          handleOpenEvent,
        })
      );
      reportAnchor(true);
      runFrames();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();

      focused.mockReturnValue(true);
      focusWindow();
      runFrames();
      expect(handleOpenEvent.mock.lastCall?.slice(0, 2)).toEqual(['$marker', false]);
      expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(mx, room.roomId, false);
      expect(markMainTimelineAsRead).toHaveBeenCalledBefore(handleOpenEvent);
      expect(markRoomAndThreadsAsRead).not.toHaveBeenCalled();
    });

    it.each(['$latest', '$arrival'])(
      'keeps the live edge on the first refocus when the receipt has passed the divider to %s',
      (readUpTo) => {
        const { area } = focusArea();
        const handleOpenEvent = vi.fn();
        const reply = new MatrixEvent({ event_id: '$classic-reply' });
        mount(
          optionsWith({
            ...liveMarkerOptions('$marker', readUpTo),
            classicRows: () => [reply],
            getScrollElement: () => area,
            handleOpenEvent,
          })
        );

        focusWindow();
        expect(handleOpenEvent).not.toHaveBeenCalled();
        expect(markMainTimelineAsRead).not.toHaveBeenCalled();
        runFrames();
        expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(mx, room.roomId, false);
        expect(markShownThreadRepliesAsRead).toHaveBeenCalledExactlyOnceWith(
          mx,
          room.roomId,
          [reply],
          false
        );
      }
    );

    it.each([
      { trigger: 'refocus', gap: 0, current: '$arrival', reads: 1 },
      { trigger: 'refocus', gap: 90, current: '$arrival', reads: 0 },
      { trigger: 'refocus', gap: 0, current: '$detached', reads: 0 },
      { trigger: 'read edge', gap: 0, current: '$arrival', reads: 1 },
      { trigger: 'read edge', gap: 0, current: '$detached', reads: 0 },
    ])(
      '$trigger with a detached divider and receipt $current at gap $gap',
      ({ trigger, gap, current, reads }) => {
        const { area, placeEdge } = focusArea(trigger === 'read edge' ? 90 : gap);
        const handleOpenEvent = vi.fn();
        mount(
          optionsWith({
            ...liveMarkerOptions('$detached', current),
            unreadInfo: { inLiveTimeline: false, readUptoEventId: '$detached' },
            getScrollElement: () => area,
            handleOpenEvent,
          })
        );

        if (trigger === 'read edge') {
          reportObserver(readEdgeObserver(), false);
          placeEdge(gap);
          reportObserver(readEdgeObserver(), true);
        } else {
          focusWindow();
        }
        runFrames();
        expect(handleOpenEvent).not.toHaveBeenCalled();
        expect(markMainTimelineAsRead).toHaveBeenCalledTimes(reads);
      }
    );

    it.each([
      ['above the live follow edge', 90, {}],
      ['outside the live window', 0, { atLiveEndRef: { current: false } }],
      ['when the marker becomes detached', 0, liveMarkerOptions('$detached')],
      ['in Compact', 0, { readsMainTimeline: false }],
    ] as const)('does not jump or read %s', (_why, gap, overrides) => {
      const { area } = focusArea(gap);
      const handleOpenEvent = vi.fn();
      mount(
        optionsWith({
          ...liveMarkerOptions(),
          ...overrides,
          getScrollElement: () => area,
          handleOpenEvent,
        })
      );

      focusWindow();
      runFrames();
      expect(handleOpenEvent).not.toHaveBeenCalled();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });

    const focusClassic = (markerTop: number, accepted = true) => {
      const { area, placeEdge } = focusArea();
      const row = document.createElement('div');
      row.dataset.messageId = '$marker';
      area.append(row);
      const rowRect = vi.spyOn(row, 'getBoundingClientRect');
      const placeMarker = (top: number) => rowRect.mockReturnValue(new DOMRect(0, top, 400, 40));
      placeMarker(markerTop);
      const reply = { getId: () => '$classic-reply' } as MatrixEvent;
      const options = optionsWith({
        ...liveMarkerOptions(),
        classicRows: () => [reply],
        getScrollElement: () => area,
        handleOpenEvent: (_eventId, _highlight, onScroll) => onScroll?.(accepted),
      });
      mount(options);
      focusWindow();
      return { options, placeEdge, placeMarker, reply };
    };

    it.each(['declined', 'stationary', 'backgrounded', 'switched rooms'] as const)(
      'keeps Classic replies on the guarded read path when the jump is %s',
      async (outcome) => {
        const { options, reply } = focusClassic(300, outcome !== 'declined');
        expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(mx, room.roomId, false);
        if (outcome === 'backgrounded') vi.spyOn(document, 'hasFocus').mockReturnValue(false);
        if (outcome === 'switched rooms') {
          const next = { ...roomWithTimelines, roomId: '!next:example.org' } as Room;
          rerender({ ...options, room: next });
        }
        if (outcome !== 'declined') {
          runFrames();
          expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();
          await restScroll();
        }
        expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();
        runFrames();
        if (outcome === 'stationary' || outcome === 'declined') {
          expect(markShownThreadRepliesAsRead).toHaveBeenCalledExactlyOnceWith(
            mx,
            room.roomId,
            [reply],
            false
          );
        } else expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();
        expect(markMainTimelineAsRead).toHaveBeenCalledTimes(1);
      }
    );

    it.each([1, 900])(
      'waits through an early rest before a Classic jump leaves a %i px gap',
      async (gap) => {
        const { placeEdge, placeMarker, reply } = focusClassic(-2_000);
        await restScroll();
        runFrames();
        expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();

        placeMarker(300);
        placeEdge(gap);
        await restScroll();
        runFrames();
        if (gap === 900) {
          expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();
          placeEdge(0);
          reportObserver(readEdgeObserver(), true);
          runFrames();
        }
        expect(markShownThreadRepliesAsRead).toHaveBeenCalledExactlyOnceWith(
          mx,
          room.roomId,
          [reply],
          false
        );
      }
    );

    it('reads the room directly without a read marker in the live timeline', () => {
      const handleOpenEvent = vi.fn();
      mount(optionsWith({ handleOpenEvent }));

      focusWindow();
      runFrames();
      expect(handleOpenEvent).not.toHaveBeenCalled();
      expect(markMainTimelineAsRead).toHaveBeenCalledTimes(1);
    });

    it('reads an open thread at its live end', () => {
      mount(optionsWith({ threadId: '$thread', threadEventsLength: 1 }));
      runFrames();
      vi.mocked(markThreadAsRead).mockClear();

      focusWindow();
      runFrames();
      expect(markThreadAsRead).toHaveBeenCalledTimes(1);
    });

    it('does not jump or read when the document is hidden', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      const handleOpenEvent = vi.fn();
      mount(optionsWith({ ...liveMarkerOptions(), handleOpenEvent }));

      focusWindow();
      runFrames();
      expect(handleOpenEvent).not.toHaveBeenCalled();
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    });
  });

  describe('Mark as Read', () => {
    it('reads the open thread at once', () => {
      mount(optionsWith({ hideActivity: true, threadId: '$thread', threadTailLoaded: false }));

      act(() => markAsRead?.());
      expect(markThreadAsRead).toHaveBeenCalledWith(mx, room.roomId, '$thread', true);
      expect(markRoomAndThreadsAsRead).not.toHaveBeenCalled();
    });

    it('reads the room and every thread at once, keeping its identity while its inputs stay', () => {
      const options = optionsWith({ hideActivity: true });
      mount(options);
      const first = markAsRead;

      act(() => markAsRead?.());
      expect(markRoomAndThreadsAsRead).toHaveBeenCalledWith(mx, room.roomId, true);
      expect(markThreadAsRead).not.toHaveBeenCalled();

      rerender({ ...options, atBottom: false, threadEventsLength: 4 });
      expect(markAsRead).toBe(first);
      rerender({ ...options, hideActivity: false });
      expect(markAsRead).not.toBe(first);
    });
  });
});
