// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixEvent, type IContent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { getLatestMessageContent } from '../../matrix/room';
import { getLiveReplyStore } from '../../messages/live/liveReplyStore';
import { createBottomFollowOwner, type ScrollToBottomState } from '../bottomFollowOwner';
import { SCROLL_QUIESCENCE_IDLE_MS, SCROLL_SESSION_STALE_MS } from '../scrollQuiescence';
import {
  contentResizeEntries,
  stubResizeObserver,
  stubScrollGeometry,
} from '../test-utils/liveEndFixture';
import { useTimelineLiveEnd } from '../timelineLiveEnd';
import { useReaderScrollWait } from '../useReaderScrollWait';
import { LiveReplyMessageContent } from './LiveReplyMessageContent';

vi.mock('../../messages/content/RenderMessageContent', async () => {
  const ReactImport = await import('react');
  return {
    RenderMessageContent: (props: Record<string, unknown>) =>
      ReactImport.createElement('render-message-content', props),
  };
});

const ROOM = '!room:example';
const REPLY = '$reply';
const AGENT = '@agent:example';
const VIEWER = '@viewer:example';

const reply = (room = ROOM, redacted = false, id = REPLY) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: room,
    event_id: id,
    sender: AGENT,
    origin_server_ts: 1,
    content: redacted ? {} : { msgtype: 'm.text', body: 'Thinking...' },
    ...(redacted && {
      unsigned: {
        redacted_because: {
          type: 'm.room.redaction',
          event_id: '$redaction',
          sender: AGENT,
          origin_server_ts: 2,
          content: { redacts: id },
          unsigned: {},
        },
      },
    }),
  });
const durable = (status: string, body = 'See https://example.org/docs'): IContent => ({
  msgtype: 'm.text',
  body,
  'io.mindroom.stream_status': status,
});
const replacement = (id: string, ts: number, body: string) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    event_id: id,
    sender: AGENT,
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: `* ${body}`,
      'm.relates_to': { rel_type: 'm.replace', event_id: REPLY },
      'm.new_content': durable('streaming', body),
    },
  });
const sidecarCheckpoint: IContent = {
  ...durable('streaming', 'Preview'),
  msgtype: 'm.file',
  url: 'mxc://example/sidecar',
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
};

describe('LiveReplyMessageContent', () => {
  const redactedBundledEdits = new Set<string>();
  const room = {
    redactedBundledEdits,
    getUnfilteredTimelineSet: () => undefined,
  } as unknown as Room;
  const mx = {
    getUserId: () => VIEWER,
    getRoom: (id: string) => (id === ROOM ? room : null),
  } as unknown as MatrixClient;
  let renderer: ReactTestRenderer | undefined;
  let scroller: HTMLDivElement;
  const scrollToBottomRef = { current: { count: 0, smooth: false } as ScrollToBottomState };
  const atLiveEndRef = { current: true };
  const latestAtTopRef = { current: false };
  const contentRef = { current: null as HTMLDivElement | null };
  let bottomFollow: ReturnType<typeof createBottomFollowOwner>;

  beforeEach(() => {
    vi.useFakeTimers();
    setKnownMindroomAgents(VIEWER, new Set([AGENT]));
    scroller = document.createElement('div');
    document.body.append(scroller);
    scroller.scrollTop = 500;
    scrollToBottomRef.current = { count: 0, smooth: false };
    bottomFollow = createBottomFollowOwner(() => scrollToBottomRef.current.count);
    atLiveEndRef.current = true;
    contentRef.current = scroller.appendChild(document.createElement('div'));
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    getLiveReplyStore(mx).clear();
    setKnownMindroomAgents(VIEWER, new Set());
    redactedBundledEdits.clear();
    document.getSelection()?.removeAllRanges();
    scroller.remove();
    window.dispatchEvent(new Event('touchcancel'));
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function Harness({
    content,
    classic,
    event,
    editedEvent,
  }: {
    content: IContent;
    classic: boolean;
    event: MatrixEvent;
    editedEvent?: MatrixEvent;
  }) {
    const getReaderScrollWait = useReaderScrollWait(classic ? scroller : null, {
      atLiveEndRef,
      latestAtTopRef,
      scrollToBottomRef,
    });
    useTimelineLiveEnd({
      scrollElement: classic ? scroller : null,
      contentRef,
      atLiveEndRef,
      bottomFollow,
      scrollToBottomRef,
      liveReplies: getLiveReplyStore(mx),
      roomId: ROOM,
    });
    return (
      <MatrixClientProvider value={mx}>
        <LiveReplyMessageContent
          editedEvent={editedEvent}
          getReaderScrollWait={classic ? getReaderScrollWait : undefined}
          selectionScroller={classic ? undefined : scroller}
          mEvent={event}
          displayName="Agent"
          msgType={content.msgtype ?? 'm.text'}
          ts={1}
          getContent={(() => content) as never}
          urlPreview
          htmlReactParserOptions={{}}
          linkifyOpts={{}}
        />
      </MatrixClientProvider>
    );
  }
  const render = (
    content: IContent,
    classic = false,
    event = reply(),
    editedEvent?: MatrixEvent
  ) => {
    const node = (
      <Harness content={content} classic={classic} event={event} editedEvent={editedEvent} />
    );
    act(() => {
      if (renderer) renderer.update(node);
      else renderer = create(node);
    });
  };
  const shown = () => renderer!.root.findByType('render-message-content' as never).props;
  const ingest = (seq: number, md: string) =>
    act(() =>
      getLiveReplyStore(mx).ingest(
        ROOM,
        AGENT,
        {
          reply: REPLY,
          sid: '1761858000123-0a1b2c3d',
          seq,
          snapshot: {
            md,
            reasoning: '',
            tools: [],
            status: 'streaming',
            activity: '',
            segments: [],
          },
        },
        Date.now()
      )
    );
  const wheel = () => scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
  const scroll = () => {
    scroller.scrollTop -= 10;
    scroller.dispatchEvent(new Event('scroll'));
  };
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it('holds URL previews while live frames show over the reply', () => {
    ingest(0, 'See https://exa');
    render(durable('streaming'));
    expect(shown().urlPreview).toBe(false);
  });

  it('shows URL previews of the final edit', () => {
    render(durable('completed'));
    expect(shown().urlPreview).toBe(true);
  });

  it('passes msgType="m.text" when a live frame overlays an m.file long-text checkpoint', () => {
    ingest(1, 'Live reply text');
    render(sidecarCheckpoint);
    expect(shown().msgType).toBe('m.text');
    expect(shown().getContent().msgtype).toBe('m.text');
  });

  it('keeps a selected live reply readable and resumes from the latest frame on deselection', () => {
    const row = scroller.appendChild(document.createElement('article'));
    row.dataset.selectionEvent = REPLY;
    row.textContent = 'First line';
    ingest(1, 'First line');
    render(durable('streaming', 'First line'));
    const selection = document.getSelection()!;
    selection.selectAllChildren(row);
    ingest(2, 'Second line');
    expect(selection.toString()).toBe('First line');
    expect(shown().getContent().body).toBe('First line');
    // The final durable edit can also rewrite the selected text node.
    render(durable('completed', 'Final line'));
    expect(shown().getContent().body).toBe('First line');
    act(() => {
      selection.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(shown().getContent().body).toBe('Final line');
  });

  it('holds a reply selected during tool approval through resumed streaming and completion', () => {
    const row = scroller.appendChild(document.createElement('article'));
    row.dataset.selectionEvent = REPLY;
    row.textContent = 'Waiting for approval';
    const event = reply();
    render(durable('approval_pending', 'Waiting for approval'), false, event);
    const selection = document.getSelection()!;
    selection.selectAllChildren(row);

    render(durable('streaming', 'Resumed reply'), false, event);
    ingest(1, 'Second frame');
    expect(shown().getContent().body).toBe('Waiting for approval');
    render(durable('completed', 'Final line'), false, event);
    expect(shown().getContent().body).toBe('Waiting for approval');
    act(() => {
      selection.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(shown().getContent().body).toBe('Final line');
  });

  it('does not hold a redacted edit even while its reply is selected', () => {
    const event = reply();
    const edit = replacement('$choice', 2, 'Selected line');
    const row = scroller.appendChild(document.createElement('article'));
    row.dataset.selectionEvent = REPLY;
    row.textContent = 'Selected line';
    render(getLatestMessageContent(event, edit), false, event, edit);
    document.getSelection()!.selectAllChildren(row);
    redactedBundledEdits.add('$choice');
    render(durable('streaming', 'Earlier line'), false, event);
    expect(shown().getContent().body).toBe('Earlier line');
  });

  it('coalesces durable-only edits arriving mid-wheel-scroll, then shows the latest at rest', async () => {
    render(durable('streaming', 'First line'), true);
    wheel();
    scroll();
    render(durable('streaming', 'Second line'), true);
    expect(shown().getContent().body).toBe('First line');
    await advance(100);
    scroll();
    render(durable('streaming', 'Third line'), true);
    await advance(100);
    expect(shown().getContent().body).toBe('First line');
    scroller.dispatchEvent(new Event('scrollend'));
    await advance(SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('Third line');
  });

  it('holds a checkpoint when the first wheel scroll report is delayed', async () => {
    vi.stubGlobal('onscrollend', null);
    expect('onscrollend' in window).toBe(true);
    render(durable('streaming', 'First checkpoint'), true);
    wheel();
    render(durable('streaming', 'Latest checkpoint'), true);
    await advance(1_000);
    expect(shown().getContent().body).toBe('First checkpoint');

    scroll();
    scroller.dispatchEvent(new Event('scrollend'));
    await advance(SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('Latest checkpoint');
  });

  it.each([
    { gap: 0, atLiveEnd: true, updated: true, follows: true },
    { gap: 40, atLiveEnd: true, updated: true, follows: false },
    { gap: 0, atLiveEnd: false, updated: true, follows: false },
    { gap: 0, atLiveEnd: true, updated: false, follows: false },
  ])(
    'follows only a changed presentation at the live edge (gap: $gap, live: $atLiveEnd, updated: $updated)',
    async ({ gap, atLiveEnd, updated, follows }) => {
      const observer = stubResizeObserver();
      const sizes = { scrollHeight: 1000, clientHeight: 400 };
      const scrollTo = (top: number) => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event('scroll'));
      };
      stubScrollGeometry(scroller, sizes, 500);
      scroller.scrollTo = (options?: number | ScrollToOptions, y?: number) =>
        scrollTo((typeof options === 'object' ? options.top : y) ?? 0);
      atLiveEndRef.current = atLiveEnd;
      const measure = (height: number) => {
        sizes.scrollHeight = height;
        act(() => observer.resize(contentResizeEntries(contentRef.current!, height)));
      };
      const event = reply();
      const renderEdit = (id: string, ts: number, body: string) => {
        const edit = replacement(id, ts, body);
        render(getLatestMessageContent(event, edit), true, event, edit);
      };
      renderEdit('$first', 2, 'First line');
      measure(1000);
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
      scrollTo(520);
      // Still above the bottom when the edit arrives: the arrival has not requested a pin.
      const nextBody = updated ? 'Second line' : 'First line';
      renderEdit('$second', 3, nextBody);
      expect(shown().getContent().body).toBe('First line');
      scrollTo(600 - gap);
      scroller.dispatchEvent(new Event('scrollend'));
      await advance(SCROLL_QUIESCENCE_IDLE_MS);
      expect(shown().getContent().body).toBe(nextBody);

      // Growth at release and on a later measurement pass, without an arrival or live frame.
      measure(1060);
      expect(scroller.scrollTop).toBe(follows ? 660 : 600 - gap);
      measure(1090);
      expect(scroller.scrollTop).toBe(follows ? 690 : 600 - gap);
    }
  );

  it.each([false, true])(
    'immediately shows the fallback when the displayed streaming edit is redacted (bundled: %s)',
    (bundled) => {
      const event = reply();
      const older = replacement('$older', 2, 'Earlier checkpoint');
      const removed = replacement('$removed', 3, 'Removed text');
      const newer = replacement('$newer', 4, 'New checkpoint');
      const renderEdit = (edit: MatrixEvent) =>
        render(getLatestMessageContent(event, edit), true, event, edit);
      renderEdit(removed);
      wheel();
      scroll();

      if (bundled) redactedBundledEdits.add('$removed');
      else
        removed.makeRedacted(
          new MatrixEvent({ type: 'm.room.redaction', event_id: '$redaction' }),
          room
        );
      renderEdit(older);
      expect(shown().getContent().body).toBe('Earlier checkpoint');
      renderEdit(newer);
      expect(shown().getContent().body).toBe('Earlier checkpoint');
    }
  );

  it('holds the body, type and preview policy of an ephemeral reply through a drag and momentum', async () => {
    render(sidecarCheckpoint, true);
    scroller.dispatchEvent(new Event('touchstart', { bubbles: true }));
    scroller.dispatchEvent(new Event('touchmove', { bubbles: true }));
    scroll();
    ingest(1, 'First frame');
    await advance(2 * SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('Preview');
    expect(shown().msgType).toBe('m.file');
    expect(shown().urlPreview).toBe(true);
    scroller.dispatchEvent(new Event('touchend', { bubbles: true }));
    scroll();
    ingest(2, 'Latest frame');
    await advance(100);
    expect(shown().getContent().body).toBe('Preview');
    scroller.dispatchEvent(new Event('scrollend'));
    await advance(SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('Latest frame');
    expect(shown().msgType).toBe('m.text');
    expect(shown().urlPreview).toBe(false);
  });

  it('shows the latest edit after a nested pan without waiting for a timeline scrollend', async () => {
    stubScrollGeometry(scroller, { scrollHeight: 1000, clientHeight: 400 }, 500);
    render(durable('streaming', 'First checkpoint'), true);
    const code = scroller.appendChild(document.createElement('pre'));
    code.style.overflowX = 'auto';
    code.dispatchEvent(new Event('touchstart', { bubbles: true }));
    code.dispatchEvent(new Event('touchmove', { bubbles: true }));
    code.scrollLeft = 40;
    code.dispatchEvent(new Event('scroll'));
    render(durable('streaming', 'Latest checkpoint'), true);
    expect(shown().getContent().body).toBe('First checkpoint');

    code.dispatchEvent(new Event('touchend', { bubbles: true }));
    await advance(SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('Latest checkpoint');
    expect(scroller.scrollTop).toBe(500);
    expect(scrollToBottomRef.current.count).toBe(0);
  });

  it('still holds during a drag after its touch origin unmounts, then releases after momentum', async () => {
    render(durable('streaming', 'First checkpoint'), true);
    const origin = scroller.appendChild(document.createElement('div'));
    origin.dispatchEvent(new Event('touchstart', { bubbles: true }));
    origin.dispatchEvent(new Event('touchmove', { bubbles: true }));
    scroll();
    render(durable('streaming', 'During drag'), true);
    origin.remove();
    await advance(SCROLL_SESSION_STALE_MS + SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('First checkpoint');

    origin.dispatchEvent(new Event('touchend', { bubbles: true }));
    scroll();
    render(durable('streaming', 'During momentum'), true);
    await advance(SCROLL_QUIESCENCE_IDLE_MS - 1);
    expect(shown().getContent().body).toBe('First checkpoint');
    scroller.dispatchEvent(new Event('scrollend'));
    await advance(SCROLL_QUIESCENCE_IDLE_MS);
    expect(shown().getContent().body).toBe('During momentum');
  });

  it.each([
    'completed',
    'approval_pending',
    'redaction',
    'different room',
    'different reply',
    'trust loss',
  ])('immediately bypasses a hold on %s', (reason) => {
    render(durable('streaming', 'First line'), true);
    wheel();
    scroll();
    render(durable('streaming', 'Pending line'), true);
    expect(shown().getContent().body).toBe('First line');
    if (reason === 'trust loss') {
      act(() => setKnownMindroomAgents(VIEWER, new Set()));
      expect(shown().getContent().body).toBe('Pending line');
      return;
    }
    const event = reply(
      reason === 'different room' ? '!other:example' : ROOM,
      reason === 'redaction',
      reason === 'different reply' ? '$other' : REPLY
    );
    const status = reason === 'completed' || reason === 'approval_pending' ? reason : 'streaming';
    const next = reason === 'redaction' ? event.getContent() : durable(status, 'New body');
    render(next, true, event);
    expect(shown().getContent().body).toBe(next.body);
  });

  it.each(['approval_pending', 'completed'])(
    'shows a reply resuming from %s before holding later updates',
    async (status) => {
      const event = reply();
      render(durable(status, 'Previous reply'), true, event);
      wheel();
      scroll();
      render(durable('streaming', 'Resumed reply'), true, event);
      expect(shown().getContent().body).toBe('Resumed reply');
      render(durable('streaming', 'Latest checkpoint'), true, event);
      expect(shown().getContent().body).toBe('Resumed reply');

      scroller.dispatchEvent(new Event('scrollend'));
      await advance(SCROLL_QUIESCENCE_IDLE_MS);
      expect(shown().getContent().body).toBe('Latest checkpoint');
    }
  );

  it.each([true, false])(
    'shows idle Classic and non-Classic updates immediately (Classic: %s)',
    (classic) => {
      render(durable('streaming', 'First line'), classic);
      if (!classic) wheel();
      scroll(); // A programmatic scroll alone must not start a hold in Classic.
      render(durable('streaming', 'Second line'), classic);
      expect(shown().getContent().body).toBe('Second line');
    }
  );
});
