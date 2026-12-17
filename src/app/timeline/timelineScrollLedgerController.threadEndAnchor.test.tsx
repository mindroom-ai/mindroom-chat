// @vitest-environment jsdom
import { setTimeout as wait } from 'node:timers/promises';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { fireEvent, within } from '@testing-library/react';
import parse from 'html-react-parser';
import {
  useCallback,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalDecisionControls } from '../approvals/ApprovalDecisionControls';
import * as deepTrace from '../diagnostics/deepTrace';
import * as timelineDebug from '../diagnostics/timelineDebug';
import * as attachments from '../event-store/cache/attachmentRepository';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { parseToolApprovalContent } from '../matrix/protocol/toolApproval';
import { RunErrorCard } from '../messages/agent-run/RunErrorCard';
import { PasteInlinePreview } from '../messages/content/PasteInlinePreview';
import { VoiceAudioContent } from '../messages/content/VoiceAudioContent';
import { voiceAudioPlayback } from '../messages/content/voice/voiceAudioPlayback';
import { InlineImage } from '../messages/html/InlineImage';
import { getReactCustomHtmlParser } from '../messages/html/react-custom-html-parser';
import { LiveReplyStore } from '../messages/live/liveReplyStore';
import { PreviewPlayer } from '../messages/url-preview/UrlPreviewMedia';
import { WorkflowQuestionCard } from '../messages/workflow-run/WorkflowQuestionCard';
import { FootnoteItem, FootnoteLink, FootnoteScopeProvider } from '../rich-text/Footnote';
import { ScrollableTable } from '../rich-text/ScrollableTable';
import { deferred } from '../threads/open/test-utils/deferred';
import { useThreadEditBackfillController } from '../threads/open/threadEditBackfillController';
import { TodoPokeMarker } from '../messages/TodoPokeMarker';
import { useMenuBehaviour } from '../ui/glass/menuBehaviour';
import { Video } from '../ui/media/Media';
import { THREAD_HEADER_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import { RowInteractionScope, useRowInteraction } from '../ui/rowInteraction';
import {
  useTimelineScrollLedgerController,
  type WidthReflowControl,
} from './timelineScrollLedgerController';
import { canWriteScroll, readVirtualizerHoldOffset } from './virtualizerPort';
import { useRoomFocusScrollController } from './roomFocusScrollController';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';
import { useReaderGestureNotification } from './roomTimelineScroll';
import {
  createBottomFollowOwner,
  requestBottomPin,
  type ScrollToBottomState,
} from './bottomFollowOwner';
import { createThreadOpeningVisit } from './threadOpeningVisit';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { createThreadViewportTrace } from './threadViewportTrace';
import {
  useTimelineNavReceipts,
  useTimelineScrollSetup,
  type TimelineEnvironment,
} from './TimelineViewport';
import { CollapsibleMessage } from './CollapsibleMessage';
import { TurnBreak } from './TurnBreak';
import { THREAD_REVEAL_AFTER_MS, useThreadOpeningReveal } from './useThreadOpeningReveal';
import { useThreadAutoPaginateBack } from './roomTimelinePaginationWindow';
import {
  appendMeasuredRow,
  domRect,
  installControllableResizeObserver,
  scrollGeometry,
  scrollInternals,
  stubUserAgent,
  visualTopOf,
} from './test-utils/virtualizerScrollFixture';
import { useThreadPrependViewport } from './useThreadPrependViewport';
import { useFooterBottomPin } from './useFooterBottomPin';
import {
  contentResizeEntries,
  ingestLiveFrame,
  stubResizeObserver,
} from './test-utils/liveEndFixture';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';

const ROW_HEIGHT = 100;
const VIEWPORT_HEIGHT = 600;
const HEADER_PX = 120;
const COMPOSER_PX = 120;
const REAL_BOTTOM = HEADER_PX + 50 * ROW_HEIGHT + COMPOSER_PX - VIEWPORT_HEIGHT;
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DESKTOP_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

const PAGE_ONE = Array.from({ length: 29 }, (_, i) => `$page-1-${i}`);

const enableViewportTrace = () => {
  vi.spyOn(deepTrace, 'isDeepTraceRecording').mockReturnValue(true);
  return vi.spyOn(timelineDebug, 'logTimelineDebug').mockImplementation(() => undefined);
};

const dragTouchTo = (el: HTMLElement, top: number) => {
  el.dispatchEvent(new Event('touchstart'));
  el.scrollTop = top;
  el.dispatchEvent(new Event('scroll'));
};

const setRect = (element: HTMLElement, top: number, height: number) => {
  Object.defineProperty(element, 'offsetHeight', { configurable: true, value: height });
  element.getBoundingClientRect = () =>
    ({ top, bottom: top + height, height, left: 0, right: 0, width: 0 }) as DOMRect;
};

const mountTiles = (
  scrollElement: HTMLElement,
  listHeight: number,
  tiles: readonly { index: number; top: number; height: number }[]
) => {
  const inner = scrollElement.firstElementChild;
  if (!(inner instanceof HTMLElement)) throw new Error('Virtual inner element never mounted');
  setRect(inner, 0, listHeight);
  const nodes = tiles.map(({ index, top, height }) => {
    const tile = document.createElement('div');
    tile.dataset.index = String(index);
    setRect(tile, top, height);
    return tile;
  });
  inner.replaceChildren(...nodes);
};

const mountShrunkNewestTile = (
  scrollElement: HTMLElement,
  listHeight: number,
  newestIndex: number,
  shrunkHeight: number
) =>
  mountTiles(scrollElement, listHeight, [
    { index: newestIndex, top: newestIndex * ROW_HEIGHT, height: shrunkHeight },
  ]);

const noTargets: ThreadTargetCommands = {
  getPending: () => undefined,
  queue: () => undefined,
  complete: () => undefined,
  discard: () => undefined,
  advanceAttempt: () => undefined,
  wakeRetry: () => undefined,
};

const deferredNewestRepair = (index = 49) => {
  const mx = createClient({ baseUrl: 'https://example.org' });
  const room = new Room('!room:example.org', mx, '@reader:example.org');
  const reply = new MatrixEvent({
    type: 'm.room.message',
    event_id: `$m-${index}`,
    sender: '@agent:example.org',
    origin_server_ts: 1000,
    content: { msgtype: 'm.text', body: 'Thinking...' },
  });
  const body = 'The completed reply has more to read.';
  const edit = new MatrixEvent({
    ...reply.event,
    event_id: '$edit',
    origin_server_ts: 2000,
    content: {
      msgtype: 'm.text',
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: 'm.replace', event_id: reply.getId() },
    },
  });
  const fetch = deferred<Awaited<ReturnType<typeof mx.relations>>>();
  vi.spyOn(mx, 'relations').mockReturnValue(fetch.promise);
  return {
    mx,
    room,
    threadEvents: [reply],
    index,
    async complete() {
      fetch.resolve({ originalEvent: reply, events: [edit], nextBatch: null, prevBatch: null });
      await wait(0);
      expect(reply.getContent().body).toBe(body);
    },
  };
};

describe('thread end-anchoring delegates bottom-following to the thread pin hooks', () => {
  let dispose: (() => void) | undefined;
  const origUA = navigator.userAgent;
  const origPlatform = navigator.platform;
  const origTouchPoints = navigator.maxTouchPoints;

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    stubUserAgent(origUA, origPlatform, origTouchPoints);
    document.body.replaceChildren();
  });

  const mountThread = async (
    initialScrollTop?: number,
    opensAtLatest = false,
    coldStub?: 'hidden' | 'visible' | 'preview' | 'empty' | 'spinner',
    reader?:
      | 'root-link'
      | 'link'
      | 'editor'
      | 'media-editor'
      | 'summary'
      | 'default-details'
      | 'show-full'
      | 'fade'
      | 'todo'
      | 'turn-break'
      | 'run-error'
      | 'unread'
      | ReactElement,
    repair?: ReturnType<typeof deferredNewestRepair>,
    liveReplies?: LiveReplyStore,
    footerProbe: HTMLElement | null = null
  ) => {
    const readerName = typeof reader === 'string' ? reader : undefined;
    const unread = reader === 'unread';
    const reactGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prevActEnv = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = false;

    const mounted: {
      virtualizer?: ReturnType<typeof useTimelineScrollLedgerController>['virtualizer'];
      prepend?: ReturnType<typeof useThreadPrependViewport>;
      clearReaderChoice?: () => void;
      hasReaderChoice?: () => boolean;
    } = {};
    let renderedListHeight = 0;
    let extraContentHeight = 0;
    let nextRefCommit: (() => void) | undefined;

    const {
      element: scrollElement,
      viewport,
      scrollTo,
      writes,
    } = scrollGeometry(
      () => HEADER_PX + renderedListHeight + COMPOSER_PX + extraContentHeight,
      VIEWPORT_HEIGHT
    );
    scrollElement.scrollTop = initialScrollTop ?? 0;
    scrollElement.getBoundingClientRect = () => domRect(0, viewport.height, viewport.width);
    if (unread) {
      scrollElement.style.scrollPaddingTop = '150px';
      scrollElement.setAttribute('data-thread-header-bottom-gap', '32');
    }
    const controlRect = (node: HTMLElement | null, start: number) => {
      if (node)
        node.getBoundingClientRect = () => domRect(HEADER_PX + start - scrollElement.scrollTop, 20);
    };

    const root = createRoot(scrollElement);
    dispose = () => {
      flushSync(() => root.unmount());
      reactGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    };

    const pins: { current: ScrollToBottomState } = { current: { count: 0, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);
    const paginateBack = vi.fn(async (): Promise<void> => undefined);
    const paginatable = coldStub === 'hidden' || coldStub === 'visible' || coldStub === 'preview';
    const empty = coldStub === 'empty' || coldStub === 'spinner';
    const defaultVisit = '$thread-1';
    const rootKey = reader === 'root-link' ? defaultVisit : '$root';
    const initialKeys = empty
      ? []
      : paginatable
        ? [rootKey, '$latest']
        : Array.from({ length: opensAtLatest ? 192 : 50 }, (_, i) => `$m-${i}`);
    let firstRows: number[] | undefined;

    const pendingTargets = { current: noTargets };
    const repairSource = repair ?? deferredNewestRepair();
    const repairThreadId = { current: defaultVisit };
    const readerKey = repair || reader === 'run-error' ? '$m-49' : '$latest';
    function ThreadHarness({ keys, visit }: { keys: string[]; visit: string }) {
      const scrollRef = useRef<HTMLDivElement | null>(scrollElement);
      const alive = useCallback(() => true, []);
      const getScrollElement = useCallback(() => scrollElement, []);
      const widthReflowRef = useRef<WidthReflowControl>({});
      const footerProbeRef = useRef(footerProbe);
      const followLatestRows = useCallback(
        (footerPinDeferred: boolean) => requestBottomPin(pins, false, { footerPinDeferred }),
        []
      );
      useFooterBottomPin(
        scrollElement,
        footerProbeRef,
        followLatestRows,
        widthReflowRef,
        bottomFollow,
        false,
        null,
        true
      );
      const readerScrolledRef = useViewScopedFlag(visit);
      const [trace] = useViewScopedState(visit, () =>
        createThreadViewportTrace('thread-open#1#synthetic')
      );
      const [, forceRender] = useReducer((v: number) => v + 1, 0);
      const divider = useRef<HTMLDivElement>(null);
      const [opening] = useViewScopedState(visit, () =>
        createThreadOpeningVisit(bottomFollow, visit, unread ? 'pending' : 'latest')
      );
      useLayoutEffect(() => {
        opening.commit();
        if (unread) opening.resolve({ eventId: '$m-2', incomplete: false });
      }, [opening]);

      const showLoadingSpinner = coldStub === 'spinner' && keys.length === 0;
      const itemCount = keys.length + Number(showLoadingSpinner);
      const controller = useTimelineScrollLedgerController({
        estimateSize: () => ROW_HEIGHT,
        getItemKey: (index) => (showLoadingSpinner ? 'load-older' : (keys[index] ?? index)),
        getScrollElement,
        widthReflowRef,
        itemCount,
        roomId: '!room:example.org',
        threadId: visit,
        opensAtLatest,
        threadOpeningVisit: visit,
        editingRowKey: readerName?.endsWith('editor') ? readerKey : undefined,
        suspendThreadHistoryAnchor: false,
        anchorSkipLeading: paginatable || showLoadingSpinner ? 1 : 0,
        bottomFollow,
      });
      mounted.virtualizer = controller.virtualizer;
      mounted.clearReaderChoice = () => controller.recordReaderChoice(null);
      mounted.hasReaderChoice = controller.hasThreadReaderChoice;
      mounted.prepend = useThreadPrependViewport({
        scrollRef,
        bottomFollow,
        virtualizer: controller.virtualizer,
      });
      renderedListHeight = controller.virtualizer.getTotalSize();
      const rows = controller.virtualizer.getVirtualItems();
      if (rows.length) firstRows ??= rows.map((row) => row.index);

      const onReaderGesture = useReaderGestureNotification({
        readerScrolledRef,
        onFirstGesture: forceRender,
      });

      const scrollThreadToEnd = useCallback(
        (smooth = false) => {
          controller.virtualizer.scrollToEnd({ behavior: smooth ? 'smooth' : 'auto' });
        },
        [controller.virtualizer]
      );

      useRoomFocusScrollController({
        alive,
        bottomFollow,
        atBottomAnchorRef: { current: null },
        focusScrollResetToken: '!room:example.org',
        threadTargets: pendingTargets.current,
        pendingThreadOpenTick: 0,
        retryPagination: () => undefined,
        roomId: '!room:example.org',
        ownsHeldOffset: () => widthReflowRef.current.ownsHeldOffset?.() ?? false,
        scrollRef,
        scrollThreadToEnd,
        scrollToBottomRef: pins,
        scrollToElement: () => false,
        scrollToItem: () => false,
        setAtBottom: () => undefined,
        setFocusItem: () => undefined,
        suppressFocusPaginationRef: { current: false },
        threadEventIndexMapRef: { current: new Map(keys.map((id, i) => [id, i])) },
        threadFilteredEvents: [],
        threadFilteredEventsRef: { current: [] },
        threadId: visit,
        threadTimelineTick: 0,
        timelineAtLiveEnd: true,
      });

      const readerTookOver = () => !bottomFollow.isOpeningThread(visit);
      const hiddenByReveal = useThreadOpeningReveal({
        viewKey: '!room:example.org|$thread-1',
        trace,
        placement: empty ? 'latest' : undefined,
        rows: keys.map((event_id) => new MatrixEvent({ event_id })),
        scrollRef,
        readerTookOver,
      });
      const hideRows = coldStub === 'hidden' || hiddenByReveal;
      useThreadAutoPaginateBack({
        scrollElement,
        virtualizerRef: useRef(controller.virtualizer),
        threadId: visit,
        paginatingBack: showLoadingSpinner,
        showLoadOlder: !hideRows && (paginatable || (empty && keys.length > 0)),
        hasUserScrollIntent: readerScrolledRef.current.value,
        readerTookOver,
        allowShortWheel: opensAtLatest && coldStub !== 'preview',
        paginateBack,
      });
      const followRepairedEdits = useTimelineLiveEnd({
        bottomFollow,
        widthReflowRef,
        surface: 'thread',
        threadOpening: {
          visit,
          placement: () => opening.placement(false),
          trace,
          hasRows: keys.length > 0,
          scrollThreadToEnd,
          setAtBottom: () => undefined,
          unread: unread
            ? {
                divider,
                measured: opening.measured,
                // The divider fixture supplies synthetic coordinates to isolate ledger anchoring.
                revealed: () => false,
                hasPreview: () => false,
                windowMeasured: () => true,
                scrollToOffset: controller.virtualizer.scrollToOffset,
                anchorMeasurements: controller.anchorUnreadLanding,
              }
            : undefined,
        },
        readMeasurementCorrectionPx: controller.readMeasurementCorrectionPx,
        recordReaderChoice: controller.recordReaderChoice,
        hasThreadReaderChoice: controller.hasThreadReaderChoice,
        itemCount,
        virtualizer: controller.virtualizer,
        roomId: '!room:example.org',
        scrollElement,
        scrollToBottomRef: pins,
        atLiveEndRef: useRef(true),
        contentRef: controller.virtualInnerRef,
        liveReplies,
        matchesReply: (id) => id === (paginatable ? '$latest' : '$m-49'),
        committedView: visit,
        focusItem: undefined,
        onReaderGesture,
        registerLiveEndPin: controller.registerLiveEndPin,
      });

      useThreadEditBackfillController({
        ...repairSource,
        threadId: repair ? visit : undefined,
        threadIdRef: repairThreadId,
        threadTailLoaded: true,
        editResetEpoch: 0,
        readEditResetEpoch: () => 0,
        beginThreadCacheWrite: () => () => undefined,
        notifyThreadEventsChanged: () => undefined,
        onEditsApplied: () => {
          followRepairedEdits();
          controller.virtualizer.resizeItem(repairSource.index, ROW_HEIGHT + 200);
        },
      });

      return (
        <div
          ref={(node) => {
            controller.virtualInnerRef.current = node;
            if (node && (footerProbe || unread)) {
              node.getBoundingClientRect = () =>
                domRect(HEADER_PX - scrollElement.scrollTop, renderedListHeight, viewport.width);
            }
            if (node && nextRefCommit) {
              const fn = nextRefCommit;
              nextRefCommit = undefined;
              fn();
            }
          }}
          style={{ height: renderedListHeight, visibility: hideRows ? 'hidden' : undefined }}
        >
          {reader &&
            rows.map((row) => (
              <div
                key={row.key}
                data-index={row.index}
                data-message-id={reader === 'turn-break' ? undefined : row.key}
              >
                {unread && row.index === 2 && (
                  <div
                    ref={(node) => {
                      divider.current = node;
                      controlRect(node, row.start);
                    }}
                  />
                )}
                {row.key === (reader === 'root-link' ? visit : readerKey) &&
                  (typeof reader !== 'string' ? (
                    <RowInteractionScope begin={controller.beginRowInteraction} rowKey={row.key}>
                      {reader}
                    </RowInteractionScope>
                  ) : reader === 'turn-break' ? (
                    <>
                      <div
                        ref={(tile) =>
                          controlRect(tile?.querySelector('button') ?? null, row.start)
                        }
                      >
                        <TurnBreak count={3} open={false} onToggle={() => undefined} />
                      </div>
                      <div data-message-id={row.key}>Reply after the folded messages</div>
                    </>
                  ) : reader === 'summary' || reader === 'default-details' ? (
                    <details>
                      {reader === 'summary' && <summary>Show details</summary>}
                      <span>Example details</span>
                    </details>
                  ) : reader === 'run-error' ? (
                    <RunErrorCard
                      error={{
                        kind: 'runtime_error',
                        title: 'Example error',
                        summary: 'The run stopped.',
                        detail: 'An example technical detail.',
                        retryable: false,
                      }}
                    />
                  ) : reader === 'todo' ? (
                    <TodoPokeMarker
                      poke={{
                        items: [{ id: 'example-task', title: 'Read follow-up', priority: 'low' }],
                        totalCount: 1,
                        rawBody: '',
                      }}
                    />
                  ) : reader === 'show-full' || reader === 'fade' ? (
                    <CollapsibleMessage forceOverflowing>Example folded reply</CollapsibleMessage>
                  ) : !reader.endsWith('editor') ? (
                    <a href="#sample" ref={(node) => controlRect(node, row.start)}>
                      Example link
                    </a>
                  ) : (
                    <div
                      contentEditable
                      data-editable-name={
                        reader === 'editor' ? 'MessageEditor' : 'MediaMessageEditor'
                      }
                      ref={(node) => controlRect(node, row.start)}
                    />
                  ))}
              </div>
            ))}
        </div>
      );
    }

    let currentKeys = initialKeys;
    let currentVisit = defaultVisit;
    const render = (keys = currentKeys, onRefCommit?: () => void, visit = currentVisit) => {
      currentKeys = keys;
      currentVisit = visit;
      nextRefCommit = onRefCommit;
      flushSync(() => root.render(<ThreadHarness keys={keys} visit={visit} />));
    };
    render();
    await wait(0);
    if (initialScrollTop !== undefined) {
      scrollElement.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'PageUp' }));
      scrollElement.scrollTop = initialScrollTop;
      scrollElement.dispatchEvent(new Event('scroll'));
      render();
    } else if (!coldStub) {
      scrollElement.dispatchEvent(new Event('scroll'));
      render();
    }

    return {
      scrollElement,
      viewport,
      scrollTo,
      writes,
      pins,
      bottomFollow,
      paginateBack,
      initialKeys,
      firstRows,
      render,
      clearReaderChoice: () => mounted.clearReaderChoice?.(),
      hasReaderChoice: () => mounted.hasReaderChoice?.(),
      growContent: (px: number) => {
        extraContentHeight += px;
      },
      acceptPage: () => mounted.prepend?.onAccepted(),
      target: (eventId: string) => {
        pendingTargets.current = {
          ...noTargets,
          getPending: () => ({
            requestId: 1,
            eventId,
            threadId: currentVisit,
            attempts: 0,
            highlight: false,
          }),
        };
        render();
        pendingTargets.current = noTargets;
      },
      getVirtualizer: () => {
        if (!mounted.virtualizer) throw new Error('Virtualizer never mounted');
        return mounted.virtualizer;
      },
    };
  };

  const mountIOSThread = async (initialScrollTop?: number) => {
    stubUserAgent(IPHONE_UA, 'iPhone', 5);
    const mountedThread = await mountThread(initialScrollTop);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return mountedThread;
  };

  it.each([false, true])(
    'opens an underfilled cold stub (reader takeover: %s)',
    async (takeover) => {
      const { scrollElement, getVirtualizer, render, scrollTo, writes } = await mountThread(
        undefined,
        false,
        'visible'
      );
      const v = getVirtualizer();
      expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
      expect(scrollInternals(v)._trailing).toBe(0);
      if (takeover)
        scrollElement.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'PageUp' }));
      scrollTo.mockClear();

      render(['$root', ...PAGE_ONE, '$latest']);

      const bottom = HEADER_PX + 31 * ROW_HEIGHT + COMPOSER_PX - VIEWPORT_HEIGHT;
      expect([...new Set(writes())]).toEqual(takeover ? [] : [bottom]);
      expect(scrollElement.scrollTop).toBe(takeover ? 0 : bottom);
      expect(v.scrollOffset ?? Infinity).toBeLessThanOrEqual(bottom);
      expect(scrollInternals(v)._clampedAdjustment).toBeNull();
    }
  );

  it.each([
    ['pointer press', true, new Event('pointerdown', { bubbles: true })],
    ['touch tap', true, new Event('touchstart', { bubbles: true })],
    ['Enter', true, new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })],
    ['Space on the button', true, new KeyboardEvent('keydown', { bubbles: true, key: ' ' })],
    ['Escape', true, new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })],
    ['wheel without range', true, new WheelEvent('wheel', { bubbles: true, deltaY: -3 })],
    ['touch move', false, new Event('touchmove', { bubbles: true })],
    ['PageUp', false, new KeyboardEvent('keydown', { bubbles: true, key: 'PageUp' })],
    [
      'Shift+Tab without message focus',
      true,
      new KeyboardEvent('keydown', { bubbles: true, key: 'Tab', shiftKey: true }),
    ],
  ])('opens after %s in the sticky header (keep opening pin: %s)', async (_, keepPin, event) => {
    const { scrollElement, render } = await mountThread(undefined, true, 'visible');
    const header = document.createElement('div');
    header.setAttribute(THREAD_HEADER_ATTRIBUTE, '');
    const button = document.createElement('button');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    button.append(icon);
    header.append(button);
    scrollElement.append(header);

    const target = event.type === 'pointerdown' ? icon : button;
    target.dispatchEvent(event);
    if (event.type === 'touchstart') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      button.dispatchEvent(new Event('touchend', { bubbles: true }));
    }

    render(['$root', ...PAGE_ONE, '$latest']);
    const bottom = scrollElement.scrollHeight - scrollElement.clientHeight;
    expect(bottom).toBeGreaterThan(0);
    if (event.type === 'touchstart') {
      await Promise.resolve();
      vi.advanceTimersByTime(150);
      await Promise.resolve();
    }
    expect(scrollElement.scrollTop).toBe(keepPin ? bottom : 0);
  });

  it.each(['root-link', 'link', 'editor', 'media-editor', 'turn-break'] as const)(
    'preserves the focused %s and its visible tile through hydration',
    async (reader) => {
      const { scrollElement, initialKeys, render, bottomFollow } = await mountThread(
        undefined,
        true,
        'visible',
        reader
      );
      const sibling = document.createElement('button');
      if (reader === 'root-link') {
        const header = document.createElement('header');
        header.setAttribute(THREAD_HEADER_ATTRIBUTE, '');
        header.append(sibling);
        scrollElement.prepend(header);
      } else document.body.append(sibling);
      sibling.focus();
      const control = scrollElement.querySelector<HTMLElement>(
        reader === 'turn-break'
          ? '[data-turn-break] button'
          : reader.endsWith('editor')
            ? '[contenteditable]'
            : 'a'
      )!;
      if (!reader.endsWith('editor')) {
        sibling.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            key: 'Tab',
            shiftKey: reader === 'link' || reader === 'turn-break',
          })
        );
      } else {
        // The pencil and ArrowUp take over via onStartEdit before the inline editor receives focus.
        bottomFollow.disarm();
      }
      control.focus(); // jsdom does not perform the browser's default focus navigation.
      expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
      expect(document.activeElement).toBe(control);
      const top = control.getBoundingClientRect().top;
      expect(top).toBeLessThan(VIEWPORT_HEIGHT);

      const tail = reader === 'turn-break' ? ['$later-1', '$later-2', '$later-3'] : [];
      render([
        initialKeys[0]!,
        ...PAGE_ONE,
        ...PAGE_ONE.map((key) => `${key}-older`),
        '$latest',
        ...tail,
      ]);
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
      expect(scrollElement.scrollHeight).toBeGreaterThan(scrollElement.clientHeight);
      expect(document.activeElement).toBe(control);
      expect(control.isConnected).toBe(true);
      // The last reply can only be anchored as far as the new bottom; the root need not move.
      expect(control.getBoundingClientRect().top).toBe(
        reader === 'root-link' || reader === 'turn-break'
          ? top
          : Math.max(top, VIEWPORT_HEIGHT - COMPOSER_PX - ROW_HEIGHT)
      );
    }
  );

  it.each(['mouse', 'touch', 'auto-focus'] as const)(
    'keeps a local draft in the chosen reply through hydration (%s)',
    async (focus) => {
      const roomId = '!room:example.org';
      const userId = '@reader:example.org';
      const mx = createClient({ baseUrl: 'https://example.org', userId });
      mx.store.storeRoom(new Room(roomId, mx, userId));
      const approval = parseToolApprovalContent('io.mindroom.tool_approval', {
        approval_id: 'sample',
        tool_name: 'invite',
        agent_name: 'assistant',
        arguments: {},
        status: 'pending',
        requested_at: '2026-09-12T12:00:00Z',
        expires_at: '2999-09-12T12:00:00Z',
        approver_user_id: userId,
      })!;
      const { scrollElement, render, bottomFollow } = await mountThread(
        undefined,
        true,
        'visible',
        focus === 'auto-focus' ? (
          <ApprovalDecisionControls
            record={{
              eventId: '$latest',
              sender: '@agent:example.org',
              wireStatus: 'pending',
              approval,
            }}
            userId={userId}
            now={Date.parse('2026-12-15')}
            action={undefined}
            submit={async () => undefined}
          />
        ) : (
          <MatrixClientProvider value={mx}>
            <WorkflowQuestionCard
              roomId={roomId}
              eventId="$latest"
              question={{
                run: 'sample',
                node: 'ask',
                questionId: 'question',
                requester: userId,
                text: 'What next?',
                options: [],
                freeText: true,
                status: 'open',
                answer: null,
              }}
            />
          </MatrixClientProvider>
        )
      );
      if (focus === 'auto-focus') {
        flushSync(() => scrollElement.querySelector<HTMLButtonElement>('button')!.click());
      }
      const input = scrollElement.querySelector('input')!;
      if (focus !== 'auto-focus') {
        input.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: focus })
        );
        input.focus(); // jsdom does not perform the pointer's default focus.
        input.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: focus })
        );
      }
      expect(document.activeElement).toBe(input);
      fireEvent.keyDown(input, { key: 'd' });
      fireEvent.change(input, { target: { value: 'draft answer' } });
      render(['$root', ...PAGE_ONE, '$latest', ...PAGE_ONE.map((id) => `${id}-later`)]);
      scrollElement.dispatchEvent(new Event('scroll'));
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('draft answer');
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
    }
  );

  it.each(['paste', 'spoiler click', 'spoiler Enter'] as const)(
    'keeps a reader at the in-place %s reveal rather than following hydration',
    async (choice) => {
      const client = createClient({ baseUrl: 'https://example.org' });
      if (choice === 'paste') {
        vi.spyOn(attachments, 'downloadCachedAttachment').mockReturnValue(deferred<Blob>().promise);
      }
      const { scrollElement, render, bottomFollow } = await mountThread(
        undefined,
        true,
        'visible',
        <MatrixClientProvider value={client}>
          {choice === 'paste' ? (
            <PasteInlinePreview
              autoPreview={false}
              chars={100}
              match={{
                event: new MatrixEvent({}),
                attachment: {
                  id: 'paste',
                  chars: 100,
                  size: 100,
                  fileName: 'sample.txt',
                  mimeType: 'text/plain',
                  mxcUri: 'mxc://example.org/sample',
                },
              }}
            />
          ) : (
            parse(
              '<span data-mx-spoiler="Hidden"><strong>Example</strong></span>',
              getReactCustomHtmlParser(client, undefined, { linkifyOpts: {} })
            )
          )}
        </MatrixClientProvider>
      );
      const reply = scrollElement.querySelector<HTMLElement>('[data-message-id="$latest"]')!;
      const control = (
        choice === 'paste'
          ? Array.from(reply.querySelectorAll('button')).find(
              (button) => button.textContent === 'Load preview'
            )
          : reply.querySelector<HTMLElement>('[role="button"]')
      )!;
      if (choice === 'spoiler Enter') {
        control.focus();
        fireEvent.keyDown(control, { key: 'Enter' });
      } else {
        const target = choice === 'paste' ? control : control.querySelector('strong')!;
        target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
        target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
        await Promise.resolve();
        flushSync(() => target.click());
      }
      if (choice === 'paste') expect(reply.querySelector('[aria-busy="true"]')).not.toBeNull();
      else expect(control.hasAttribute('role')).toBe(false);
      render(['$root', ...PAGE_ONE, '$latest', ...PAGE_ONE.map((id) => `${id}-later`)]);
      scrollElement.dispatchEvent(new Event('scroll'));
      expect(reply.isConnected).toBe(true);
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
    }
  );

  it.each(['reference', 'backref', 'missing', 'prevented'] as const)(
    'keeps the visible footnote destination only after a successful %s activation',
    async (action) => {
      const chosen = action === 'reference' || action === 'backref';
      const { scrollElement, render, bottomFollow, getVirtualizer } = await mountThread(
        undefined,
        true,
        'visible',
        <FootnoteScopeProvider>
          <FootnoteLink
            footnoteId="fnref1"
            href={action === 'missing' ? '#fn2' : '#fn1'}
            onClick={action === 'prevented' ? (event) => event.preventDefault() : undefined}
          >
            Citation
          </FootnoteLink>
          <ol>
            <FootnoteItem footnoteId="fn1">
              Definition{' '}
              <FootnoteLink href="#fnref1" backref>
                Return
              </FootnoteLink>
            </FootnoteItem>
          </ol>
        </FootnoteScopeProvider>
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const reply = scrollElement.querySelector<HTMLElement>('[data-message-id="$latest"]')!;
      const [reference, backref] = reply.querySelectorAll('a');
      const target = action === 'backref' ? reference! : reply.querySelector('li')!;
      const source = action === 'backref' ? backref! : reference!;
      // The link and target are already visible, so block:nearest does not move the scroller.
      const scrollIntoView = vi.fn();
      Object.defineProperty(target, 'scrollIntoView', { value: scrollIntoView });
      source.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      source.focus();
      source.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      await Promise.resolve();
      source.click();
      expect(scrollIntoView).toHaveBeenCalledTimes(chosen ? 1 : 0);
      expect(document.activeElement).toBe(chosen ? target : source);
      expect(scrollElement.scrollTop).toBe(0);

      render(['$root', ...PAGE_ONE, '$latest', ...PAGE_ONE.map((id) => `${id}-later`)]);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      scrollElement.dispatchEvent(new Event('scroll'));
      if (chosen) {
        const tile = getVirtualizer().measurementsCache.find((row) => row.key === '$latest')!;
        const top = HEADER_PX + tile.start - scrollElement.scrollTop;
        expect(top).toBeGreaterThanOrEqual(0);
        expect(top).toBeLessThan(VIEWPORT_HEIGHT);
        expect(target.isConnected).toBe(true);
        expect(document.activeElement).toBe(target);
      } else {
        expect(scrollElement.scrollTop).toBe(
          scrollElement.scrollHeight - scrollElement.clientHeight
        );
      }
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(!chosen);
    }
  );

  it('keeps the phone table in view when Read by row makes the same reply taller', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(700);
    const { scrollElement, render, getVirtualizer, bottomFollow } = await mountThread(
      undefined,
      true,
      'visible',
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <ScrollableTable readRows={() => ({ headers: ['Month'], rows: [['April']] })}>
          <tbody>
            <tr>
              <td>April</td>
            </tr>
          </tbody>
        </ScrollableTable>
      </ScreenSizeProvider>
    );
    const reply = within(scrollElement);
    const press = async (name: string) => {
      const button = reply.getByRole('button', { name });
      fireEvent.pointerDown(button, { pointerId: 1 });
      fireEvent.pointerUp(button, { pointerId: 1 });
      await Promise.resolve();
      flushSync(() => button.click());
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    };

    await press('Show table'); // Pressing the already-selected chip is not a reading choice.
    expect(reply.getByRole('table')).toBeTruthy();
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);

    await press('Read by row');
    expect(reply.getByRole('listitem').textContent).toBe('MonthApril');
    // Model the taller layout of the reply already on screen. No events were added.
    getVirtualizer().resizeItem(1, ROW_HEIGHT + 720);
    render();
    expect(scrollElement.scrollHeight - scrollElement.clientHeight).toBeGreaterThan(500);
    expect(scrollElement.scrollTop).toBe(0);
  });

  it('keeps a playing inline URL preview in view when the rest of the thread arrives', async () => {
    const client = createClient({ baseUrl: 'https://example.org' });
    const { scrollElement, render } = await mountThread(
      undefined,
      true,
      'visible',
      <MatrixClientProvider value={client}>
        <PreviewPlayer
          player={{ url: 'https://example.org/watch', embed: 'https://example.org/embed' }}
          title="Example video"
          className="example-preview"
        />
      </MatrixClientProvider>
    );
    const play = within(scrollElement).getByRole('button', { name: 'Play video' });
    fireEvent.pointerDown(play, { pointerId: 1 });
    fireEvent.pointerUp(play, { pointerId: 1 });
    await Promise.resolve();
    flushSync(() => play.click());
    expect(scrollElement.querySelector('iframe')?.title).toBe('Example video');

    render(['$root', '$latest', ...PAGE_ONE]);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(scrollElement.scrollTop).toBe(0);
    expect(scrollElement.querySelector('iframe')?.title).toBe('Example video');
  });

  it.each(['play', 'seeking'] as const)(
    'keeps the preloaded native player in view after %s',
    async (action) => {
      const { scrollElement, render, bottomFollow } = await mountThread(
        undefined,
        true,
        'visible',
        <>
          <Video controls src="blob:preloaded" title="Preloaded video" />
          <Video controls autoPlay src="blob:preview" title="Autoplay preview" />
        </>
      );
      const video = scrollElement.querySelector('video:not([autoplay])')!;
      fireEvent.loadedData(video);
      fireEvent.play(scrollElement.querySelector('video[autoplay]')!);
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
      fireEvent[action](video);

      render(['$root', '$latest', ...PAGE_ONE]);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(scrollElement.scrollTop).toBe(0);
      expect(video.isConnected).toBe(true);
    }
  );

  it('keeps voice playback controls in view when the rest of the thread arrives', async () => {
    const client = createClient({ baseUrl: 'https://example.org' });
    const startPlayback = vi
      .spyOn(voiceAudioPlayback, 'togglePlay')
      .mockImplementation(() => undefined);
    const { scrollElement, render } = await mountThread(
      undefined,
      true,
      'visible',
      <MatrixClientProvider value={client}>
        <VoiceAudioContent
          mimeType="audio/ogg"
          url="mxc://example.org/voice"
          info={{ duration: 1000 }}
        />
      </MatrixClientProvider>
    );
    const play = within(scrollElement).getByRole('button', { name: 'Play voice message' });
    fireEvent.pointerDown(play, { pointerId: 1 });
    fireEvent.pointerUp(play, { pointerId: 1 });
    await Promise.resolve();
    flushSync(() => play.click());
    expect(startPlayback).toHaveBeenCalledOnce();

    render(['$root', '$latest', ...PAGE_ONE]);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(scrollElement.scrollTop).toBe(0);
    expect(play.isConnected).toBe(true);
  });

  it('keeps an inline image viewer and its return focus through hydration', async () => {
    const client = createClient({ baseUrl: 'https://example.org' });
    const { scrollElement, render } = await mountThread(
      undefined,
      true,
      'visible',
      <InlineImage client={client} mxcUri="mxc://example/photo" src="blob:photo" alt="Notebook" />
    );
    const opener = within(scrollElement).getByRole('button', { name: 'Notebook' });
    const image = within(opener).getByRole('img', { name: 'Notebook' });
    fireEvent.pointerDown(image, { pointerId: 1 });
    opener.focus();
    fireEvent.pointerUp(image, { pointerId: 1 });
    await Promise.resolve();
    flushSync(() => image.click());
    const dialog = within(document.body).getByRole('dialog', { name: 'Notebook' });
    await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    render(['$root', '$latest', ...PAGE_ONE]);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    scrollElement.dispatchEvent(new Event('scroll'));
    expect(dialog.isConnected).toBe(true);
    expect(scrollElement.scrollTop).toBe(0);

    flushSync(() => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    expect(dialog.isConnected).toBe(false);
  });

  it.each(['summary', 'default-details', 'show-full', 'fade', 'todo'] as const)(
    'keeps the chosen %s reply visible when older history lands after the root',
    async (choice) => {
      const { scrollElement, render, getVirtualizer, bottomFollow } = await mountThread(
        undefined,
        true,
        'visible',
        choice
      );
      const target = scrollElement.querySelector<HTMLElement>(
        choice === 'summary'
          ? 'summary'
          : choice === 'default-details'
            ? 'details'
            : choice === 'fade'
              ? '[data-expanded]'
              : 'button'
      )!;
      if (choice === 'fade') {
        target.style.fontSize = '16px';
        setRect(target, HEADER_PX + ROW_HEIGHT, ROW_HEIGHT);
      }
      // The real todo marker starts expanded. Close it before exercising the open action.
      if (choice === 'todo') flushSync(() => target.click());
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      await Promise.resolve();
      flushSync(() => {
        if (choice === 'fade') {
          target.dispatchEvent(
            new MouseEvent('click', {
              bubbles: true,
              cancelable: true,
              clientY: HEADER_PX + 2 * ROW_HEIGHT - 5,
            })
          );
        } else {
          target.click();
          // jsdom has no UA summary node. Match the retargeted click and its native default.
          if (target instanceof HTMLDetailsElement) target.open = true;
        }
      });
      expect(
        scrollElement.querySelector('details[open], [data-expanded="true"], [data-todo-poke-list]')
      ).not.toBeNull();
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);

      render(['$root', ...PAGE_ONE, '$latest']);
      const reply = getVirtualizer().measurementsCache.at(-1)!;
      expect(reply.key).toBe('$latest');
      expect(HEADER_PX + reply.start - scrollElement.scrollTop).toBeLessThan(VIEWPORT_HEIGHT);
    }
  );

  it.each([
    'unregistered dialog trigger',
    'mention profile',
    'unmarked popup inside a disclosure',
    'open details body',
  ] as const)('continues opening after activating a neutral %s inside a reply', async (choice) => {
    const { scrollElement, render, bottomFollow } = await mountThread(undefined, true, 'visible');
    const inner = scrollElement.firstElementChild as HTMLElement;
    const message = appendMeasuredRow(inner, 1, ROW_HEIGHT);
    message.dataset.messageId = '$latest';
    if (choice === 'unmarked popup inside a disclosure') message.dataset.messageDisclosure = '';
    const details =
      choice === 'open details body' && message.appendChild(document.createElement('details'));
    if (details) details.open = true;
    const control = (details || message).appendChild(
      document.createElement(details ? 'span' : choice === 'mention profile' ? 'a' : 'button')
    );
    if (choice === 'mention profile') control.setAttribute('href', '#profile');
    else if (!details) {
      if (choice === 'unregistered dialog trigger') control.setAttribute('aria-haspopup', 'dialog');
      control.setAttribute('aria-expanded', 'false');
    }
    const open = vi.fn((event: Event) => {
      if (choice === 'mention profile') event.preventDefault();
      else control.setAttribute('aria-expanded', 'true');
    });
    control.addEventListener('click', open);
    control.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    render(['$root', ...PAGE_ONE, '$latest']);
    expect(scrollElement.scrollTop).toBe(0);
    control.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    await Promise.resolve();
    control.click();
    expect(open).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

    expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
  });

  it.each(['dismiss', 'edit'] as const)(
    'keeps the preview reply visible through an actions menu and its dialog (%s)',
    async (action) => {
      function Actions() {
        const [step, setStep] = useState<'menu' | 'dialog' | 'edit'>();
        useRowInteraction(step === 'menu');
        useRowInteraction(step === 'dialog');
        return (
          <>
            <button onClick={() => setStep('menu')}>More options</button>
            {step === 'menu' && <button onClick={() => setStep('dialog')}>Open details</button>}
            {step === 'dialog' && (
              <button onClick={() => setStep(action === 'edit' ? 'edit' : undefined)}>
                Close details
              </button>
            )}
            {step === 'edit' && <input aria-label="Edit reply" ref={(node) => node?.focus()} />}
          </>
        );
      }
      const { scrollElement, render, initialKeys, bottomFollow } = await mountThread(
        undefined,
        true,
        'visible',
        <Actions />
      );
      const row = scrollElement.querySelector('[data-message-id="$latest"]');
      const click = (name: string) =>
        flushSync(() => fireEvent.click(within(scrollElement).getByRole('button', { name })));
      click('More options');
      render([...initialKeys, ...PAGE_ONE]);
      expect(scrollElement.scrollTop).toBe(0);
      expect(row?.isConnected).toBe(true);

      click('Open details');
      expect(scrollElement.scrollTop).toBe(0);
      click('Close details');
      if (action === 'edit') {
        expect(document.activeElement).toBe(within(scrollElement).getByRole('textbox'));
      }
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
      expect(scrollElement.scrollTop).toBe(0);
      expect(row?.isConnected).toBe(true);
    }
  );

  it('waits through a stationary press on blank space and opens at latest on release', async () => {
    const { scrollElement, render, scrollTo, writes } = await mountThread(
      undefined,
      true,
      'visible'
    );
    expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
    // This part of the viewport is outside both the sticky header and the measured rows.
    scrollElement.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    scrollTo.mockClear();
    render(['$root', ...PAGE_ONE, '$latest']);
    expect(writes()).toEqual([]);

    scrollElement.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    scrollElement.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
    expect(scrollElement.scrollTop).toBeGreaterThan(0);
  });

  it.each([{ button: 2 }, { button: 0, ctrlKey: true }])(
    'continues opening after a native context press with no pointerup (%j)',
    async (press) => {
      const { scrollElement, render } = await mountThread(undefined, true, 'visible', 'link');
      const link = within(scrollElement).getByRole('link');
      fireEvent.pointerDown(link, { ...press, pointerType: 'mouse', pointerId: 1 });
      fireEvent.contextMenu(link, press);
      // The browser handles a link's context menu without delivering a pointerup to the page.
      render(['$root', ...PAGE_ONE, '$latest']);
      expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
      expect(scrollElement.scrollTop).toBeGreaterThan(0);
    }
  );

  it('does not pull back after a native scrollbar drag on the viewport', async () => {
    const { scrollElement, initialKeys, render, writes, scrollTo } = await mountThread();
    scrollElement.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    const readerTop = scrollElement.scrollTop - 180;
    scrollElement.scrollTop = readerTop;
    scrollElement.dispatchEvent(new Event('scroll'));
    scrollElement.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    scrollTo.mockClear();
    render([...initialKeys, '$newer']);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(writes()).toEqual([]);
    expect(scrollElement.scrollTop).toBe(readerTop);
  });

  it.each([false, true])(
    'holds a bare press through hydration with a collapsed caret (composer previously focused: %s)',
    async (withComposer) => {
      const { scrollElement, render, scrollTo, writes } = await mountThread(
        undefined,
        true,
        'visible'
      );
      const inner = scrollElement.firstElementChild;
      if (!(inner instanceof HTMLElement)) throw new Error('Virtual inner element never mounted');
      const reply = appendMeasuredRow(inner, 1, ROW_HEIGHT);
      reply.dataset.messageId = '$latest';
      reply.textContent = 'Example reply text';
      const composer = document.createElement('textarea');
      document.body.append(composer);
      if (withComposer) composer.focus();
      reply.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      if (withComposer) composer.blur();
      document.getSelection()!.collapse(reply.firstChild, 0);
      scrollTo.mockClear();

      render(['$root', ...PAGE_ONE, '$latest']);
      expect(writes()).toEqual([]);
      expect(scrollElement.scrollTop).toBe(0);

      document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
    }
  );

  it('does not treat pointer focus of a reply link as keyboard takeover', async () => {
    const { scrollElement, bottomFollow, render } = await mountThread(
      undefined,
      true,
      'visible',
      'link'
    );
    const link = scrollElement.querySelector('a')!;
    link.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    link.focus();
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
    render(['$root', ...PAGE_ONE, '$latest']);
    expect(scrollElement.scrollTop).toBe(0);
    link.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
  });

  it('keeps the opening pin after a wheel over hidden rows with no scroll range', async () => {
    const { scrollElement, getVirtualizer, paginateBack, render } = await mountThread(
      undefined,
      true,
      'hidden'
    );
    const wheelDown = () =>
      scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 3 }));
    expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
    fireEvent.wheel(scrollElement, { deltaY: -1 });
    expect(paginateBack).not.toHaveBeenCalled();
    wheelDown();

    const keys = ['$root', ...PAGE_ONE, '$latest'];
    render(keys);
    const bottom = scrollElement.scrollHeight - scrollElement.clientHeight;
    expect(bottom).toBeGreaterThan(0);
    expect(scrollElement.scrollTop).toBe(bottom);

    const cancelScroll = vi.spyOn(getVirtualizer(), 'cancelScroll');
    fireEvent.wheel(scrollElement, { deltaX: 1 });
    expect(cancelScroll).not.toHaveBeenCalled();
    // A vertical wheel hands off once the list can scroll, even at the clamp.
    wheelDown();
    expect(cancelScroll).toHaveBeenCalledTimes(1);
    getVirtualizer().resizeItem(keys.length - 1, ROW_HEIGHT + 200);
    render();
    expect(scrollElement.scrollTop).toBe(bottom);
  });

  it.each(
    ['Chromium', 'Safari'].flatMap((browser) =>
      [
        { deltaX: 1, deltaY: 0 },
        { deltaX: 0, deltaY: 1 },
        { deltaX: 0, deltaY: -1 },
      ].map((delta) => ({ browser, ...delta }))
    )
  )(
    'opens immediately at Latest after a wheel over a short preview ($browser, $deltaX, $deltaY)',
    async ({ browser, deltaX, deltaY }) => {
      stubUserAgent(browser === 'Safari' ? DESKTOP_SAFARI_UA : DESKTOP_CHROME_UA, 'MacIntel', 0);
      const { scrollElement, bottomFollow, paginateBack, render, acceptPage } = await mountThread(
        undefined,
        true,
        'preview',
        'link'
      );
      paginateBack.mockImplementation(async () => {
        acceptPage();
      });
      const preview = within(scrollElement).getByRole('link');
      expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
      fireEvent.wheel(preview, { deltaX, deltaY });
      expect(paginateBack).not.toHaveBeenCalled();
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);

      render(['$root', ...PAGE_ONE, '$latest']);
      const bottom = scrollElement.scrollHeight - scrollElement.clientHeight;
      expect(bottom).toBeGreaterThan(0);
      expect(scrollElement.scrollTop).toBe(bottom);
    }
  );

  it('pages and retries on an upward wheel, but not a pinch, on a settled short list', async () => {
    const { scrollElement, paginateBack, render, acceptPage, bottomFollow } = await mountThread(
      undefined,
      true,
      'visible'
    );
    expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
    paginateBack.mockImplementation(async () => {
      acceptPage();
    });
    fireEvent.wheel(scrollElement, { deltaY: -1, ctrlKey: true });
    expect(paginateBack).not.toHaveBeenCalled();
    fireEvent.wheel(scrollElement, { deltaY: -1 });
    expect(paginateBack).toHaveBeenCalledOnce();
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);

    // The accepted page added no rows. The next wheel can retry without a scroll event.
    fireEvent.wheel(scrollElement, { deltaY: -1 });
    expect(paginateBack).toHaveBeenCalledTimes(2);
    render(['$root', ...PAGE_ONE, '$latest']);
    fireEvent.wheel(scrollElement, { deltaY: -1, ctrlKey: true });
    expect(paginateBack).toHaveBeenCalledTimes(2);
    expect(scrollElement.scrollTop).toBe(0);
  });

  it('does not page older replies when the opening pin scrolls after a wheel over a loading pane', async () => {
    stubUserAgent(DESKTOP_CHROME_UA, 'MacIntel', 0);
    const { scrollElement, paginateBack, render, acceptPage, bottomFollow } = await mountThread(
      undefined,
      true,
      'spinner',
      'link'
    );
    paginateBack.mockImplementation(async () => {
      acceptPage();
    });
    expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
    fireEvent.wheel(scrollElement, { deltaY: -1 });
    expect(paginateBack).not.toHaveBeenCalled();

    // This cache window is short enough to be inside the paging lookahead even at Latest.
    const cached = ['$root', ...PAGE_ONE.slice(0, 8), '$latest'];
    render(cached);
    expect(scrollElement.scrollTop).toBeGreaterThan(0);
    expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
    render(); // Let the reveal inspect the now-mounted last tile.
    expect(getComputedStyle(within(scrollElement).getByRole('link')).visibility).toBe('visible');
    fireEvent.scroll(scrollElement); // The browser reports the opening pin's own scroll.
    expect(paginateBack).not.toHaveBeenCalled();
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);

    render([...cached, '$newer']);
    expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
  });

  it.each(['empty', 'spinner'] as const)(
    'keeps the opening pin and reveal budget until a loading pane has replies (%s)',
    async (stub) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { scrollElement, getVirtualizer, render } = await mountThread(
        undefined,
        true,
        stub,
        'link'
      );
      const inner = scrollElement.firstElementChild as HTMLElement;
      flushSync(() => vi.advanceTimersByTime(THREAD_REVEAL_AFTER_MS));
      expect(inner.style.visibility).toBe('hidden');
      expect(getVirtualizer().options.count).toBe(stub === 'spinner' ? 1 : 0);
      expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
      scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 3 }));

      render(['$root', ...PAGE_ONE, '$latest']);
      const bottom = scrollElement.scrollHeight - scrollElement.clientHeight;
      expect(bottom).toBeGreaterThan(0);
      expect(scrollElement.scrollTop).toBe(bottom);
      fireEvent.scroll(scrollElement); // jsdom does not report the opening pin's own scroll.
      render();
      flushSync(() => vi.advanceTimersByTime(THREAD_REVEAL_AFTER_MS));
      expect(inner.style.visibility).toBe('');
      expect(inner.querySelector('[data-message-id="$latest"]')).not.toBeNull();
    }
  );

  it('starts a long warm thread with the newest virtual rows, before the opening pin', async () => {
    const { firstRows, initialKeys } = await mountThread(undefined, true);
    expect(firstRows?.at(-1)).toBe(initialKeys.length - 1);
    expect(firstRows?.[0]).toBeGreaterThan(100);
  });

  it.each([false, true])(
    'places a preview after the first-paint hold only if opening still owns it (target: %s)',
    async (targetDuringHold) => {
      const { scrollElement, scrollTo, render, target } = await mountThread(0);
      const preview = Array.from({ length: 12 }, (_, index) => `$preview-${index}`);
      const hydrated = [...preview, ...PAGE_ONE, '$latest'];
      render(preview, undefined, '$thread-2');
      expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
      expect(scrollElement.scrollTop).toBeGreaterThan(0);
      scrollElement.dispatchEvent(new Event('scroll'));

      render([]); // The session holds its first paint after the SDK preview committed.
      expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
      scrollElement.scrollTop = 0; // The browser clamps the emptied viewport without input.
      scrollElement.dispatchEvent(new Event('scroll'));
      if (targetDuringHold) target(preview[0]!);
      scrollTo.mockClear();

      render(hydrated);
      if (targetDuringHold) {
        expect(scrollTo).not.toHaveBeenCalled();
        expect(scrollElement.scrollTop).toBe(0);
      } else {
        expect(scrollElement.scrollTop).toBe(
          scrollElement.scrollHeight - scrollElement.clientHeight
        );
      }
    }
  );

  it('does not pull a reader 120px above the real bottom when the last reply grows by 200px', async () => {
    const readerTop = REAL_BOTTOM - 120;
    const { scrollElement, getVirtualizer, render } = await mountThread(readerTop);
    expect(scrollElement.scrollTop).toBe(4520);

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();

    expect(scrollElement.scrollTop).toBe(4520);
  });

  it.each([false, true])(
    'follows repair growth at the true edge only while opening (selected: %s)',
    async (selected) => {
      const { scrollElement, getVirtualizer, render, bottomFollow } = await mountThread();
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
      const selection = document.getSelection()!;
      if (selected) {
        const inner = scrollElement.firstElementChild as HTMLElement;
        const message = appendMeasuredRow(inner, 48, ROW_HEIGHT);
        message.dataset.messageId = '$m-48';
        message.textContent = 'Keep reading this reply';
        selection.selectAllChildren(message);
        document.dispatchEvent(new Event('selectionchange'));
      }
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(!selected);

      getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
      render();

      expect(scrollElement.scrollTop).toBe(selected ? REAL_BOTTOM : REAL_BOTTOM + 200);
      if (selected) expect(selection.toString()).toBe('Keep reading this reply');
      selection.removeAllRanges();
    }
  );

  it.each(['edge', 'history', 'selection', 'disclosure', 'editor'] as const)(
    'qualifies a delayed repair from the current reader position (%s)',
    async (position) => {
      const repair = deferredNewestRepair();
      const { scrollElement, render, bottomFollow } = await mountThread(
        undefined,
        false,
        undefined,
        position === 'disclosure' ? 'run-error' : position === 'editor' ? 'editor' : undefined,
        repair
      );
      scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      scrollElement.scrollTop = REAL_BOTTOM - 120;
      scrollElement.dispatchEvent(new Event('scroll'));
      render();
      if (position !== 'history') {
        scrollElement.scrollTop = REAL_BOTTOM;
        scrollElement.dispatchEvent(new Event('scroll'));
        render();
      }
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
      const selection = document.getSelection()!;
      if (position === 'selection') {
        const inner = scrollElement.firstElementChild as HTMLElement;
        const message = appendMeasuredRow(inner, 48, ROW_HEIGHT);
        message.textContent = 'Keep this selection in view';
        selection.selectAllChildren(message);
      } else if (position === 'disclosure') {
        const toggle = scrollElement.querySelector<HTMLButtonElement>(
          '[data-message-disclosure-toggle]'
        )!;
        flushSync(() => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
      }
      const top = scrollElement.scrollTop;
      await repair.complete();
      render();
      expect(scrollElement.scrollHeight - scrollElement.clientHeight).toBe(REAL_BOTTOM + 200);
      expect(scrollElement.scrollTop).toBe(position === 'edge' ? REAL_BOTTOM + 200 : top);
      selection.removeAllRanges();
    }
  );

  it.each(['Enter', ' ', 'Tab'])(
    'does not follow row growth after post-open %j in a disclosure',
    async (key) => {
      const { scrollElement, pins, getVirtualizer, render } = await mountThread(
        undefined,
        false,
        undefined,
        'run-error'
      );
      scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 }));
      // Match the ordinary durable-edit request, without arming opening or own-send intent.
      pins.current = { count: pins.current.count + 1, smooth: false, followGrowth: true };
      render();
      const virtualizer = getVirtualizer();
      virtualizer.resizeItem(49, ROW_HEIGHT + 100);
      render();
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 100);

      const toggle = scrollElement.querySelector<HTMLButtonElement>(
        '[data-message-disclosure-toggle]'
      )!;
      const from =
        key === 'Tab' ? document.body.appendChild(document.createElement('button')) : toggle;
      from.focus();
      from.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key }));
      if (key === 'Tab') toggle.focus();
      virtualizer.resizeItem(49, ROW_HEIGHT + 200);
      render();
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 100);

      if (key !== 'Tab') {
        // jsdom does not synthesize the button's native keyboard click.
        flushSync(() => toggle.click());
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        virtualizer.resizeItem(49, ROW_HEIGHT + 300);
        render();
        expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 100);
      }
    }
  );

  it('catches up to the real end after a bare message press spanning row growth', async () => {
    const { scrollElement, scrollTo, getVirtualizer, render } = await mountThread();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
    const message = appendMeasuredRow(scrollElement, 49, ROW_HEIGHT);
    message.dataset.messageId = '$m-49';
    message.textContent = 'Newest example reply';
    message.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    scrollTo.mockClear();

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);

    document.body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(scrollElement.scrollTop).toBe(scrollElement.scrollHeight - scrollElement.clientHeight);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 200);
  });

  const openWithOlderBoundary = async () => {
    const thread = await mountThread();
    const { scrollElement, initialKeys, render } = thread;
    render(['$load-older', ...initialKeys]);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + ROW_HEIGHT);
    scrollElement.dispatchEvent(new Event('scroll'));
    return thread;
  };

  it('opens at latest before any scroll event when hydration removes the older boundary and extends the tail', async () => {
    const { scrollElement, initialKeys, render, scrollTo, writes, bottomFollow } =
      await openWithOlderBoundary();
    scrollTo.mockClear();

    render([...initialKeys, '$newer-1', '$newer-2']);

    // The core first preserves the row across the leading tile removal. Its write is owned.
    expect(writes()[0]).toBe(REAL_BOTTOM);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 2 * ROW_HEIGHT);
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
  });

  it.each([
    ['empty', false],
    ['preview', false],
    ['empty', true],
  ] as const)(
    'reflows before scroll readback after %s hydration (unreported reader movement: %s)',
    async (stub, moved) => {
      stubUserAgent(IPHONE_UA, 'iPhone', 5);
      const log = enableViewportTrace();
      const { fireElementResize } = installControllableResizeObserver();
      const { scrollElement, viewport, render, bottomFollow } = await mountThread(
        undefined,
        true,
        stub,
        undefined,
        undefined,
        undefined,
        document.createElement('div')
      );
      expect(scrollElement.scrollTop).toBe(0);
      render(['$root', ...PAGE_ONE, '$latest']);
      const bottom = scrollElement.scrollHeight - scrollElement.clientHeight;
      expect(bottom).toBeGreaterThan(VIEWPORT_HEIGHT);
      expect(scrollElement.scrollTop).toBe(bottom);

      // The ledger committed at the old offset. No native scroll has reported the pin yet.
      const top = moved ? bottom - 120 : bottom;
      if (moved) scrollElement.scrollTop = top;
      viewport.width -= 15;
      fireElementResize(scrollElement, viewport.width, viewport.height);
      render();
      render();

      expect(scrollElement.scrollTop).toBe(top);
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(!moved);
      const losses = log.mock.calls.filter(([, phase]) => phase === 'thread-viewport-loss');
      if (moved) expect(losses[0]?.[2]).toMatchObject({ scrollTop: top, expectedTop: bottom });
      else expect(losses).toHaveLength(0);
    }
  );

  it('keeps Latest through two newest-row shrinks before the opening scroll reports', async () => {
    stubUserAgent(IPHONE_UA, 'iPhone', 5);
    const log = enableViewportTrace();
    const { scrollElement, getVirtualizer, render, bottomFollow, scrollTo } = await mountThread(
      undefined,
      true,
      'empty'
    );
    const rows = ['$root', ...PAGE_ONE.slice(0, 10), '$latest'];
    render(rows);
    const bottom = scrollElement.scrollHeight - scrollElement.clientHeight;
    expect(bottom).toBeGreaterThan(VIEWPORT_HEIGHT);
    expect(scrollElement.scrollTop).toBe(bottom);
    scrollTo.mockClear();

    const virtualizer = getVirtualizer();
    const index = rows.length - 1;
    expect(virtualizer.getVirtualItems().some((row) => row.index === index)).toBe(true);
    for (const shrink of [35, 60]) {
      mountShrunkNewestTile(scrollElement, rows.length * ROW_HEIGHT, index, ROW_HEIGHT - shrink);
      virtualizer.resizeItem(index, ROW_HEIGHT - shrink);
    }
    // jsdom does not clamp the old offset when the shorter sizer commits.
    render(rows, () => {
      const end = scrollElement.scrollHeight - scrollElement.clientHeight;
      scrollElement.scrollTop = Math.min(scrollElement.scrollTop, end);
    });

    expect(log.mock.calls.filter(([, phase]) => phase === 'thread-viewport-loss')).toEqual([]);
    expect(scrollElement.scrollHeight - scrollElement.clientHeight).toBe(bottom - 60);
    expect(scrollElement.scrollTop).toBe(bottom - 60);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
  });

  it('respects real scrollTop movement during hydration before its scroll event arrives', async () => {
    const log = enableViewportTrace();
    const { scrollElement, initialKeys, render, scrollTo, bottomFollow } = await mountThread();
    const readerTop = REAL_BOTTOM - 120.4;
    scrollTo.mockClear();

    render([...initialKeys, '$newer-1'], () => {
      scrollElement.scrollTop = readerTop;
    });

    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollElement.scrollTop).toBe(readerTop);
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
    expect(log.mock.calls.map(([, phase]) => phase)).toEqual([
      'thread-viewport-placement',
      'thread-viewport-loss',
    ]);
    expect(log.mock.lastCall?.[2]).toMatchObject({
      scrollTop: Math.round(readerTop),
      expectedTop: REAL_BOTTOM,
    });
  });

  it('traces a fitting preview, a held placement, and the landing and loss after hydration', async () => {
    const log = enableViewportTrace();
    const { scrollElement, render, bottomFollow } = await mountThread(
      undefined,
      true,
      'empty',
      'link'
    );
    render(['$root', '$latest']);
    expect(log.mock.lastCall?.slice(1, 3)).toEqual([
      'thread-viewport-reveal',
      expect.objectContaining({ readyAtEnd: true, scrollTop: 0, rowCount: 2 }),
    ]);

    const contact = {};
    bottomFollow.pauseForContact(contact);
    render(['$root', ...PAGE_ONE, '$latest']);
    render();
    expect(scrollElement.scrollTop).toBe(0);
    bottomFollow.endContact(contact);
    render();
    const end = scrollElement.scrollHeight - VIEWPORT_HEIGHT;
    expect(end).toBeGreaterThan(120);
    expect(scrollElement.scrollTop).toBe(end);
    scrollElement.dispatchEvent(new Event('scroll'));
    scrollElement.scrollTop -= 120;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();

    expect(log.mock.calls.slice(1).map(([, phase, payload]) => [phase, payload])).toEqual([
      ['thread-viewport-blocked', expect.objectContaining({ scrollTop: 0 })],
      [
        'thread-viewport-placement',
        { scrollTop: end, clientHeight: VIEWPORT_HEIGHT, scrollHeight: end + VIEWPORT_HEIGHT },
      ],
      [
        'thread-viewport-loss',
        expect.objectContaining({ scrollTop: end - 120, scrollRelease: true }),
      ],
    ]);
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
  });

  it.each(['pointerdown', 'touchstart'])(
    'traces first in-pane %s after hydration',
    async (type) => {
      const log = enableViewportTrace();
      const { scrollElement, render, bottomFollow } = await mountThread(
        undefined,
        true,
        'empty',
        'link'
      );
      render(['$root', ...PAGE_ONE.slice(0, 4), '$latest']);
      render();
      expect(log.mock.calls.map(([, phase]) => phase)).toEqual([
        'thread-viewport-placement',
        'thread-viewport-reveal',
      ]);
      render(['$root', ...PAGE_ONE, '$latest']);
      const openingActive = type === 'pointerdown';
      if (!openingActive) bottomFollow.disarm();
      const { scrollTop, clientHeight, scrollHeight } = scrollElement;
      const contacts = () =>
        log.mock.calls.filter(([, phase]) => phase === 'thread-viewport-contact');
      const dispatchPress = (target: Element, start: string) => {
        target.dispatchEvent(new Event(start, { bubbles: true }));
        const end = start === 'touchstart' ? 'touchend' : 'pointerup';
        target.dispatchEvent(new Event(end, { bubbles: true }));
      };
      dispatchPress(document.body, type);
      expect(contacts()).toHaveLength(0);
      dispatchPress(scrollElement.firstElementChild!, type);
      dispatchPress(scrollElement, 'touchstart');

      expect(contacts()).toEqual([
        [
          'thread-open#1#synthetic',
          'thread-viewport-contact',
          { scrollTop, clientHeight, scrollHeight, openingActive },
          { deepTraceOnly: true },
        ],
      ]);
    }
  );

  it('catches up after a bare press when hydration removes the older boundary and extends the tail', async () => {
    const { scrollElement, initialKeys, render } = await openWithOlderBoundary();

    const message = appendMeasuredRow(scrollElement, initialKeys.length, ROW_HEIGHT);
    message.dataset.messageId = initialKeys.at(-1)!;
    message.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));

    render([...initialKeys, '$newer-1', '$newer-2']);
    // The core preserves the visible row when the boundary above it disappears.
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
    scrollElement.dispatchEvent(new Event('scroll'));

    document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 2 * ROW_HEIGHT);
  });

  it.each(['selection', 'native scroll', 'target'] as const)(
    'does not catch up after %s supersedes opening during a press',
    async (takeover) => {
      const { scrollElement, getVirtualizer, render, target } = await mountThread();
      const message = appendMeasuredRow(scrollElement, 49, ROW_HEIGHT);
      message.dataset.messageId = '$m-49';
      message.textContent = 'Newest example reply';
      message.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
      render();
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);

      if (takeover === 'selection') document.getSelection()?.selectAllChildren(message);
      if (takeover === 'native scroll') scrollElement.scrollTop -= 180; // Scroll event not delivered yet.
      if (takeover === 'target') target('$m-49');
      const readerTop = scrollElement.scrollTop;
      document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      render();
      expect(scrollElement.scrollTop).toBe(readerTop);
      document.getSelection()?.removeAllRanges();
    }
  );

  it.each([
    { dual: false, move: false, header: false },
    { dual: true, move: false, header: false },
    { dual: true, move: true, header: false },
    { dual: true, move: false, header: true },
  ])(
    'checks touch contact at native rest (TouchEvents: $dual, movement: $move, header: $header)',
    async ({ dual, move, header }) => {
      const { scrollElement, getVirtualizer, render } = await mountThread();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const v = getVirtualizer();
      let atRest = false;
      Object.defineProperty(v, '_canWriteScroll', { value: () => atRest, configurable: true });
      const origin = header
        ? scrollElement.appendChild(document.createElement('button'))
        : appendMeasuredRow(scrollElement, 49, ROW_HEIGHT);
      if (header) origin.setAttribute(THREAD_HEADER_ATTRIBUTE, '');
      else origin.dataset.messageId = '$m-49';
      const pointer = (type: string) =>
        new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'touch' });
      origin.dispatchEvent(pointer('pointerdown'));
      if (dual) origin.dispatchEvent(new Event('touchstart', { bubbles: true }));
      v.resizeItem(49, ROW_HEIGHT + 200);
      render();
      document.body.dispatchEvent(pointer('pointerup'));
      await Promise.resolve();
      if (dual) {
        vi.advanceTimersByTime(300);
        expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
        origin.dispatchEvent(new Event('touchend', { bubbles: true }));
        await Promise.resolve();
      }
      expect(readVirtualizerHoldOffset(v)).toBe(0);
      if (move) scrollElement.scrollTop -= 180; // Momentum advances after release without a scroll event.
      const topAtRelease = scrollElement.scrollTop;
      vi.advanceTimersByTime(300);
      expect(scrollElement.scrollTop).toBe(topAtRelease);
      atRest = true;
      vi.advanceTimersByTime(150);
      await Promise.resolve();
      expect(scrollElement.scrollTop).toBe(move ? topAtRelease : REAL_BOTTOM + 200);
    }
  );

  it.each([
    { opening: true, moved: false },
    { opening: true, moved: true },
    { opening: false, moved: false },
  ])(
    'follows fresh growth only without reader motion (opening: $opening, moved: $moved)',
    async ({ opening, moved }) => {
      stubUserAgent(IPHONE_UA, 'iPhone', 5);
      const ro = stubResizeObserver();
      const stream = new LiveReplyStore();
      const { scrollElement, scrollTo, getVirtualizer, render, bottomFollow } = await mountThread(
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        stream
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const v = getVirtualizer();
      const content = scrollElement.firstElementChild as HTMLElement;
      const report = () => ro.resize(contentResizeEntries(content, scrollElement.scrollHeight));
      const grow = (seq: number, reply: string) => {
        ingestLiveFrame(stream, '!room:example.org', seq, reply);
        v.resizeItem(49, ROW_HEIGHT + 120 * (seq + 1));
        render();
        report();
      };
      if (!opening) bottomFollow.disarm();
      report();
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(opening);
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
      const touches = [{ identifier: 1 } as Touch];
      content.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches }));
      content.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches }));
      expect(canWriteScroll(v)).toBe(false);
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
      scrollTo.mockClear();
      grow(0, '$m-49');
      expect(scrollTo).not.toHaveBeenCalled();
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);

      if (moved) scrollElement.scrollTop -= 180;
      const readerTop = scrollElement.scrollTop;
      scrollElement.dispatchEvent(new Event('scroll'));
      content.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: touches }));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(450);
      expect(canWriteScroll(v)).toBe(true);
      expect(scrollTo).not.toHaveBeenCalled();
      ingestLiveFrame(stream, '!room:example.org', 1, '$unrelated');
      report();
      expect(scrollElement.scrollTop).toBe(readerTop);
      grow(1, '$m-49');
      expect(scrollElement.scrollTop).toBe(moved ? readerTop : REAL_BOTTOM + 240);
      stream.clear();
    }
  );

  it('does not recover a disclosure reader choice after visiting another thread', async () => {
    const { scrollElement, render, initialKeys, hasReaderChoice } = await mountThread(
      undefined,
      false,
      undefined,
      'run-error'
    );
    const toggle = scrollElement.querySelector<HTMLButtonElement>(
      '[data-message-disclosure-toggle]'
    )!;
    flushSync(() => toggle.click());
    expect(hasReaderChoice()).toBe(true);
    render(initialKeys, undefined, '$thread-2');
    expect(hasReaderChoice()).toBe(false);
    render(initialKeys, undefined, '$thread-1');
    expect(hasReaderChoice()).toBe(false);
  });

  it.each([
    [48, 'Tab'],
    [48, 'ArrowDown'],
    [48, 'Escape'],
    [49, 'Tab'],
  ] as const)('anchors the opener through repair (row %s, %s)', async (index, key) => {
    function Actions() {
      const [open, setOpen] = useState(false);
      useRowInteraction(open);
      const closeOnEscape = (event: { key: string }) => {
        if (event.key === 'Escape') setOpen(false);
      };
      const menu = useMenuBehaviour<HTMLDivElement>(
        open ? 'menu' : undefined,
        undefined,
        closeOnEscape
      );
      return (
        <>
          <button onClick={() => setOpen(true)} onKeyDown={closeOnEscape}>
            More options
          </button>
          {open &&
            createPortal(
              <div role="menu" {...menu}>
                <button role="menuitem">Reply</button>
              </div>,
              document.body
            )}
        </>
      );
    }
    const repair = deferredNewestRepair(index);
    const { scrollElement, getVirtualizer, render, hasReaderChoice } = await mountThread(
      undefined,
      false,
      undefined,
      <Actions />,
      repair
    );
    const virtualizer = getVirtualizer();
    const inner = scrollElement.firstElementChild as HTMLElement;
    scrollElement.getBoundingClientRect = () => domRect(0, VIEWPORT_HEIGHT);
    inner.getBoundingClientRect = () =>
      domRect(HEADER_PX - scrollElement.scrollTop, virtualizer.getTotalSize());
    render();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
    const opener = within(scrollElement).getByRole('button', { name: 'More options' });
    for (const i of new Set([index, 49])) {
      const row = inner.querySelector<HTMLElement>(`[data-index="${i}"]`)!;
      setRect(row, HEADER_PX + i * ROW_HEIGHT - REAL_BOTTOM, ROW_HEIGHT);
      virtualizer.measureElement(row);
    }
    opener.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    opener.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    opener.focus();
    flushSync(() => opener.click());
    const item = within(document.body).getByRole('menuitem', { name: 'Reply' });
    flushSync(() => fireEvent.keyDown(opener, { key }));
    if (key !== 'Escape') {
      if (key === 'Tab') item.focus(); // The browser's native Tab destination is in the portal.
      expect(document.activeElement).toBe(item);
      flushSync(() => fireEvent.keyDown(item, { key: 'Escape' }));
    }
    expect(item.isConnected).toBe(false);
    if (key === 'Escape')
      opener.blur(); // Direct dismissal need not restore focus to hold the row.
    else opener.focus();
    expect(hasReaderChoice()).toBe(true);
    const y = visualTopOf(virtualizer, scrollElement, 49);
    await repair.complete();
    render();
    expect(scrollElement.scrollHeight - scrollElement.clientHeight).toBe(REAL_BOTTOM + 200);
    expect(visualTopOf(virtualizer, scrollElement, 49)).toBe(y);
    expect(document.activeElement).toBe(key === 'Escape' ? document.body : opener);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + (index < 49 ? 200 : 0));
  });

  it.each(['fresh', 'stale', 'grew while open'] as const)(
    'follows only fresh edge growth after Escape closes a row menu (%s)',
    async (scenario) => {
      function Actions() {
        const [open, setOpen] = useState(false);
        useRowInteraction(open);
        return (
          <>
            <button onClick={() => setOpen(true)}>More options</button>
            {open &&
              createPortal(
                <button
                  onKeyDown={(evt) => {
                    if (evt.key === 'Escape') setOpen(false);
                  }}
                >
                  Reply
                </button>,
                document.body
              )}
          </>
        );
      }
      const ro = stubResizeObserver();
      const stream = new LiveReplyStore();
      const { scrollElement, growContent } = await mountThread(
        undefined,
        true,
        'visible',
        <Actions />,
        undefined,
        stream
      );
      const opener = within(scrollElement).getByRole('button', { name: 'More options' });
      const content = scrollElement.firstElementChild as HTMLElement;
      const report = () => ro.resize(contentResizeEntries(content, scrollElement.scrollHeight));
      const frame = (seq: number) => ingestLiveFrame(stream, '!room:example.org', seq, '$latest');
      report();
      opener.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      opener.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      flushSync(() => opener.click());
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      if (scenario !== 'fresh') frame(0);
      if (scenario === 'grew while open') {
        growContent(240);
        report();
        expect(scrollElement.scrollTop).toBe(0);
      }
      const entry = within(document.body).getByRole('button', { name: 'Reply' });
      entry.focus();
      flushSync(() => fireEvent.keyDown(entry, { key: 'Escape' }));
      expect(entry.isConnected).toBe(false);
      if (scenario !== 'stale') frame(1);
      growContent(240);
      report();
      expect(scrollElement.scrollTop).toBe(
        scenario === 'fresh' ? scrollElement.scrollHeight - scrollElement.clientHeight : 0
      );
      if (scenario === 'fresh') expect(scrollElement.scrollTop).toBeGreaterThan(0);
    }
  );

  it.each(['live frames', 'edit repair'])('follows %s after Jump to Latest', async (growth) => {
    const ro = stubResizeObserver();
    const stream = new LiveReplyStore();
    const repair = growth === 'edit repair' ? deferredNewestRepair() : undefined;
    const {
      bottomFollow,
      scrollElement,
      getVirtualizer,
      pins,
      render,
      growContent,
      clearReaderChoice,
    } = await mountThread(undefined, false, undefined, 'run-error', repair, stream);
    const { mx, room } = repair ?? deferredNewestRepair();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const scrollRef = { current: scrollElement };
    function Jump() {
      const scroll = useTimelineScrollSetup({
        threadViewport: true,
        scrollRef,
        scrollToBottomRef: pins,
      });
      const { handleJumpToLatestTap } = useTimelineNavReceipts(
        {
          mx,
          filters: {},
          settings: { hideActivity: false },
          navigateRoomThread: vi.fn(),
        } as unknown as TimelineEnvironment,
        room,
        { ...scroll, bottomFollow },
        () => undefined,
        {
          atBottom: false,
          atBottomRef: { current: false },
          atLiveEndRef: { current: true },
          threadId: '$thread-1',
          clearHoldOffset: () => undefined,
          clearReaderChoice,
          handleOpenEvent: () => undefined,
          setAtBottom: () => render(),
          timelineAtLiveEnd: true,
        }
      );
      return (
        <button type="button" onClick={handleJumpToLatestTap}>
          Jump to Latest
        </button>
      );
    }
    const content = scrollElement.firstElementChild as HTMLElement;
    const report = () => ro.resize(contentResizeEntries(content, scrollElement.scrollHeight));
    const grow = (seq: number) => {
      ingestLiveFrame(stream, room.roomId, seq, '$m-49');
      getVirtualizer().resizeItem(49, ROW_HEIGHT + 60 * (seq + 1));
      render();
      report();
    };
    try {
      report();
      const toggle = content.querySelector<HTMLButtonElement>('[data-message-disclosure-toggle]')!;
      flushSync(() => toggle.click());
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      grow(0);
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);

      flushSync(() => root.render(<Jump />));
      flushSync(() => host.querySelector('button')!.click());
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 60);
      grow(1);
      expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 120);
      expect(bottomFollow.isArmed()).toBe(false);
      if (repair) {
        scrollElement.dispatchEvent(new Event('scroll'));
        render();
        // The virtualizer's own scroll-to-end command can outlast the live pin.
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
        stream.clear();
        await repair.complete();
        render();
        expect(scrollElement.scrollHeight - scrollElement.clientHeight).toBe(REAL_BOTTOM + 200);
        expect(scrollElement.scrollTop).toBe(REAL_BOTTOM + 200);
        return;
      }
      for (const seq of [2, 3, 4]) {
        // A content ResizeObserver report need not coincide with a virtualizer row adjustment.
        ingestLiveFrame(stream, room.roomId, seq, '$m-49');
        const end = REAL_BOTTOM + 60 * (seq + 1);
        growContent(60);
        report();
        expect(scrollElement.scrollTop).toBe(end);
        scrollElement.dispatchEvent(new Event('scroll'));
      }
    } finally {
      flushSync(() => root.unmount());
      stream.clear();
    }
  });

  it('keeps the visibly selected reply, not the shared root, when a short preview gains older rows', async () => {
    const { scrollElement, bottomFollow, render, getVirtualizer } = await mountThread(
      undefined,
      true,
      'visible'
    );
    expect(scrollElement.scrollHeight).toBe(scrollElement.clientHeight);
    const inner = scrollElement.firstElementChild;
    if (!(inner instanceof HTMLElement)) throw new Error('Virtual inner element never mounted');
    const selected = appendMeasuredRow(inner, 1, ROW_HEIGHT);
    selected.dataset.messageId = '$latest';
    selected.textContent = 'Select this example reply';
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(selected.firstChild!, 0, selected.firstChild!, 11);
    document.dispatchEvent(new Event('selectionchange'));
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);

    render(['$root', ...PAGE_ONE, '$latest']);
    const reply = getVirtualizer().measurementsCache.at(-1)!;
    expect(reply.key).toBe('$latest');
    expect(HEADER_PX + reply.start - scrollElement.scrollTop).toBeLessThan(VIEWPORT_HEIGHT);
    expect(selection.toString()).toBe('Select this');
    selection.removeAllRanges();
  });

  it.each([false, true])(
    'only an accepted Load Older click supersedes opening (accepted: %s)',
    async (accepted) => {
      const { scrollElement, initialKeys, render, acceptPage, bottomFollow } = await mountThread();
      const inner = scrollElement.firstElementChild!;
      const loadOlder = inner.appendChild(document.createElement('button'));
      loadOlder.textContent = 'Load older';
      const onClick = vi.fn(() => {
        if (accepted) acceptPage();
      });
      loadOlder.addEventListener('click', onClick);
      loadOlder.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
      loadOlder.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      await Promise.resolve(); // A real click can be dispatched after the pointerup microtasks.
      expect(bottomFollow.isOpeningThread('$thread-1')).toBe(true);
      loadOlder.click();
      expect(onClick).toHaveBeenCalledOnce();

      render([...initialKeys, '$growth']);
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      expect(scrollElement.scrollTop).toBe(accepted ? REAL_BOTTOM : REAL_BOTTOM + ROW_HEIGHT);
    }
  );

  it('unfolds a visible row in place at the bottom after a click releases the pin', async () => {
    const { scrollElement, getVirtualizer, render } = await mountThread();
    expect(scrollElement.scrollTop).toBe(4640);

    const inner = scrollElement.firstElementChild as HTMLElement;
    const message = appendMeasuredRow(inner, 49, ROW_HEIGHT);
    message.dataset.messageId = '$m-49';
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    message.append(details);
    details.append(summary);
    summary.click();
    render();

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();

    expect(scrollElement.scrollTop).toBe(4640);
  });

  it('follows live-reply growth while latest-row pin holds, then unfolds in place after a click', async () => {
    const { scrollElement, pins, getVirtualizer, render, bottomFollow } = await mountThread();
    scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 }));
    render();

    // A qualifying own send activates the latest-row pin.
    bottomFollow.arm();
    pins.current = { count: pins.current.count + 1, smooth: false };
    render();
    expect(scrollElement.scrollTop).toBe(4640);

    getVirtualizer().resizeItem(49, ROW_HEIGHT + 200);
    render();
    expect(scrollElement.scrollTop).toBe(4840);

    // A pre-commit pin goes stale when the reader takes over from an active pin.
    pins.current = { count: pins.current.count + 1, smooth: false };
    const cancelScroll = vi.spyOn(getVirtualizer(), 'cancelScroll');
    // The disclosure consumes the active live-follow pin before the expansion is measured.
    const message = appendMeasuredRow(scrollElement, 49, ROW_HEIGHT);
    message.dataset.messageId = '$m-49';
    const summary = message.appendChild(document.createElement('summary'));
    summary.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    summary.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    summary.click();
    expect(bottomFollow.shouldApply(pins.current.count)).toBe(false);
    render();
    getVirtualizer().resizeItem(49, ROW_HEIGHT + 400);
    render();
    expect(scrollElement.scrollTop).toBe(4840);
    expect(cancelScroll).toHaveBeenCalledTimes(1);
  });

  it('keeps key-based prepend anchoring while scrolled 120px above the real bottom', async () => {
    const readerTop = REAL_BOTTOM - 120;
    const { scrollElement, initialKeys, render } = await mountThread(readerTop);
    expect(scrollElement.scrollTop).toBe(4520);

    const prepended = [...Array.from({ length: 10 }, (_, i) => `$older-${i}`), ...initialKeys];
    render(prepended);

    expect(scrollElement.scrollTop).toBe(4520 + 10 * ROW_HEIGHT);
  });

  it('compensates a newly landed unread boundary for a resize in the header gap', async () => {
    const { scrollElement, getVirtualizer, bottomFollow } = await mountThread(
      undefined,
      false,
      undefined,
      'unread'
    );
    const v = getVirtualizer();
    expect(bottomFollow.isOpeningThread('$thread-1')).toBe(false);
    expect(scrollElement.scrollTop).toBe(170);
    v.itemSizeCache.set('$m-1', ROW_HEIGHT);
    v.resizeItem(1, ROW_HEIGHT - 10);
    v.resizeItem(3, ROW_HEIGHT - 15);
    expect(visualTopOf(v, scrollElement, 2)).toBe(30);

    scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 5 }));
    scrollElement.scrollTop += 5;
    scrollElement.dispatchEvent(new Event('scroll'));
    v.resizeItem(1, ROW_HEIGHT - 20);
    expect(scrollElement.scrollTop).toBe(165);
  });

  it('does not apply pastEndCorrection in threads when collapsing a visible penultimate reply', async () => {
    const { scrollElement, getVirtualizer, render } = await mountThread();
    const v = getVirtualizer();
    // Release the opening pin, expand penultimate row 48 to 720px (row 49 is 80px), and position
    // row 48 at viewport y = 120px (scrollTop = 4800, document y = HEADER_PX + 4800 = 4920).
    scrollElement.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 }));
    v.resizeItem(48, 720);
    v.resizeItem(49, 80);
    render();
    scrollElement.scrollTop = 4800;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    expect(HEADER_PX + 4800 - scrollElement.scrollTop).toBe(120);

    // Mount real tiles for rows 48 and 49 so listShrinkAfterResize hits index < reach.newest ->
    // undefined (not empty virtualInnerRef). Collapsing row 48 (720px -> 120px) must not run
    // pastEndCorrection; the browser's own max-scroll clamp leaves it visible at 280px.
    mountTiles(scrollElement, 48 * ROW_HEIGHT + 720 + 80, [
      { index: 48, top: 48 * ROW_HEIGHT, height: 120 },
      { index: 49, top: 48 * ROW_HEIGHT + 720, height: 80 },
    ]);
    v.resizeItem(48, 120);
    render();
    const maxScrollAfter = Math.max(0, scrollElement.scrollHeight - VIEWPORT_HEIGHT);
    const clampedTop = Math.min(scrollElement.scrollTop, maxScrollAfter);
    const visualTopAfter = HEADER_PX + 4800 - clampedTop;
    expect(scrollElement.scrollTop).toBe(4800);
    expect(visualTopAfter).toBe(280);
  });

  it('clamps scrollTop by exact shrink before paint when a thread newest row shrinks in place at bottom', async () => {
    const { scrollElement, getVirtualizer } = await mountThread();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);

    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT, 49, ROW_HEIGHT - 35);
    getVirtualizer().resizeItem(49, ROW_HEIGHT - 35);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);

    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);
  });

  it('leaves scrollTop unchanged when a thread newest row shrinks while scrolled well above bottom', async () => {
    const readerTop = REAL_BOTTOM - 120;
    const { scrollElement, getVirtualizer } = await mountThread(readerTop);
    expect(scrollElement.scrollTop).toBe(readerTop);

    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT, 49, ROW_HEIGHT - 35);
    getVirtualizer().resizeItem(49, ROW_HEIGHT - 35);
    expect(scrollElement.scrollTop).toBe(readerTop);

    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(readerTop);
  });

  it('applies pastEndCorrection on iOS at rest, and skips it during an active touch gesture', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread();
    const v = getVirtualizer();

    // At rest on iOS (_canWriteScroll() === true), newest-row shrink clamps scrollTop before paint.
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM);
    expect(canWriteScroll(v)).toBe(true);
    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT, 49, ROW_HEIGHT - 35);
    v.resizeItem(49, ROW_HEIGHT - 35);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    await Promise.resolve();
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);

    // During an active touch gesture (_canWriteScroll() === false), skip pastEndCorrection
    // instead of writing scrollTop or banking a negative _holdOffset.
    mountShrunkNewestTile(scrollElement, 50 * ROW_HEIGHT - 35, 49, ROW_HEIGHT - 65);
    dragTouchTo(scrollElement, REAL_BOTTOM - 35);
    expect(canWriteScroll(v)).toBe(false);
    v.resizeItem(49, ROW_HEIGHT - 65);
    expect(scrollElement.scrollTop).toBe(REAL_BOTTOM - 35);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
  });

  it('keeps iOS _holdOffset open while fling moves scrollTop without scroll events, then flushes from live', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(2000);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 1900);
    v.resizeItem(5, ROW_HEIGHT + 200);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    // Let observeOffset debounce settle while finger is down so only the touchend tail timer runs.
    vi.advanceTimersByTime(160);
    scrollElement.dispatchEvent(new Event('touchend'));
    // Fling advances upward by 20px with no scroll event; visual offset of row 20 is now 120px.
    scrollElement.scrollTop = 1880;
    const row20VisualBeforeFlush = visualTopOf(v, scrollElement, 20);
    // Tail must stay open rather than flushing mid-fling.
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    expect(scrollElement.scrollTop).toBe(1880);
    // Once scrollTop settles for 150ms, hold flushes from live (1880 + 200 = 2080, not stale 2100).
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(2080);
    expect(visualTopOf(v, scrollElement, 20)).toBe(row20VisualBeforeFlush);
  });

  it('keeps iOS _holdOffset open after a post-touchend momentum scroll even when observeOffset idle debounce fires first', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(2000);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 1900);
    v.resizeItem(5, ROW_HEIGHT + 200);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    scrollElement.dispatchEvent(new Event('touchend'));
    // Post-touchend momentum scroll fires at 1880 (scheduling observeOffset debounce before _openTail).
    scrollElement.scrollTop = 1880;
    scrollElement.dispatchEvent(new Event('scroll'));
    // Fling keeps moving to 1860 without another scroll event.
    scrollElement.scrollTop = 1860;
    const row20VisualBeforeFlush = visualTopOf(v, scrollElement, 20);
    // observeOffset idle debounce fires right before the tail timer at 150ms; tail must stay open.
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    expect(scrollElement.scrollTop).toBe(1860);
    // Once scrollTop stays steady at 1860 for another 150ms, hold flushes cleanly to 2060.
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(2060);
    expect(visualTopOf(v, scrollElement, 20)).toBe(row20VisualBeforeFlush);
  });

  it('rebases cleanly from live on quiet iOS tail close and preserves pre-touch clamped shortfall', async () => {
    const { scrollElement, getVirtualizer, render } = await mountIOSThread(2000);
    const v = getVirtualizer();
    // Part 1: sub-1px quiet-tail drift without a scroll event rebases from live on tail close.
    dragTouchTo(scrollElement, 1900);
    v.resizeItem(5, ROW_HEIGHT + 200);
    expect(readVirtualizerHoldOffset(v)).toBe(200);
    vi.advanceTimersByTime(160);
    scrollElement.dispatchEvent(new Event('touchend'));
    scrollElement.scrollTop = 1899.5;
    const row20VisualBeforeFlush = visualTopOf(v, scrollElement, 20);
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(2099.5);
    expect(visualTopOf(v, scrollElement, 20)).toBe(row20VisualBeforeFlush);
    // Part 2: pre-touch clamped adjustment shortfall at maxScroll survives the iOS live rebase.
    const maxAtBottom = scrollElement.scrollHeight - scrollElement.clientHeight;
    scrollElement.scrollTop = maxAtBottom;
    scrollElement.dispatchEvent(new Event('scroll'));
    render();
    vi.advanceTimersByTime(200);
    v.measureElement(appendMeasuredRow(scrollElement, 10, ROW_HEIGHT + 50));
    expect(scrollElement.scrollTop).toBe(maxAtBottom);
    expect(scrollInternals(v)._clampedAdjustment).toEqual({
      target: maxAtBottom + 50,
      maxAtWrite: maxAtBottom,
    });
    scrollElement.dispatchEvent(new Event('touchstart'));
    v.resizeItem(4, ROW_HEIGHT + 50);
    expect(readVirtualizerHoldOffset(v)).toBe(50);
    scrollElement.dispatchEvent(new Event('scroll')); // Stationary echo in held layout coordinates.
    expect(scrollInternals(v)._clampedAdjustment).toEqual({
      target: maxAtBottom + 100,
      maxAtWrite: maxAtBottom + 50,
    });
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(maxAtBottom + 100);
  });

  it('reconciles an unseen live scrollTop move during iOS lateFling before applyScrollAdjustment', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(1100);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 1000);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    const gesture = (
      v as unknown as { _iosGesture: { touch: { phase: string } | null; inMotion: () => boolean } }
    )._iosGesture;
    expect(gesture.touch?.phase).toBe('lateFling');
    expect(gesture.inMotion()).toBe(false);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    scrollElement.scrollTop = 960;
    v.resizeItem(2, ROW_HEIGHT + 80);
    expect(scrollElement.scrollTop).toBe(1040);
  });

  it('reconciles a direct scrollTop mutation before scroll event in applyScrollAdjustment on desktop', async () => {
    stubUserAgent(DESKTOP_CHROME_UA, 'MacIntel', 0);
    const { scrollElement, getVirtualizer } = await mountThread(1000);
    const v = getVirtualizer();
    scrollElement.scrollTop += 200;
    v.resizeItem(2, ROW_HEIGHT - 20);
    expect(scrollElement.scrollTop).toBe(1180);
  });

  it('anchors a prepend from the unseen live position during iOS lateFling', async () => {
    const { scrollElement, initialKeys, render } = await mountIOSThread(600);
    dragTouchTo(scrollElement, 500);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    scrollElement.scrollTop = 460;

    render(['$older', ...initialKeys]);

    expect(scrollElement.scrollTop).toBe(560);
  });

  it('does not compensate a growing row that an unseen iOS fling just brought into view', async () => {
    const { scrollElement, getVirtualizer } = await mountIOSThread(1100);
    dragTouchTo(scrollElement, 1020);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    scrollElement.scrollTop = 980;

    getVirtualizer().resizeItem(10, ROW_HEIGHT + 80);

    expect(scrollElement.scrollTop).toBe(980);
  });

  it('does not compensate a growing row below the fold after an unseen clamp departure', async () => {
    const { scrollElement, scrollTo, writes, getVirtualizer } = await mountThread(REAL_BOTTOM);
    const v = getVirtualizer();
    const onChange = v.options.onChange;
    v.options.onChange = () => undefined; // Leave the old DOM sizer in place for this write.
    v.resizeItem(0, ROW_HEIGHT + 50);
    v.options.onChange = onChange;
    expect(scrollInternals(v)._clampedAdjustment).toEqual({
      target: REAL_BOTTOM + 50,
      maxAtWrite: REAL_BOTTOM,
    });
    scrollTo.mockClear();
    const top = v.measurementsCache[45]!.start - 10;
    scrollElement.scrollTop = top;
    v.resizeItem(45, ROW_HEIGHT + 80);
    expect(writes()).toEqual([]);
    expect(scrollElement.scrollTop).toBe(top);
  });

  it('preserves pendingScrollAnchor delta when reconciling an unseen live move before _willUpdate', async () => {
    const { scrollElement, initialKeys, getVirtualizer, render } = await mountIOSThread(400);
    const v = getVirtualizer();
    dragTouchTo(scrollElement, 300);
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    // Unseen lateFling move (300 -> 280), prepend +1000px, and measure a newly mounted row +50px during ref commit before _willUpdate.
    scrollElement.scrollTop = 280;
    const rowNode = appendMeasuredRow(scrollElement, 2, ROW_HEIGHT + 50);
    const prepended = [...Array.from({ length: 10 }, (_, i) => `$older-${i}`), ...initialKeys];
    render(prepended, () => v.measureElement(rowNode));
    expect(scrollElement.scrollTop).toBe(1330);
  });

  it('makes zero scroll writes while positive iOS _holdOffset reaches scrollTop=0 mid-gesture and keeps anchor visual Y across rest flush', async () => {
    const { scrollElement, getVirtualizer, scrollTo } = await mountIOSThread(1000);
    const v = getVirtualizer();
    scrollTo.mockClear();

    let currentTop = scrollElement.scrollTop;
    let gestureDriven = false;
    let programmaticScrollTopWrites = 0;
    Object.defineProperty(scrollElement, 'scrollTop', {
      configurable: true,
      get: () => currentTop,
      set: (value: number) => {
        if (!gestureDriven) programmaticScrollTopWrites += 1;
        currentTop = value;
      },
    });
    const moveGestureTo = (top: number) => {
      gestureDriven = true;
      scrollElement.scrollTop = top;
      gestureDriven = false;
      scrollElement.dispatchEvent(new Event('scroll'));
    };

    scrollElement.dispatchEvent(new Event('touchstart'));
    moveGestureTo(600);
    // Rows above the viewport measure far taller than estimated, banking +900 px positive _holdOffset.
    v.resizeItem(2, ROW_HEIGHT + 300);
    v.resizeItem(3, ROW_HEIGHT + 300);
    v.resizeItem(4, ROW_HEIGHT + 300);
    expect(readVirtualizerHoldOffset(v)).toBe(900);

    // Fast upward flick hits scrollTop = 0 mid-gesture while +900 px remains held.
    moveGestureTo(0);
    expect(scrollElement.scrollTop).toBe(0);
    expect(readVirtualizerHoldOffset(v)).toBe(900);
    expect(programmaticScrollTopWrites).toBe(0);
    expect(scrollTo).not.toHaveBeenCalled();

    const anchorItem = v
      .getVirtualItems()
      .find((item) => item.start - scrollElement.scrollTop >= 0);
    expect(anchorItem).toBeDefined();
    const anchorVisualBeforeFlush = visualTopOf(v, scrollElement, anchorItem!.index);

    // End gesture; wait for iOS rest tail flush (150ms) and verify anchor stays visually fixed.
    scrollElement.dispatchEvent(new Event('touchend'));
    vi.advanceTimersByTime(150);
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scrollElement.scrollTop).toBe(900);
    expect(visualTopOf(v, scrollElement, anchorItem!.index)).toBe(anchorVisualBeforeFlush);
  });
});
