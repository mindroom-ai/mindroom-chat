// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { createClient, MatrixEvent, Room, type EventTimelineSet } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { renderTimelineTiles, threadTimelineRowSizing } from './roomTimelineRows';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';
import { viewThreadTurnFolds, type ThreadTurnFold } from './threadTurnFolds';
import { estimateThreadRowHeight, resolveTimelineLayoutMetrics } from './timelineRowEstimate';
import { NO_VOICE_TRANSCRIPTS } from '../messages/voiceTranscripts';
import { registerTrustClient } from '../matrix/protocol/agentTrustStore';
import { NO_MODEL_CHANGES } from '../messages/modelChanges';
import { projectTimelineReply } from './timelineReply';

// A folded turn's rows mount no tile once sized as nothing; its first row draws the break, alone
// while the turn is folded and above its own row while it is open.

const START = new Date(2026, 10, 3, 12, 0).getTime();
const ROOT = '$q';

const event = (id: string, minute: number): MatrixEvent =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:x',
    sender: id === ROOT ? '@sam:x' : '@mindroom_ops:x',
    type: 'm.room.message',
    origin_server_ts: START + minute * 60_000,
    content: { body: id, msgtype: 'm.text' },
  });

const events = [event(ROOT, 0), event('$a1', 1), event('$a2', 2), event('$a3', 3)];
const fold: ThreadTurnFold = { hiddenIds: ['$a1', '$a2'], count: 2 };

const messageData = {
  approvalTimeline: { hiddenEventIds: new Set<string>() },
  threadSummaryTimeline: { hiddenEventIds: new Set<string>() },
  secretRequestTimeline: { hiddenEventIds: new Set<string>() },
  voiceTranscripts: NO_VOICE_TRANSCRIPTS,
  modelChanges: NO_MODEL_CHANGES,
} as unknown as TimelineMessageData;

/** Each mounted tile's event and what it shows in order: its break (`break`) and its row. */
const toggle = vi.fn();
let renderer: ReturnType<typeof create> | undefined;

const mounted = (
  open: boolean,
  sizes: number[],
  threadEvents = events,
  options?: {
    threadLoadOlderAt?: number;
    threadLoadOlderNode?: ReactNode;
    unreadDividerId?: string;
    scheduled?: ThreadTurnFold['scheduled'];
  }
) => {
  const turnFolds = {
    view: viewThreadTurnFolds(
      [options?.scheduled ? { ...fold, scheduled: options.scheduled } : fold],
      () => open
    ),
    toggle,
  };
  const tiles = renderTimelineTiles({
    virtualItems: sizes.map((size, index) => ({
      index,
      key: index,
      start: index * 40,
      size,
      end: 0,
      lane: 0,
    })),
    threadId: ROOT,
    threadEvents,
    ignoredUsersSet: new Set(),
    showHiddenEvents: false,
    timelineSet: {} as EventTimelineSet,
    focusItem: undefined,
    messageData,
    isHiddenByPlugin: () => false,
    renderEvent: ({ eventId }: TimelineMessageRow) => <p data-row="true">{eventId}</p>,
    isQuietMarkerRow: () => false,
    turnFolds,
    ...options,
    unreadMarkerRef: () => undefined,
    measureElement: () => undefined,
  });
  act(() => {
    renderer = create(<div>{tiles}</div>);
  });
  const text = (node: ReactTestInstance | string): string =>
    typeof node === 'string' ? node : node.children.map(text).join('');
  return renderer!.root
    .findAll((node) => node.type === 'div' && typeof node.props['data-index'] === 'number')
    .map((tile) => [
      threadEvents[tile.props['data-index'] as number]!.getId(),
      tile
        .findAll(
          (node) =>
            node.props['data-row'] === 'true' ||
            node.props['data-turn-break'] ||
            node.props['data-scheduled-run-break'] !== undefined ||
            node.props.role === 'separator'
        )
        .map((node) =>
          node.props['data-turn-break'] || node.props['data-scheduled-run-break'] !== undefined
            ? 'break'
            : node.props.role
              ? /new ?messages/i.test(text(node))
                ? 'unread'
                : 'day'
              : text(node)
        ),
    ]);
};

describe('the tiles of a folded turn', () => {
  it('mount only the break on the first hidden row while it is folded', () => {
    expect(mounted(false, [40, 42, 0, 40])).toEqual([
      [ROOT, [ROOT]],
      ['$a1', ['break']],
      ['$a3', ['$a3']],
    ]);
  });

  it("toggle the break's turn on a click", () => {
    mounted(false, [40, 42, 0, 40]);
    const button = renderer!.root.findByType('button');
    act(() => {
      button.props.onClick();
    });
    expect(toggle).toHaveBeenCalledWith(fold);
  });

  it('mount the break even while its row is sized as nothing', () => {
    expect(mounted(false, [40, 0, 0, 40]).map(([id]) => id)).toEqual([ROOT, '$a1', '$a3']);
  });

  it('put the date divider above the answer of a folded turn that crosses midnight', () => {
    const late = [event(ROOT, 0), event('$a1', 1), event('$a2', 2), event('$a3', 24 * 60)];
    expect(mounted(false, [40, 42, 0, 40], late)).toEqual([
      [ROOT, [ROOT]],
      ['$a1', ['break']],
      ['$a3', ['day', '$a3']],
    ]);
  });

  it('mount a hidden row until it is sized as nothing', () => {
    expect(mounted(false, [40, 42, 40, 40]).map(([id]) => id)).toEqual([ROOT, '$a1', '$a2', '$a3']);
  });

  it('keeps the inline Load Older control on a zero-height folded tail', () => {
    const loadOlder = { threadLoadOlderAt: 2, threadLoadOlderNode: <p data-row="true">line</p> };
    expect(mounted(false, [40, 42, 0, 40], events, loadOlder)).toEqual([
      [ROOT, [ROOT]],
      ['$a1', ['break']],
      ['$a2', ['line']],
      ['$a3', ['$a3']],
    ]);
  });

  it('keeps the date and unread line on the scheduled break and Load Older on the empty tail', () => {
    const rows = [event(ROOT, 0), event('$a1', 1440), event('$a2', 1441), event('$a3', 1442)];
    const scheduled = { firstTs: rows[1]!.getTs(), lastTs: rows[2]!.getTs() };
    const turnFolds = viewThreadTurnFolds([{ ...fold, scheduled }], () => false);
    const sizing = threadTimelineRowSizing({
      replyPolicy: {},
      compactLayout: false,
      threadEvents: rows,
      turnFolds,
      hiddenIds: turnFolds.hiddenIds,
      threadLoadOlderAt: 2,
      threadUnreadId: '$a1',
    });
    expect(sizing.estimateSize(1)).toBe(34 + 34 + 34);
    expect(sizing.estimateSize(2)).toBe(40);
    expect(
      mounted(
        false,
        rows.map((_, index) => sizing.estimateSize(index)),
        rows,
        {
          scheduled,
          unreadDividerId: '$a1',
          threadLoadOlderAt: 2,
          threadLoadOlderNode: <p data-row="true">line</p>,
        }
      )
    ).toEqual([
      [ROOT, [ROOT]],
      ['$a1', ['day', 'unread', 'break']],
      ['$a2', ['line']],
      ['$a3', ['$a3']],
    ]);
  });

  it('show the break above the first row once open', () => {
    expect(mounted(true, [40, 80, 40, 40])).toEqual([
      [ROOT, [ROOT]],
      ['$a1', ['break', '$a1']],
      ['$a2', ['$a2']],
      ['$a3', ['$a3']],
    ]);
  });
});

describe('the estimates of a folded turn', () => {
  const estimates = (open: boolean) => {
    const turnFolds = viewThreadTurnFolds([fold], () => open);
    const { estimateSize } = threadTimelineRowSizing({
      replyPolicy: {},
      compactLayout: false,
      threadEvents: events,
      turnFolds,
      hiddenIds: turnFolds.hiddenIds,
    });
    return events.map((_, index) => estimateSize(index));
  };

  it.each([
    { width: 900, phone: false, rootFontPx: 16, disclosure: 34 },
    { width: 552, phone: false, rootFontPx: 16, disclosure: 44 }, // Inside the padded rails.
    { width: 553, phone: false, rootFontPx: 16, disclosure: 34 },
    { width: 900, phone: true, rootFontPx: 16, disclosure: 44 },
    { width: 900, phone: false, rootFontPx: 24, disclosure: 42 }, // 150% page zoom.
    { width: 568, phone: false, rootFontPx: 24, disclosure: 44 },
  ])(
    'prices the disclosure and inline history at $width px (phone=$phone, root=$rootFontPx px)',
    ({ width, phone, rootFontPx, disclosure }) => {
      const baseline = {
        replyPolicy: {},
        ...resolveTimelineLayoutMetrics(width, phone, { rootFontPx }),
        compactLayout: false,
        threadEvents: events,
      };
      const closedTurn = viewThreadTurnFolds([fold], () => false);
      const closed = threadTimelineRowSizing({
        ...baseline,
        turnFolds: closedTurn,
        hiddenIds: closedTurn.hiddenIds,
      }).estimateSize;
      const withControl = threadTimelineRowSizing({
        ...baseline,
        threadLoadOlderAt: 1,
        turnFolds: closedTurn,
        hiddenIds: closedTurn.hiddenIds,
      }).estimateSize;
      const withoutFold = threadTimelineRowSizing(baseline).estimateSize;
      const open = threadTimelineRowSizing({
        ...baseline,
        turnFolds: viewThreadTurnFolds([fold], () => true),
      }).estimateSize;
      expect.soft(closed(1)).toBe(disclosure);
      expect.soft(withControl(1)).toBe(disclosure + 40);
      expect(open(1) - withoutFold(1)).toBe(disclosure);
    }
  );

  it.each([false, true])(
    'prices both author boundaries of a scheduled run (compact=%s)',
    (compact) => {
      const threadEvents = [
        event(ROOT, 0),
        event('$a1', 0.25),
        event('$a2', 0.5),
        event('$a3', 0.75),
      ];
      const [, first, second, after] = threadEvents;
      const scheduled = { firstTs: first!.getTs(), lastTs: second!.getTs() };
      const sizing = {
        compactLayout: compact,
        threadEvents,
        replyPolicy: {
          isScheduledPromptRow: (event: MatrixEvent) => event === first || event === second,
        },
      };
      const sizes = (open: boolean) => {
        const turnFolds = viewThreadTurnFolds([{ ...fold, scheduled }], () => open);
        return threadTimelineRowSizing({
          ...sizing,
          turnFolds,
          hiddenIds: turnFolds.hiddenIds,
        }).estimateSize;
      };
      const standalone = (row: MatrixEvent) =>
        estimateThreadRowHeight(row, undefined, { compact, compactRhythm: true });
      const open = sizes(true);
      const closed = sizes(false);
      expect.soft(open(2)).toBe(standalone(second!));
      expect.soft(open(3)).toBe(standalone(after!));
      expect.soft(closed(3)).toBe(standalone(after!));
      expect.soft(open(1)).toBe(standalone(first!) + 34);
      expect(closed(1)).toBe(34);
    }
  );

  it.each([
    ['human to singleton', '@sam:x', '$a1', 1, 24],
    ['human to first', '@sam:x', '$a1', 2, 24],
    ['human to last', '@sam:x', '$a2', 2, 24],
    ['trusted agent to singleton', '@mindroom_ops:x', '$a1', 1, 0],
    ['trusted agent to last', '@mindroom_ops:x', '$a2', 2, 0],
    ['trusted agent to earlier', '@mindroom_ops:x', '$a1', 2, 24],
    ['remote lookalike to last', '@mindroom_ops:remote', '$a2', 2, 24],
  ] as const)(
    'prices an open or closed scheduled reply from %s',
    (_, sender, target, count, quotePx) => {
      const viewerId = '@sam:x';
      const client = createClient({ baseUrl: 'https://x.test', userId: viewerId });
      const room = new Room('!room:x', client, viewerId);
      const unregister = registerTrustClient(client);
      try {
        const before = events.slice(0, count + 1);
        const scheduled = {
          ...fold,
          count,
          hiddenIds: fold.hiddenIds.slice(0, count),
          scheduled: { firstTs: before[1]!.getTs(), lastTs: before.at(-1)!.getTs() },
        };
        const plain = new MatrixEvent({ ...event('$a3', 3).event, sender });
        const reply = new MatrixEvent({
          ...plain.event,
          content: {
            ...plain.getContent(),
            'm.relates_to': {
              rel_type: 'm.thread',
              event_id: ROOT,
              is_falling_back: false,
              'm.in_reply_to': { event_id: target },
            },
          },
        });
        for (const open of [false, true]) {
          const turnFolds = viewThreadTurnFolds([scheduled], () => open);
          const size = (after: MatrixEvent) =>
            threadTimelineRowSizing({
              compactLayout: false,
              threadEvents: [...before, after],
              turnFolds,
              hiddenIds: turnFolds.hiddenIds,
              replyPolicy: {
                threadEventMap: new Map(before.map((event) => [event.getId()!, event])),
                isScheduledPromptRow: (event) => scheduled.hiddenIds.includes(event.getId() ?? ''),
              },
              getRowTimelineSet: () => room.getUnfilteredTimelineSet(),
            }).estimateSize(before.length);
          expect.soft(size(reply) - size(plain), `scheduled run open=${open}`).toBe(quotePx);
        }
      } finally {
        unregister();
      }
    }
  );

  it('price the break alone while folded and above its row once open', () => {
    const [root, first, second, answer] = events;
    const options = { compact: false, compactRhythm: true };
    const rootPx = estimateThreadRowHeight(root!, undefined, options);
    const firstPx = estimateThreadRowHeight(
      first!,
      projectTimelineReply(first!, root?.getId()),
      options
    );
    const grouped = { ...options, collapse: true };
    const secondOpenPx = estimateThreadRowHeight(
      second!,
      projectTimelineReply(second!, first?.getId()),
      grouped
    );
    const answerOpenPx = estimateThreadRowHeight(
      answer!,
      projectTimelineReply(answer!, second?.getId()),
      grouped
    );
    const answerClosedPx = estimateThreadRowHeight(
      answer!,
      projectTimelineReply(answer!, root?.getId()),
      options
    );
    expect(estimates(false)).toEqual([rootPx, 34, 0, answerClosedPx]);
    expect(estimates(true)).toEqual([rootPx, firstPx + 34, secondOpenPx, answerOpenPx]);
  });
});

describe('thread predecessor scan and rowless grouping parity', () => {
  const editEvent = (id: string, targetId: string, minute: number) =>
    new MatrixEvent({
      event_id: id,
      room_id: '!room:x',
      sender: '@sam:x',
      type: 'm.room.message',
      origin_server_ts: START + minute * 60_000,
      content: {
        msgtype: 'm.text',
        body: '* edited',
        'm.new_content': { msgtype: 'm.text', body: 'edited' },
        'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
      },
    });

  const reactionEvent = (id: string, targetId: string, minute: number) =>
    new MatrixEvent({
      event_id: id,
      room_id: '!room:x',
      sender: '@sam:x',
      type: 'm.reaction',
      origin_server_ts: START + minute * 60_000,
      content: {
        'm.relates_to': { rel_type: 'm.annotation', event_id: targetId, key: '👍' },
      },
    });

  it('returns 0 for runs of edits/reactions without scanning backward and starts a new header after them', () => {
    const first = new MatrixEvent({
      event_id: '$msg1',
      room_id: '!room:x',
      sender: '@sam:x',
      type: 'm.room.message',
      origin_server_ts: START,
      content: { msgtype: 'm.text', body: 'First message' },
    });
    const relationRun = Array.from({ length: 200 }, (_, i) =>
      i % 2 === 0
        ? editEvent(`$rel_${i}`, '$msg1', (i + 1) * 0.001)
        : reactionEvent(`$rel_${i}`, '$msg1', (i + 1) * 0.001)
    );
    const second = new MatrixEvent({
      event_id: '$msg2',
      room_id: '!room:x',
      sender: '@sam:x',
      type: 'm.room.message',
      origin_server_ts: START + 30_000,
      content: { msgtype: 'm.text', body: 'Second message' },
    });
    const threadEvents = [first, ...relationRun, second];
    const firstIdSpy = vi.spyOn(first, 'getId');

    const { estimateSize } = threadTimelineRowSizing({
      replyPolicy: {},
      compactLayout: false,
      threadEvents,
    });

    // Pricing all 200 edits/reactions returns 0 immediately without touching earlier events.
    for (let i = 1; i <= relationRun.length; i += 1) {
      expect(estimateSize(i)).toBe(0);
    }
    expect(firstIdSpy).not.toHaveBeenCalled();

    // The same-sender follow-up right after an intervening edit/reaction starts a new author header
    // (56 px, not 26 px grouped), matching foldTimelineRowContexts / renderTimelineTiles.
    const followUpIdx = threadEvents.length - 1;
    expect(estimateSize(followUpIdx)).toBe(56);
    expect(estimateSize(followUpIdx)).toBe(
      estimateThreadRowHeight(second, undefined, {
        compact: false,
        compactRhythm: true,
      })
    );
    expect(firstIdSpy).not.toHaveBeenCalled();

    const renderedCollapse = new Map<string, boolean>();
    const tiles = renderTimelineTiles({
      virtualItems: [0, followUpIdx].map((index) => ({
        index,
        key: index,
        start: index * 40,
        size: 68,
        end: 0,
        lane: 0,
      })),
      threadId: '$msg1',
      threadEvents,
      ignoredUsersSet: new Set(),
      showHiddenEvents: false,
      timelineSet: {} as EventTimelineSet,
      focusItem: undefined,
      messageData,
      isHiddenByPlugin: () => false,
      renderEvent: ({ eventId, collapse }: TimelineMessageRow) => {
        renderedCollapse.set(eventId, collapse);
        return <p data-row="true">{eventId}</p>;
      },
      isQuietMarkerRow: () => false,
      unreadMarkerRef: () => undefined,
      measureElement: () => undefined,
    });
    act(() => {
      create(<div>{tiles}</div>);
    });
    expect(renderedCollapse.get('$msg2')).toBe(false);
  });
});
