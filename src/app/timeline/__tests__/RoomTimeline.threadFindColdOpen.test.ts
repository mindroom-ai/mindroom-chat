import { EventEmitter } from 'node:events';
import React from 'react';
import { Direction } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { projectThreadSilentRuns } from '../useThreadSilentRuns';
import { collectPaneFindRanges } from '../find/timelineFindHighlights';
import * as findViewport from '../find/useFindViewport';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import { createPasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { PasteAttachmentsContext } from '../../messages/pasteAttachments';
import { useFindTarget } from '../../shortcuts/findTarget';
import { MessageLayout } from '../../preferences/settings';
import type { useTimelineFind } from '../find/useTimelineFind';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  makeEvent,
  makeRoom,
  makeThread,
  makeTimeline,
  matrixClientMock,
  messageContentMock,
  roomTimelineVirtualizerState,
  settingsState,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

vi.mock('../../shortcuts/findTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shortcuts/findTarget')>()),
  useFindTarget: vi.fn(),
}));

importBeforeTests(async () => {
  // Find indexes visible attachment filenames using the real renderer helper.
  vi.doUnmock('../../messages/content/MsgTypeRenderers');
  await import('../RoomTimeline');
});

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

let renderer: ReturnType<typeof create> | undefined;

afterEach(async () => {
  vi.useRealTimers();
  if (renderer) {
    await act(async () => {
      renderer?.unmount();
      await flushAsyncWork(2);
    });
  }
  renderer = undefined;
  delete (threadRenderStateMock as { loadedReplyCount?: number }).loadedReplyCount;
  vi.mocked(useFindTarget).mockClear();
});

describe('ThreadTimeline Find during cold open', () => {
  it('waits for initialBackwardLoading instead of stopping auto-pagination when the first SDK page replaces the live timeline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const previousHTMLElement = globalThis.HTMLElement;
    const previousAdd = document.addEventListener;
    const previousRemove = document.removeEventListener;
    Object.assign(globalThis, { HTMLElement: class {} });
    Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });

    try {
      const { RoomTimeline } = await import('../RoomTimeline');
      const { TimelineViewport } = await import('../TimelineViewport');

      const threadId = '$root';
      const root = makeEvent(threadId, {
        ts: 1,
        isThreadRoot: true,
        content: { msgtype: 'm.text', body: 'thread root' },
      });
      Object.assign(root, {
        getServerAggregatedRelation: (type: string) =>
          type === 'm.thread' ? { count: 3 } : undefined,
      });
      const olderNeedle = makeEvent('$reply-1', {
        ts: 2,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content: { msgtype: 'm.text', body: 'hidden needle in older page' },
      });
      const middleReply = makeEvent('$reply-2', {
        ts: 3,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content: { msgtype: 'm.text', body: 'middle reply' },
      });
      const latestReply = makeEvent('$reply-3', {
        ts: 4,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content: { msgtype: 'm.text', body: 'latest reply' },
      });

      const syncRenderEvents = (events: ReturnType<typeof makeEvent>[]) => {
        threadRenderStateMock.threadEvents = events;
        threadRenderStateMock.ownThreadEvents = events;
        threadRenderStateMock.threadEventIndexMapRef.current = new Map(
          events.map((event, index) => [event.getId(), index])
        );
        (threadRenderStateMock as { loadedReplyCount?: number }).loadedReplyCount = Math.max(
          0,
          events.length - 1
        );
      };

      const initialLiveTimeline = makeTimeline([latestReply], { backwardToken: null });
      const replacementLiveTimeline = makeTimeline([middleReply, latestReply], {
        backwardToken: 'tok-page-2',
      });
      let activeLiveTimeline = initialLiveTimeline;

      const threadTimelineSet = {
        getLiveTimeline: () => activeLiveTimeline,
        getTimelines: () => [activeLiveTimeline],
        getTimelineForEvent: (id: string) =>
          activeLiveTimeline.getEvents().some((event) => event.getId() === id)
            ? activeLiveTimeline
            : undefined,
      };
      Object.assign(initialLiveTimeline, { getTimelineSet: () => threadTimelineSet });
      Object.assign(replacementLiveTimeline, { getTimelineSet: () => threadTimelineSet });

      const initDeferred = deferred<void>();
      const thread = {
        id: threadId,
        rootEvent: root,
        events: [latestReply],
        initialEventsFetched: false,
        initialize: vi.fn(() => initDeferred.promise),
        replayEvents: null as ReturnType<typeof makeEvent>[] | null,
        get timeline() {
          return activeLiveTimeline.getEvents();
        },
        length: 3,
        setEventMetadata: vi.fn(),
        flushPendingTimelineReset: vi.fn(),
        getUnfilteredTimelineSet: () => threadTimelineSet,
        lastReply: () => latestReply,
        on: vi.fn(),
        removeListener: vi.fn(),
      };

      syncRenderEvents([root, latestReply]);
      const room = makeRoom({ liveEvents: [root], threads: [thread] });

      matrixClientMock.paginateEventTimeline.mockImplementation(async (timeline) => {
        if (timeline === initialLiveTimeline) {
          // Simulates joining the SDK's in-flight first-page initialization which replaces liveTimeline.
          await initDeferred.promise;
          return true;
        }
        if (timeline === replacementLiveTimeline) {
          replacementLiveTimeline.getEvents().unshift(olderNeedle);
          thread.events = [olderNeedle, middleReply, latestReply];
          replacementLiveTimeline.setPaginationToken(null, Direction.Backward);
          syncRenderEvents([root, olderNeedle, middleReply, latestReply]);
          return false;
        }
        return false;
      });

      const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
      await act(async () => {
        renderer = create(
          React.createElement(ControlledRoomTimeline, {
            room,
            threadId,
            extraProps: { findEnabled: true },
          })
        );
        await flushAsyncWork(10);
      });

      const getFind = () =>
        renderer!.root.findByType(TimelineViewport).props.find as ReturnType<
          typeof useTimelineFind
        >;

      // Open Find and enter a query while initialBackwardLoading is still true.
      const target = vi.mocked(useFindTarget).mock.lastCall?.[0];
      act(() => {
        expect(target?.handlers.open()).toBe(true);
      });
      act(() => {
        getFind().bar.onQueryChange('needle');
      });

      // Advance past useFindOlderHistory's 80ms debounce while the first SDK page is still in flight.
      await act(async () => {
        vi.advanceTimersByTime(150);
        getFind().bar.onLoadOlder?.();
        await flushAsyncWork(5);
      });

      expect(getFind().bar.searchingOlder).toBe(true);
      expect(getFind().bar.loadingOlder).toBe(true);
      expect(matrixClientMock.paginateEventTimeline).not.toHaveBeenCalled();

      // First SDK page finishes: SDK replaces the live EventTimeline and exposes a backward cursor.
      await act(async () => {
        activeLiveTimeline = replacementLiveTimeline;
        thread.initialEventsFetched = true;
        thread.events = [middleReply, latestReply];
        syncRenderEvents([root, middleReply, latestReply]);
        initDeferred.resolve();
        await flushAsyncWork(15);
      });

      // Auto-pagination must continue into page 2 and locate the older match.
      await act(async () => {
        vi.advanceTimersByTime(150);
        await flushAsyncWork(15);
      });

      expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledTimes(1);
      expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledWith(
        replacementLiveTimeline,
        expect.objectContaining({ backwards: true })
      );
      expect(getFind().bar.matchCount).toBe(1);
      expect(getFind().revealRequest?.eventId).toBe('$reply-1');
      expect(getFind().bar.searchingOlder).toBe(false);
      expect(getFind().bar.loadingOlder).toBe(false);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer?.unmount();
          await flushAsyncWork(2);
        });
        renderer = undefined;
      }
      Object.assign(globalThis, { HTMLElement: previousHTMLElement });
      Object.assign(document, {
        addEventListener: previousAdd,
        removeEventListener: previousRemove,
      });
    }
  });
});

it('remeasures hidden paste rows only when encrypted Find changes which files are visible', async () => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const { TimelineViewport } = await import('../TimelineViewport');
  const threadId = '$root';
  const event = (id: string, ts: number, content: Record<string, unknown>) =>
    Object.assign(makeEvent(id, { ts, threadRootId: threadId, content }), {
      shouldAttemptDecryption: () => false,
      isBeingDecrypted: () => false,
    });
  const paste = (name: string, ts: number) => {
    const id = `paste-${name}`;
    const fileName = `mindroom-${id}.txt`;
    return {
      file: event(`$file-${name}`, ts, {
        msgtype: 'm.file',
        body: fileName,
        url: 'mxc://example.org/paste',
      }),
      content: { msgtype: 'm.text', body: createPasteMarker({ id, chars: 24000, fileName }) },
    };
  };
  const first = paste('aabbcc', 2);
  const second = paste('ddeeff', 4);
  const root = Object.assign(makeEvent(threadId, { isThreadRoot: true, ts: 1 }), {
    shouldAttemptDecryption: () => false,
    isBeingDecrypted: () => false,
  });
  const sealed = {
    ts: 5,
    threadRootId: threadId,
    type: 'm.room.encrypted',
    encrypted: true,
    content: {},
  };
  const caption = Object.assign(new EventEmitter(), makeEvent('$encrypted-caption', sealed), {
    shouldAttemptDecryption: () => sealed.type === 'm.room.encrypted',
    isBeingDecrypted: () => false,
    getClearContent: () => (sealed.type === 'm.room.message' ? sealed.content : undefined),
  });
  const events = [root, first.file, event('$caption', 3, first.content), second.file, caption];
  threadRenderStateMock.threadEvents = events;
  threadRenderStateMock.ownThreadEvents = events;
  threadRenderStateMock.threadEventIndexMapRef.current = new Map(
    events.map((row, index) => [row.getId(), index])
  );
  const thread = makeThread(threadId, root, events.slice(1));
  const room = Object.assign(makeRoom({ liveEvents: [root], threads: [thread] }), {
    hasEncryptionStateEvent: () => true,
  });
  let reacted = true;
  Object.assign(thread.getUnfilteredTimelineSet(), {
    relations: {
      getChildEventsForEvent: (id: string) =>
        id === second.file.getId() && reacted
          ? { getRelations: () => [makeEvent('$reaction', { type: 'm.reaction' })] }
          : undefined,
    },
  });
  const keyReady = deferred();
  matrixClientMock.decryptEventIfNeeded.mockImplementation(async () => {
    await keyReady.promise;
    Object.assign(sealed, { type: 'm.room.message', content: second.content });
  });
  function CaptionPaste() {
    const pastes = React.useContext(PasteAttachmentsContext)?.pastes;
    return React.createElement('span', {
      'data-embedded-paste': pastes?.get('paste-ddeeff')?.event.getId(),
    });
  }
  messageContentMock.render = (id) =>
    id === caption.getId() ? React.createElement(CaptionPaste) : null;
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const tree = () =>
    React.createElement(Harness, { room, threadId, extraProps: { findEnabled: true } });
  const previousHTMLElement = globalThis.HTMLElement;
  const { addEventListener, removeEventListener } = document;
  Object.assign(globalThis, { HTMLElement: class {} });
  Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => {
      renderer = create(tree());
      await flushAsyncWork();
    });
    const getFind = () =>
      renderer!.root.findByType(TimelineViewport).props.find as ReturnType<typeof useTimelineFind>;
    act(() => {
      expect(vi.mocked(useFindTarget).mock.lastCall?.[0].handlers.open()).toBe(true);
    });
    act(() => getFind().bar.onQueryChange('no match'));
    await act(async () => {
      vi.advanceTimersByTime(1);
      await flushAsyncWork();
    });
    expect(matrixClientMock.decryptEventIfNeeded).toHaveBeenCalledWith(caption);
    expect(getRenderedEventIds(renderer!)).not.toContain(first.file.getId());
    expect(getRenderedEventIds(renderer!)).toContain(second.file.getId());
    expect(
      renderer!.root.findAllByProps({ 'data-embedded-paste': second.file.getId() })
    ).toHaveLength(0);
    const resize = vi.spyOn(
      roomTimelineVirtualizerState.lastInstance as {
        resizeItem(index: number, size: number): void;
      },
      'resizeItem'
    );

    await act(async () => {
      keyReady.resolve();
      await flushAsyncWork();
    });
    expect(
      renderer!.root.findAllByProps({ 'data-embedded-paste': second.file.getId() })
    ).toHaveLength(1);
    expect(getRenderedEventIds(renderer!)).toContain(second.file.getId());
    // A visibility walk would always resize the already-hidden file, even if its size is still 0.
    expect(resize).not.toHaveBeenCalled();

    reacted = false;
    await act(async () => {
      renderer!.update(tree());
      await flushAsyncWork();
    });
    expect(getRenderedEventIds(renderer!)).not.toContain(second.file.getId());
    expect(resize).toHaveBeenCalledWith(events.indexOf(second.file), 0);
  } finally {
    if (renderer) {
      act(() => renderer?.unmount());
      renderer = undefined;
    }
    Object.assign(globalThis, { HTMLElement: previousHTMLElement });
    Object.assign(document, { addEventListener, removeEventListener });
  }
});

it.each([
  { threadView: false, kind: 'hook' },
  { threadView: false, kind: 'sender' },
  { threadView: true, kind: 'hook' },
  { threadView: true, kind: 'todo' },
  { threadView: true, kind: 'trigger' },
])(
  'preserves Find visibility of absorbed prompts (thread=$threadView, kind=$kind)',
  async ({ threadView, kind }) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { TimelineViewport } = await import('../TimelineViewport');
    const threadId = '$root';
    const root = makeEvent(threadId, { ts: 1, isThreadRoot: threadView });
    const relation = threadView ? { rel_type: 'm.thread', event_id: threadId } : undefined;
    const makeAgentEvent = (id: string, ts: number, content: Record<string, unknown>) =>
      makeEvent(id, {
        ts,
        sender: '@mindroom_scout:example.org',
        threadRootId: threadView ? threadId : undefined,
        relation,
        content: { msgtype: 'm.text', ...content },
      });
    const wake = makeAgentEvent('$wake', 2, {
      body: 'Inspect the sample dispatch',
      'com.mindroom.source_kind': 'hook_dispatch',
      ...(kind === 'todo' && {
        body: '@mindroom_scout:example.org **1 todo ready**:\n- Inspect the sample dispatch — medium · `demo1234`',
        'com.mindroom.hook_source': 'todo_poke',
        'com.mindroom.original_sender': '@alice:example.org',
        'io.mindroom.todo_poke': {
          version: 1,
          assigned_agent: 'scout',
          items: [{ id: 'demo1234', title: 'Inspect the sample dispatch', priority: 'medium' }],
          total_count: 1,
        },
      }),
      ...(kind === 'trigger' && {
        body: 'Inspect the **sample dispatch**.\n\nReactive trigger context: trigger=demo, source=github_pr, kind=github_pr.update',
        'com.mindroom.source_kind': 'reactive_trigger',
      }),
      'm.relates_to': relation,
    });
    const middle = makeAgentEvent('$middle', 3, { body: 'Middle sample dispatch' });
    const answer = makeAgentEvent('$quiet', 4, {
      body: 'NO_REPLY',
      'io.mindroom.stream_status': 'completed',
      'm.relates_to': { ...relation, 'm.in_reply_to': { event_id: '$wake' } },
    });
    Object.assign(answer, { replyEventId: '$wake' });
    const latest = makeAgentEvent('$latest', 5, { body: 'Latest sample dispatch' });
    const senderOnly = kind === 'sender';
    const secondWake = makeAgentEvent('$second-wake', 3, wake.getContent());
    const secondAnswer = makeAgentEvent('$second-quiet', 6, {
      ...answer.getContent(),
      'm.relates_to': { ...relation, 'm.in_reply_to': { event_id: '$second-wake' } },
    });
    Object.assign(secondAnswer, { replyEventId: '$second-wake' });
    if (senderOnly) settingsState.messageLayout = MessageLayout.Modern;
    const replies = senderOnly
      ? [
          makeAgentEvent('$agent', 1.5, { body: 'Plain message' }),
          wake,
          secondWake,
          answer,
          secondAnswer,
        ]
      : [wake, ...(kind === 'hook' ? [middle, answer, latest] : [answer])];
    const events = [root, ...replies];
    const room = makeRoom(
      threadView
        ? { liveEvents: [root], threads: [makeThread(threadId, root, replies)] }
        : { liveEvents: events }
    );
    Object.assign(room, { myUserId: '@alice:example.org' });
    if (threadView) {
      threadRenderStateMock.threadEvents = events;
      threadRenderStateMock.ownThreadEvents = events;
      threadRenderStateMock.projectQuiet = (options) => {
        const projection = projectThreadSilentRuns(
          events as never,
          [],
          threadId,
          undefined,
          new Set(),
          options.room,
          false,
          0,
          options.keepIds,
          { keepWakes: options.keepWakes, keepWakeId: options.keepWakeId }
        );
        const indexes = new Map(projection.foldedRows);
        projection.rows.forEach((row, i) => indexes.set(row.getId()!, i));
        return {
          threadEvents: projection.rows,
          threadEventIndexMap: indexes,
          threadEventIndexMapRef: { current: indexes },
          quietProjection: projection,
        };
      };
    }
    const viewportSpy = vi.spyOn(findViewport, 'useFindViewport');
    const { window } = new JSDOM();
    const previousAdd = document.addEventListener;
    const previousRemove = document.removeEventListener;
    Object.assign(document, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const constructors = {
      HTMLElement: globalThis.HTMLElement,
      Element: globalThis.Element,
      Text: globalThis.Text,
    };
    Object.assign(globalThis, {
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Text: window.Text,
    });
    onTestFinished(() => {
      Object.assign(document, {
        addEventListener: previousAdd,
        removeEventListener: previousRemove,
      });
      Object.assign(globalThis, constructors);
      viewportSpy.mockRestore();
      window.close();
    });
    messageContentMock.render = (id, props) =>
      id === '$wake' && kind === 'hook'
        ? React.createElement(
            'span',
            {
              'data-find-searchable': 'body',
            },
            props.getContent<{ body: string }>().body
          )
        : null;
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    await act(async () => {
      renderer = create(
        React.createElement(Harness, {
          room,
          threadId: threadView ? threadId : undefined,
          initialViewMode: threadView ? 'threaded' : 'classic',
          extraProps: { findEnabled: true },
        })
      );
      await flushAsyncWork();
    });
    expect(getRenderedEventIds(renderer!)).not.toContain('$wake');
    if (senderOnly) expect(getRenderedEventIds(renderer!)).not.toContain('$second-wake');
    const find = () =>
      renderer!.root.findByType(TimelineViewport).props.find as ReturnType<typeof useTimelineFind>;
    act(() => {
      expect(vi.mocked(useFindTarget).mock.lastCall?.[0].handlers.open()).toBe(true);
    });
    expect(find().open).toBe(true);
    act(() => find().bar.onQueryChange(senderOnly ? 'Alice' : 'sample dispatch'));
    if (senderOnly) {
      expect(find().bar.matchCount).toBe(2);
      act(() => find().bar.onNext());
      expect(find().revealRequest?.eventId).toBe('$root');
      act(() => find().bar.onNext());
      expect(find().revealRequest?.eventId).toBe('$agent');
      expect(getRenderedEventIds(renderer!)).toEqual(
        expect.arrayContaining(['$wake', '$second-wake'])
      );
      return;
    }
    if (kind !== 'hook') {
      expect(find().bar.matchCount).toBe(0);
      expect(getRenderedEventIds(renderer!)).toContain('$wake');
      return;
    }
    expect(find().bar.matchCount).toBe(3);
    for (const id of ['$wake', '$middle', '$latest']) {
      act(() => find().bar.onNext());
      expect(find().revealRequest?.eventId).toBe(id);
    }
    for (const id of ['$middle', '$wake']) {
      act(() => find().bar.onPrevious());
      expect(find().revealRequest?.eventId).toBe(id);
    }
    expect(renderer!.root.findAllByProps({ 'data-silent-run-break': '' })).toHaveLength(1);
    expect(getRenderedEventIds(renderer!)).toContain('$wake');
    const body = renderer!.root.findByProps({ 'data-find-searchable': 'body' });
    const scroller = window.document.createElement('div');
    scroller.innerHTML = renderToStaticMarkup(
      React.createElement(
        'div',
        { 'data-message-id': '$wake' },
        React.createElement('span', { 'data-find-searchable': 'body' }, body.children.join(''))
      )
    );
    expect(
      collectPaneFindRanges(
        scroller,
        'sample dispatch',
        viewportSpy.mock.lastCall?.[0].active
      ).activeRange?.toString()
    ).toBe('sample dispatch');
    act(() => find().bar.onClose());
    expect(getRenderedEventIds(renderer!)).toContain('$wake');
  }
);
