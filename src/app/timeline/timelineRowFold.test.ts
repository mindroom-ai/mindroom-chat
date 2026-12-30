import { describe, expect, it } from 'vitest';
import type { MatrixEvent } from 'matrix-js-sdk';
import { viewThreadTurnFolds } from './threadTurnFolds';
import {
  foldMountedTimelineRowContexts,
  foldTimelineRowContexts,
  genuineReplyEventId,
  timelineRow,
  rowOwnsUnread,
} from './timelineRowFold';

const MINUTE = 60_000;
const START = Date.UTC(2026, 10, 3, 9, 0);

type Row = {
  id: string;
  sender: string;
  type: string;
  minute: number;
  stateKey?: string;
  /** The event it replies to, a genuine reply unless `fallback` (an MSC3440 thread fallback). */
  replyTo?: string;
  fallback?: boolean;
  /** The event it edits; an edit has no row of its own. */
  edits?: string;
  /** Renders as a quiet marker line, such as a thread's title. */
  quiet?: boolean;
  content?: Record<string, unknown>;
};

const toEvent = ({
  id,
  sender,
  type,
  minute,
  stateKey,
  replyTo,
  fallback,
  edits,
  content,
}: Row) => {
  const relation = edits
    ? { rel_type: 'm.replace', event_id: edits }
    : replyTo && {
        rel_type: 'm.thread',
        event_id: '$root',
        is_falling_back: fallback ?? false,
        'm.in_reply_to': { event_id: replyTo },
      };
  return {
    getId: () => id,
    getContent: () => content ?? {},
    getSender: () => sender,
    getType: () => type,
    getTs: () => START + minute * MINUTE,
    getStateKey: () => stateKey,
    getRelation: () => relation || null,
    getWireContent: () => (relation ? { 'm.relates_to': relation } : {}),
    replyEventId: edits ? undefined : replyTo,
    isRedaction: () => false,
  } as unknown as MatrixEvent;
};

const fold = (rows: Row[], groupStartIndex?: number) => {
  const events = rows.map(toEvent);
  const contexts = foldTimelineRowContexts({
    indexes: events.map((_, index) => index),
    getEvent: (index) => events[index],
    groupStartIndex,
  });
  return rows.map((row, index) => [row.id, contexts.get(index)?.collapse]);
};

describe('foldTimelineRowContexts', () => {
  it("starts a fork's root under its own author line after the parent's last row", () => {
    // Forked from the sender's own message and written a minute later.
    const rows = [
      { id: '$parent', sender: '@maya:x', type: 'm.room.message', minute: 0 },
      { id: '$fork', sender: '@maya:x', type: 'm.room.message', minute: 1 },
      { id: '$more', sender: '@maya:x', type: 'm.room.message', minute: 1 },
    ];
    expect(fold(rows, 1)).toEqual([
      ['$parent', false],
      ['$fork', false],
      ['$more', true],
    ]);
  });

  it('repeats the author at the thread divider across virtual windows', () => {
    const events = ['$read', '$unread', '$next'].map((id, minute) =>
      toEvent({ id, sender: '@maya:x', type: 'm.room.message', minute })
    );
    const foldWindow = (indexes: number[]) =>
      foldMountedTimelineRowContexts({
        indexes,
        getEvent: (index) => events[index],
        unreadDividerId: '$unread',
      });
    for (const indexes of [
      [0, 1, 2],
      [1, 2],
    ]) {
      const contexts = foldWindow(indexes);
      expect(contexts.get(1)).toMatchObject({ unreadDivider: true, collapse: false });
      expect(contexts.get(2)).toMatchObject({ unreadDivider: false, collapse: true });
    }
    expect(foldWindow([2]).get(2)).toMatchObject({ unreadDivider: false, collapse: true });
  });

  it('keeps an agent reply, its approval card and its summary notice under one author line', () => {
    expect(
      fold([
        { id: '$ask', sender: '@maya:x', type: 'm.room.message', minute: 0 },
        { id: '$reply', sender: '@code:x', type: 'm.room.message', minute: 1 },
        { id: '$approval', sender: '@code:x', type: 'io.mindroom.tool_approval', minute: 1 },
        { id: '$summary', sender: '@code:x', type: 'm.room.message', minute: 2 },
      ])
    ).toEqual([
      ['$ask', false],
      ['$reply', false],
      ['$approval', true],
      ['$summary', true],
    ]);
  });

  it('starts a new author line for another sender, a long pause, or a state event', () => {
    expect(
      fold([
        { id: '$a', sender: '@code:x', type: 'm.room.message', minute: 0 },
        { id: '$b', sender: '@maya:x', type: 'io.mindroom.tool_approval', minute: 0 },
        { id: '$c', sender: '@maya:x', type: 'm.room.message', minute: 5 },
        { id: '$d', sender: '@maya:x', type: 'm.room.name', minute: 5, stateKey: '' },
        { id: '$e', sender: '@maya:x', type: 'm.room.name', minute: 5, stateKey: '' },
        { id: '$f', sender: '@maya:x', type: 'm.room.message', minute: 5 },
      ])
    ).toEqual([
      ['$a', false],
      ['$b', false],
      ['$c', false],
      ['$d', false],
      ['$e', true],
      ['$f', false],
    ]);
  });

  it.each([
    { day: 'the same day', minutesBefore: 1, dayDivider: false },
    { day: 'the previous day', minutesBefore: 2, dayDivider: true },
  ])(
    'seeds only the date when a slice follows a row from $day',
    ({ minutesBefore, dayDivider }) => {
      const minute = (new Date(2026, 10, 3, 0, 1).getTime() - START) / MINUTE;
      const message = { sender: '@maya:x', type: 'm.room.message' };
      const before = toEvent({ ...message, id: '$before', minute: minute - minutesBefore });
      const first = toEvent({ ...message, id: '$first', minute, replyTo: '$before' });
      const rows = foldMountedTimelineRowContexts({
        indexes: [0],
        getEvent: (index) => (index === 0 ? first : undefined),
        getDatedRowBeforeWindow: () => before,
        unreadDividerId: before.getId(),
        showFirstDate: true,
      });

      expect(rows.get(0)).toEqual({
        dayDivider,
        collapse: false,
        unreadDivider: false,
        replyAboveId: undefined,
      });
    }
  );

  describe('the unread divider at the first row of a window that starts after the read marker', () => {
    // The room's rows by their place in the loaded timeline; the window mounts the last three.
    const loaded = [10, 20, 30, 40, 50];
    const windowStart = 2;
    const unreadAt = (readUptoAbsoluteIndex: number) => {
      const events = loaded.map((absolute) =>
        toEvent({ id: `$${absolute}`, sender: '@maya:x', type: 'm.room.message', minute: 0 })
      );
      const contexts = foldTimelineRowContexts({
        indexes: [0, 1, 2],
        getEvent: (index) => events[windowStart + index],
        unreadDividerId: events.find((_, index) => loaded[index]! > readUptoAbsoluteIndex)?.getId(),
      });
      return [0, 1, 2].filter((index) => contexts.get(index)?.unreadDivider);
    };

    it('goes nowhere while the first unread row is above the window', () => {
      expect(unreadAt(10)).toEqual([]);
    });

    it('goes above the first row when the read marker is the row just before the window', () => {
      expect(unreadAt(20)).toEqual([0]);
    });

    it('goes above the first unread row inside the window', () => {
      expect(unreadAt(30)).toEqual([1]);
    });
  });

  it('puts the unread divider above the first unread row past rows that render nothing, wherever the window starts', () => {
    // A read row, twenty rows the timeline skips (settled approvals, say), then an unread answer.
    const events = [
      toEvent({ id: '$read', sender: '@maya:x', type: 'm.room.message', minute: 0 }),
      ...Array.from({ length: 20 }, (_, n) =>
        toEvent({ id: `$hidden${n}`, sender: '@maya:x', type: 'm.room.message', minute: 0 })
      ),
      toEvent({ id: '$answer', sender: '@maya:x', type: 'm.room.message', minute: 1 }),
    ];
    const answer = events.length - 1;
    const contextOfAnswer = (firstIndex: number) =>
      foldTimelineRowContexts({
        indexes: Array.from({ length: events.length - firstIndex }, (_, n) => firstIndex + n),
        getEvent: (index) => events[index],
        getRow: (event) =>
          timelineRow(event, { isMessageHidden: (_, id) => id.startsWith('$hidden') }),
        unreadDividerId: '$answer',
      }).get(answer);
    for (const firstIndex of [0, 10, answer]) {
      expect([firstIndex, contextOfAnswer(firstIndex)]).toEqual([
        firstIndex,
        expect.objectContaining({ unreadDivider: true, collapse: false }),
      ]);
    }
  });

  it('lets the break of a closed fold stand for its rows, wherever the window starts', () => {
    const day = 24 * 60;
    // A message, the break of a fold whose run starts the next day and ends at place 5 of the
    // loaded timeline, and two messages of that day by the sender of the run's first event.
    const rows: Row[] = [
      { id: '$a', sender: '@maya:x', type: 'm.room.message', minute: 0 },
      { id: '$fold', sender: '@maya:x', type: 'm.room.member', minute: day, stateKey: '@maya:x' },
      { id: '$b', sender: '@maya:x', type: 'm.room.message', minute: day + 1, replyTo: '$a' },
      { id: '$c', sender: '@maya:x', type: 'm.room.message', minute: day + 2 },
    ];
    const places = [0, 5, 6, 7];
    const events = rows.map(toEvent);
    const contextsFrom = (firstIndex: number, readUptoAbsoluteIndex: number) => {
      const contexts = foldTimelineRowContexts({
        indexes: Array.from({ length: events.length - firstIndex }, (_, n) => firstIndex + n),
        getEvent: (index) => events[index],
        unreadDividerId: events.find((_, index) => places[index]! > readUptoAbsoluteIndex)?.getId(),
        getRow: (event) => ({
          ...timelineRow(event),
          fold: event === events[1] ? { unread: true } : undefined,
        }),
      });
      return rows
        .slice(firstIndex)
        .map((row, n) => [row.id, contexts.get(firstIndex + n)] as const);
    };
    // Read up to an event inside the fold: the unread divider is the break's. The break takes no
    // date divider and ends the group and the reply run above it: the day that changed shows
    // above the next row, which keeps its author line and its quote.
    expect(contextsFrom(0, 3)).toEqual([
      ['$a', expect.objectContaining({ collapse: false, dayDivider: false, unreadDivider: false })],
      ['$fold', { collapse: false, dayDivider: false, unreadDivider: true }],
      [
        '$b',
        {
          collapse: false,
          dayDivider: true,
          unreadDivider: false,
          replyAboveId: undefined,
        },
      ],
      ['$c', expect.objectContaining({ collapse: true, dayDivider: false })],
    ]);
    // Read to the fold's last event, the next row is the first unread one.
    expect(contextsFrom(0, 5)[1]?.[1]).toMatchObject({ unreadDivider: false });
    expect(contextsFrom(0, 5)[2]?.[1]).toMatchObject({ unreadDivider: true });
    // The rows read the same when the list mounts from the break or from the row after it: the
    // row above the fold stays the row above the next row.
    for (const readUpto of [0, 3, 5, 6]) {
      const whole = contextsFrom(0, readUpto);
      for (let firstIndex = 1; firstIndex < rows.length; firstIndex += 1) {
        expect(contextsFrom(firstIndex, readUpto)).toEqual(whole.slice(firstIndex));
      }
    }
  });

  it('lets a dated audit own the day but not the unread position at a window edge', () => {
    const event = (id: string, minute: number) =>
      toEvent({ id, minute, sender: '@maya:x', type: 'm.room.message' });
    const events = [event('$read', 0), event('$audit', 1440), event('$unread', 1441)];
    const contexts = (indexes: number[]) =>
      foldTimelineRowContexts({
        indexes,
        getEvent: (index) => events[index],
        getRow: (row) => ({
          ...timelineRow(row),
          fold: row === events[1] ? { dated: true } : undefined,
        }),
        unreadDividerId: '$unread',
      });
    expect(contexts([0, 1, 2]).get(1)).toMatchObject({ dayDivider: true, unreadDivider: false });
    expect(contexts([2]).get(2)).toMatchObject({ dayDivider: false, unreadDivider: true });
  });

  it('gives each row the same context wherever the window starts', () => {
    const day = 24 * 60;
    const rows: Row[] = [
      { id: '$a', sender: '@maya:x', type: 'm.room.message', minute: 0 },
      { id: '$a-edit', sender: '@maya:x', type: 'm.room.message', minute: day, edits: '$a' },
      { id: '$b', sender: '@maya:x', type: 'm.room.message', minute: day, replyTo: '$a' },
      {
        id: '$levels',
        sender: '@maya:x',
        type: 'm.room.power_levels',
        minute: 2 * day,
        stateKey: '',
      },
      { id: '$poll', sender: '@maya:x', type: 'org.example.poll', minute: 2 * day },
      { id: '$c', sender: '@maya:x', type: 'm.room.message', minute: 2 * day, replyTo: '$b' },
      { id: '$d', sender: '@maya:x', type: 'm.room.message', minute: 2 * day + 1 },
      { id: '$poll2', sender: '@code:x', type: 'org.example.poll', minute: 3 * day },
      { id: '$e', sender: '@code:x', type: 'm.room.message', minute: 3 * day },
    ];
    const events = rows.map(toEvent);
    const contextsFrom = (firstIndex: number, readUptoAbsoluteIndex: number) => {
      const contexts = foldTimelineRowContexts({
        indexes: Array.from({ length: events.length - firstIndex }, (_, n) => firstIndex + n),
        getEvent: (index) => events[index],
        unreadDividerId: events
          .find(
            (event, index) => index > readUptoAbsoluteIndex && rowOwnsUnread(timelineRow(event))
          )
          ?.getId(),
      });
      return rows
        .slice(firstIndex)
        .map((row, n) => [row.id, contexts.get(firstIndex + n)] as const);
    };
    for (let readUpto = 0; readUpto < rows.length; readUpto += 1) {
      const whole = contextsFrom(0, readUpto);
      for (let firstIndex = 1; firstIndex < rows.length; firstIndex += 1) {
        expect(contextsFrom(firstIndex, readUpto)).toEqual(whole.slice(firstIndex));
      }
    }
    // The dividers skip the events that render nothing.
    const withDivider = (divider: 'dayDivider' | 'unreadDivider', readUpto: number) =>
      contextsFrom(0, readUpto).flatMap(([id, context]) => (context?.[divider] ? [id] : []));
    expect(withDivider('dayDivider', 0)).toEqual(['$b', '$c', '$e']);
    expect(withDivider('unreadDivider', 3)).toEqual(['$c']);
    expect(withDivider('unreadDivider', 6)).toEqual(['$e']);
  });

  describe('reply quotes', () => {
    const message = (id: string, sender: string, minute: number, more: Partial<Row> = {}): Row => ({
      id,
      sender,
      type: 'm.room.message',
      minute,
      ...more,
    });
    /** The rows that quote what they reply to, as the message renderer decides it. */
    const quoting = (
      rows: Row[],
      indexes = rows.map((_, index) => index),
      foldBreakId?: string
    ) => {
      const events = rows.map(toEvent);
      const quiet = new Set(rows.flatMap((row) => (row.quiet ? [row.id] : [])));
      const contexts = foldTimelineRowContexts({
        indexes,
        getEvent: (index) => events[index],
        isQuietMarker: (event) => quiet.has(event.getId() ?? ''),
        getRow: (event) => ({
          ...timelineRow(event),
          fold: event.getId() === foldBreakId ? { unread: true } : undefined,
        }),
      });
      return indexes.flatMap((index) => {
        const event = events[index];
        const target = event && genuineReplyEventId(event);
        return target && target !== contexts.get(index)?.replyAboveId ? [event.getId()] : [];
      });
    };

    // A voice message, the router's transcript of it, and the agent's answer: the backend sends
    // both the transcript and the answer as replies to the voice message.
    const voice = [
      message('$root', '@alice:x', 0),
      message('$voice', '@alice:x', 1, { replyTo: '$root', fallback: true }),
      message('$transcript', '@mindroom_router:x', 1, { replyTo: '$voice' }),
      message('$transcript-edit', '@mindroom_router:x', 1, { edits: '$transcript' }),
      message('$answer', '@mindroom_helper:x', 2, { replyTo: '$voice' }),
    ];

    it('leave out the message that the rows between it and the reply all answer', () => {
      expect(quoting(voice)).toEqual([]);
    });

    it('leave it out the same way when the window starts at the reply', () => {
      expect(quoting(voice, [4])).toEqual([]);
      expect(quoting(voice, [3, 4])).toEqual([]);
    });

    it('leave out the message two agents both answer', () => {
      expect(
        quoting([
          message('$ask', '@alice:x', 0),
          message('$first', '@mindroom_helper:x', 1, { replyTo: '$ask' }),
          message('$second', '@mindroom_coder:x', 1, { replyTo: '$ask' }),
        ])
      ).toEqual([]);
    });

    it('leave out the message right above when only a reaction or an edit sits between', () => {
      expect(
        quoting([
          message('$ask', '@alice:x', 0),
          message('$ask-edit', '@alice:x', 0, { edits: '$ask' }),
          message('$answer', '@mindroom_helper:x', 1, { replyTo: '$ask' }),
        ])
      ).toEqual([]);
    });

    /** `quoting` from every window start agrees with the whole fold. */
    const quotingFromEveryStart = (rows: Row[]) =>
      rows.map((_, first) => quoting(rows, rows.map((__, index) => index).slice(first)));
    const fromEveryStart = (rows: Row[], quoted: string[]) =>
      rows.map((_, first) =>
        quoted.filter((id) => rows.findIndex((row) => row.id === id) >= first)
      );

    // An agent's question, its thread's title and skill review notices, then its answer to the
    // option the reader picked by reaction.
    const marker = (id: string, minute: number, replyTo: string): Row =>
      message(id, '@mindroom_helper:x', minute, { replyTo, fallback: true, quiet: true });
    const answered = [
      message('$question', '@mindroom_helper:x', 0),
      marker('$title', 1, '$question'),
      marker('$review', 1, '$title'),
      message('$answer', '@mindroom_helper:x', 3, { replyTo: '$question' }),
    ];

    it('leave out the message right above when only quiet marker rows sit between', () => {
      expect(quotingFromEveryStart(answered)).toEqual(fromEveryStart(answered, []));
    });

    it('treats grouped attachment members as one reply target until another message intervenes', () => {
      const events = [
        message('$file', '@alice:x', 0),
        message('$caption', '@alice:x', 0),
        message('$first', '@bob:x', 1, { replyTo: '$caption' }),
        marker('$title', 2, '$first'),
        message('$second', '@bob:x', 3, { replyTo: '$caption' }),
        message('$third', '@bob:x', 4, { replyTo: '$file' }),
        message('$fourth', '@bob:x', 5, { replyTo: '$caption' }),
        message('$aside', '@alice:x', 6),
        message('$later', '@bob:x', 7, { replyTo: '$caption' }),
      ].map(toEvent);
      const indexes = events.map((_, index) => index);
      const options = {
        getEvent: (index: number) => events[index],
        getRow: (event: MatrixEvent) =>
          timelineRow(event, { isMessageHidden: (_, id) => id === '$caption' }),
        isQuietMarker: (event: MatrixEvent) => event.getId() === '$title',
        attachmentReplyAnchors: new Map([['$caption', '$file']]),
      };
      const whole = foldTimelineRowContexts({ ...options, indexes });
      const replies = [2, 4, 5, 6, 8];
      expect(replies.map((index) => whole.get(index)?.replyAboveId)).toEqual([
        '$file',
        '$file',
        '$file',
        '$file',
        '$aside',
      ]);
      for (const indexes of [
        [2, 5, 8],
        [2, 6, 8],
      ]) {
        const mounted = foldMountedTimelineRowContexts({ ...options, indexes });
        for (const index of indexes) expect(mounted.get(index)).toEqual(whole.get(index));
      }
    });

    it('show it past the same notices where they render as full rows, as in a room', () => {
      const rows = answered.map((row) => ({ ...row, quiet: false }));
      expect(quotingFromEveryStart(rows)).toEqual(fromEveryStart(rows, ['$answer']));
    });

    it('leave out a quiet marker that replies target, right above them past other markers', () => {
      const rows = [
        message('$ask', '@alice:x', 0),
        marker('$title', 1, '$ask'),
        message('$first', '@alice:x', 2, { replyTo: '$title' }),
        message('$second', '@bob:x', 2, { replyTo: '$title' }),
        marker('$review', 3, '$second'),
        message('$third', '@alice:x', 4, { replyTo: '$title' }),
        message('$fourth', '@alice:x', 5, { replyTo: '$ask' }),
      ];
      expect(quotingFromEveryStart(rows)).toEqual(fromEveryStart(rows, ['$fourth']));
    });

    it('show an older message when another message sits between it and the reply', () => {
      expect(
        quoting([
          message('$old', '@alice:x', 0),
          message('$later', '@bob:x', 1, { replyTo: '$old', fallback: true }),
          message('$more', '@bob:x', 2, { replyTo: '$later', fallback: true }),
          message('$reply', '@alice:x', 3, { replyTo: '$old' }),
        ])
      ).toEqual(['$reply']);
    });

    it('show it once an unrelated message breaks the run of replies to it', () => {
      const rows = [
        message('$old', '@alice:x', 0),
        message('$first', '@mindroom_helper:x', 1, { replyTo: '$old' }),
        message('$aside', '@bob:x', 2, { replyTo: '$first', fallback: true }),
        message('$second', '@mindroom_coder:x', 3, { replyTo: '$old' }),
      ];
      expect(quoting(rows)).toEqual(['$second']);
      expect(quoting(rows, [3])).toEqual(['$second']);
    });

    it('show it below a closed fold, whether or not the list mounts the fold', () => {
      const join: Row = {
        id: '$join',
        sender: '@bob:x',
        type: 'm.room.member',
        minute: 1,
        stateKey: '@bob:x',
      };
      const from = (rows: Row[], first: number) =>
        quoting(rows, rows.map((_, index) => index).slice(first), '$join');
      // Replies to a message above the fold: it is not right above them.
      const answers = [
        message('$ask', '@alice:x', 0),
        join,
        message('$first', '@mindroom_helper:x', 2, { replyTo: '$ask' }),
        message('$second', '@mindroom_coder:x', 3, { replyTo: '$ask' }),
        message('$third', '@mindroom_helper:x', 4, { replyTo: '$ask' }),
      ];
      // Replies to the event that draws the fold's break, which shows no message: read from the
      // top, the break ends the run of rows above them. Read backwards from a window that starts
      // below it, the break's event was taken as the row right above the first reply, and the
      // second reply lost its quote.
      const toFolded = [
        message('$ask', '@alice:x', 0),
        join,
        message('$first', '@alice:x', 2, { replyTo: '$join' }),
        message('$second', '@carol:x', 3, { replyTo: '$join' }),
        message('$third', '@alice:x', 4, { replyTo: '$join' }),
      ];
      for (const rows of [answers, toFolded]) {
        const whole = from(rows, 0);
        expect(whole).toEqual(['$first', '$second', '$third']);
        rows.forEach((_, first) => {
          const mounted = new Set<string | undefined>(rows.slice(first).map((row) => row.id));
          expect(from(rows, first)).toEqual(whole.filter((id) => mounted.has(id)));
        });
      }
    });
  });

  describe('quiet marker runs', () => {
    const row = (id: string, minute: number, more: Partial<Row> = {}): Row => ({
      id,
      sender: '@mindroom_helper:x',
      type: 'm.room.message',
      minute,
      ...more,
    });
    const marker = (id: string, minute: number) => row(id, minute, { quiet: true });
    /**
     * What each row of the window shows: '' for a marker folded into the row of its run, the run's
     * markers joined by '+' on that row (its first), else the row's own ID.
     */
    const shown = (
      rows: Row[],
      {
        indexes = rows.map((_, index) => index),
        groupStartIndex,
        readUptoAbsoluteIndex,
        alone = [],
      }: {
        indexes?: number[];
        groupStartIndex?: number;
        readUptoAbsoluteIndex?: number;
        /** Markers that never join a run, as a snooze ending. */
        alone?: string[];
      } = {}
    ) => {
      const events = rows.map(toEvent);
      const quiet = new Set(rows.flatMap((each) => (each.quiet ? [each.id] : [])));
      const contexts = foldTimelineRowContexts({
        indexes,
        getEvent: (index) => events[index],
        unreadDividerId:
          readUptoAbsoluteIndex === undefined
            ? undefined
            : events[readUptoAbsoluteIndex + 1]?.getId(),
        groupStartIndex,
        isQuietMarker: (event) => quiet.has(event.getId() ?? ''),
        joinsQuietRun: (event) => !alone.includes(event.getId() ?? ''),
      });
      return indexes.map((index) => {
        const context = contexts.get(index);
        if (context?.inQuietRun) return '';
        const run = context?.quietRunIndexes;
        return run ? [index, ...run].map((each) => rows[each]?.id).join('+') : rows[index]?.id;
      });
    };

    it('show two or three markers in a row as one row, on the first of them', () => {
      expect(shown([row('$reply', 0), marker('$title', 1), marker('$review', 1)])).toEqual([
        '$reply',
        '$title+$review',
        '',
      ]);
      expect(
        shown([row('$reply', 0), marker('$title', 1), marker('$review', 1), marker('$other', 2)])
      ).toEqual(['$reply', '$title+$review+$other', '', '']);
    });

    it('leave a lone marker as it is', () => {
      expect(shown([marker('$title', 0), row('$reply', 1)])).toEqual(['$title', '$reply']);
    });

    it('leave a marker that never joins a run on its own row, between runs', () => {
      const rows = [marker('$title', 0), marker('$snooze', 1), marker('$a', 2), marker('$b', 2)];
      expect(shown(rows, { alone: ['$snooze'] })).toEqual(['$title', '$snooze', '$a+$b', '']);
    });

    it('start a new run after a message between markers', () => {
      expect(shown([marker('$a', 0), row('$reply', 1), marker('$b', 2), marker('$c', 2)])).toEqual([
        '$a',
        '$reply',
        '$b+$c',
        '',
      ]);
    });

    it('join markers past an edit, which has no row', () => {
      expect(shown([marker('$a', 0), row('$a-edit', 0, { edits: '$a' }), marker('$b', 1)])).toEqual(
        ['$a+$b', '$a-edit', '']
      );
    });

    it('break a run at a day divider, an unread divider or a group start', () => {
      const rows = [marker('$a', 0), marker('$b', 24 * 60)];
      expect(shown(rows)).toEqual(['$a', '$b']);
      const sameDay = [marker('$a', 0), marker('$b', 1), marker('$c', 2)];
      expect(shown(sameDay, { readUptoAbsoluteIndex: 0 })).toEqual(['$a', '$b+$c', '']);
      expect(shown(sameDay, { readUptoAbsoluteIndex: 1 })).toEqual(['$a+$b', '', '$c']);
      expect(shown(sameDay, { groupStartIndex: 1 })).toEqual(['$a', '$b+$c', '']);
    });

    it('show each row the same wherever the window starts or ends', () => {
      const rows = [
        row('$ask', 0),
        marker('$a', 1),
        row('$a-edit', 1, { edits: '$a' }),
        marker('$b', 1),
        marker('$c', 2),
        row('$reply', 3),
        marker('$d', 4),
        marker('$e', 4),
      ];
      const whole = shown(rows);
      expect(whole).toEqual(['$ask', '$a+$b+$c', '$a-edit', '', '', '$reply', '$d+$e', '']);
      for (let first = 0; first < rows.length; first += 1) {
        for (let last = first; last < rows.length; last += 1) {
          const indexes = rows.map((_, index) => index).slice(first, last + 1);
          expect(shown(rows, { indexes })).toEqual(whole.slice(first, last + 1));
        }
      }
    });
  });
});

it('folds sparse mounted runs without reading rows in the gap or changing visible grouping', () => {
  const events = Array.from({ length: 100 }, (_, index) =>
    toEvent({
      id: `$${index}`,
      sender: '@maya:x',
      type: 'm.room.message',
      minute: index,
    })
  );
  const read: number[] = [];
  const options = {
    getEvent: (index: number) => {
      read.push(index);
      return events[index];
    },
    indexes: [90, 91],
  };
  const viewport = foldTimelineRowContexts(options);
  const mounted = foldMountedTimelineRowContexts({ ...options, indexes: [10, 90, 91] });
  expect(mounted.get(90)).toEqual(viewport.get(90));
  expect(mounted.get(91)).toEqual(viewport.get(91));
  expect(mounted.get(10)?.collapse).toBe(true);
  expect(read).not.toContain(50);
});

it('counts visible attachments across both edges of sparse mounted author groups', () => {
  const file = (msgtype: string) => ({
    msgtype,
    body: 'notes.txt',
    url: 'mxc://example.org/notes',
  });
  const options = [
    { id: '$caption', minute: 0 },
    { id: '$grouped-file', minute: 0, content: file('m.file') },
    { id: '$text', minute: 1 },
    { id: '$audio', minute: 1, content: file('m.audio') },
    { id: '$other-sender', minute: 1, sender: '@lee:x', content: file('m.file') },
    { id: '$hidden-paste', minute: 1, content: file('m.file') },
    { id: '$standalone', minute: 1, content: file('m.file') },
    { id: '$sidecar', minute: 1, content: { ...file('m.file'), 'io.mindroom.long_text': {} } },
    { id: '$edit', minute: 1, edits: '$standalone' },
    { id: '$image', minute: 1, content: file('m.image') },
    { id: '$video', minute: 4, content: file('m.video') },
    { id: '$second-image', minute: 4, content: file('m.image') },
  ];
  const events = options.map((row) =>
    toEvent({ sender: '@maya:x', type: 'm.room.message', ...row })
  );
  const visibleFiles = new Set([
    '$caption',
    '$audio',
    '$other-sender',
    '$standalone',
    '$image',
    '$video',
    '$second-image',
  ]);
  const foldOptions = {
    getEvent: (index: number) => events[index],
    unreadDividerId: events
      .slice(3)
      .find(
        (event) =>
          event.getId() !== '$grouped-file' &&
          event.getId() !== '$hidden-paste' &&
          rowOwnsUnread(timelineRow(event))
      )
      ?.getId(),
    getRow: (event: MatrixEvent) =>
      timelineRow(event, {
        isMessageHidden: (_, id) => id === '$grouped-file' || id === '$hidden-paste',
      }),
    countAttachments: (event: MatrixEvent) => Number(visibleFiles.has(event.getId() ?? '')),
  };
  const whole = foldTimelineRowContexts({
    ...foldOptions,
    indexes: events.map((_, index) => index),
  });
  const multiple = [...whole].filter(([, context]) => context.multiAttachmentGroup);
  expect(whole.get(3)).toMatchObject({ unreadDivider: true, collapse: false });
  expect(multiple.map(([index]) => events[index]?.getId())).toEqual([
    '$caption',
    '$audio',
    '$video',
    '$second-image',
  ]);
  for (const indexes of [[0], [2], [3], [2, 3], [0, 3, 6, 9, 10, 11]]) {
    const mounted = foldMountedTimelineRowContexts({ ...foldOptions, indexes });
    for (const index of indexes) expect(mounted.get(index)).toEqual(whole.get(index));
  }
});

it('uses hidden IDs for a scheduled tail without looking up its closed anchor', () => {
  const event = (id: string, minute: number) =>
    toEvent({ id, minute, sender: '@maya:x', type: 'm.room.message' });
  const head = event('$schedule', 1);
  const tail = event('$later-prompt', 2);
  const scheduled = {
    count: 2,
    hiddenIds: ['$schedule', '$later-prompt'],
    scheduled: { firstTs: head.getTs(), lastTs: tail.getTs() },
  };
  const turnFolds = {
    ...viewThreadTurnFolds([scheduled], () => false),
    get closedAnchorById(): never {
      throw new Error('Closed anchor lookup belongs to reply and unread policies');
    },
  };
  const projection = { turnFolds };
  expect(timelineRow(head, projection)).toMatchObject({
    hasMessage: false,
    skipsContext: false,
    fold: { dated: true, unread: true, replyAnchorId: '$later-prompt' },
  });
  expect(timelineRow(tail, projection)).toMatchObject({
    hasMessage: false,
    skipsContext: true,
  });
  expect(
    timelineRow(head, { turnFolds: viewThreadTurnFolds([scheduled], () => true) })
  ).toMatchObject({
    hasMessage: true,
    turn: { open: true },
  });
  // Discovery has its own pre-turn projection; the mounted anchor is not the result ID.
  expect(timelineRow(tail)).toMatchObject({ id: '$later-prompt', hasMessage: true });
});
