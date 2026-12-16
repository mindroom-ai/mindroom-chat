import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { planThreadSummaryTimeline } from './threadSummaryTimeline';

const summary = (id: string, text: string, messageCount = 1) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender: '@code:example.org',
    content: {
      msgtype: 'm.notice',
      body: text,
      'io.mindroom.thread_summary': { version: 1, summary: text, message_count: messageCount },
    },
  });
const reply = (id: string) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender: '@code:example.org',
    content: { msgtype: 'm.text', body: id },
  });

const redactedMessage = new MatrixEvent({
  type: 'm.room.message',
  event_id: '$removed',
  content: {},
  unsigned: {
    redacted_because: {
      type: 'm.room.redaction',
      event_id: '$message-redaction',
      redacts: '$removed',
      content: {},
      sender: '@code:example.org',
      origin_server_ts: 1,
      unsigned: {},
    },
  },
});

const startLoaded = { sdkLoaded: true, canPaginateBack: false, hasMoreCachedBack: false };
const isIgnored = (event: MatrixEvent) => event.getSender() === '@spam:example.org';

describe('thread summary timeline plan', () => {
  it('marks the first summary of a fully loaded thread as its first title', () => {
    const plan = planThreadSummaryTimeline([reply('$root'), summary('$s1', 'Push bug')], {
      history: startLoaded,
    });

    expect(plan.hiddenEventIds.size).toBe(0);
    expect(plan.markersByEventId.get('$s1')).toEqual({ first: true });
  });

  it('hides a summary that repeats the one before it', () => {
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Push bug'), reply('$r1'), summary('$s2', 'Push bug', 11)],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s2']);
    expect(plan.markersByEventId.has('$s2')).toBe(false);
  });

  it('ignores surrounding whitespace when comparing summaries', () => {
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Push bug'), summary('$s2', '  Push bug\n')],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s2']);
  });

  it('keeps the earlier title when a visible reply separates it from an update', () => {
    const plan = planThreadSummaryTimeline(
      [
        summary('$s1', 'Push bug'),
        summary('$s2', 'Push bug', 11),
        reply('$r1'),
        summary('$s3', 'Fixing token refresh', 21),
      ],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s2']);
    expect(plan.markersByEventId.get('$s1')).toEqual({ first: true });
    expect(plan.markersByEventId.get('$s3')).toEqual({
      first: false,
      previousSummaryText: 'Push bug',
    });
  });

  it('compares the text a summary row shows, after its latest edit', () => {
    const edited = summary('$s2', 'Push bug', 11);
    const plan = planThreadSummaryTimeline([summary('$s1', 'Push bug'), reply('$r1'), edited], {
      history: startLoaded,
      getContent: (event) =>
        event === edited
          ? {
              ...event.getContent(),
              body: 'Token refresh',
              'io.mindroom.thread_summary': { version: 1, summary: 'Token refresh' },
            }
          : event.getContent(),
    });

    expect(plan.hiddenEventIds.size).toBe(0);
    expect(plan.markersByEventId.get('$s2')).toEqual({
      first: false,
      previousSummaryText: 'Push bug',
    });
  });

  it('ignores summaries from ignored users, whose rows are hidden', () => {
    const fromIgnored = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$ignored',
      room_id: '!room:example.org',
      sender: '@spam:example.org',
      content: {
        msgtype: 'm.notice',
        body: 'Token refresh',
        'io.mindroom.thread_summary': { version: 1, summary: 'Token refresh' },
      },
    });
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Push bug'), reply('$r1'), fromIgnored, summary('$s2', 'Token refresh', 11)],
      { history: startLoaded, isHidden: isIgnored }
    );

    expect(plan.markersByEventId.has('$ignored')).toBe(false);
    expect(plan.markersByEventId.get('$s2')).toEqual({
      first: false,
      previousSummaryText: 'Push bug',
    });
  });

  it('ignores summary edits, which have no row of their own', () => {
    const edit = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$edit',
      room_id: '!room:example.org',
      sender: '@code:example.org',
      content: {
        msgtype: 'm.notice',
        body: '* Token refresh',
        'io.mindroom.thread_summary': { version: 1, summary: 'Token refresh', message_count: 1 },
        'm.new_content': { msgtype: 'm.notice', body: 'Token refresh' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$s1' },
      },
    });
    const plan = planThreadSummaryTimeline(
      [
        summary('$s1', 'Push bug'),
        reply('$r1'),
        summary('$s2', 'APNs logs'),
        reply('$r2'),
        edit,
        summary('$s3', 'Token refresh'),
      ],
      { history: startLoaded }
    );

    expect(plan.hiddenEventIds.size).toBe(0);
    expect(plan.markersByEventId.has('$edit')).toBe(false);
    expect(plan.markersByEventId.get('$s3')).toEqual({
      first: false,
      previousSummaryText: 'APNs logs',
    });
  });

  it('does not call the earliest loaded summary the first while older history is missing', () => {
    const plan = planThreadSummaryTimeline([reply('$r9'), summary('$s2', 'Push bug', 11)], {
      history: { ...startLoaded, canPaginateBack: true },
    });

    expect(plan.markersByEventId.get('$s2')).toEqual({ first: false });
  });

  it('does not call the earliest loaded summary the first while the cache holds older history', () => {
    const plan = planThreadSummaryTimeline([summary('$s2', 'Push bug', 11)], {
      history: { ...startLoaded, hasMoreCachedBack: true },
    });

    expect(plan.markersByEventId.get('$s2')).toEqual({ first: false });
  });

  it('does not call the earliest loaded summary the first before the thread has loaded', () => {
    const plan = planThreadSummaryTimeline([summary('$s2', 'Push bug', 11)], {
      history: { ...startLoaded, sdkLoaded: false },
    });

    expect(plan.markersByEventId.get('$s2')).toEqual({ first: false });
  });

  it('keeps a repeated summary visible when it is the event being opened', () => {
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Push bug'), summary('$s2', 'Push bug', 11)],
      { history: startLoaded, revealedEventIds: new Set(['$s2']) }
    );

    expect(plan.hiddenEventIds.size).toBe(0);
    expect(plan.markersByEventId.get('$s2')).toEqual({ first: false });
  });

  it.each([true, false])('only separates titles at a visible Working disclosure (%s)', (show) => {
    const parent = new MatrixEvent({
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      event_id: '$working',
      content: { 'io.mindroom.scheduled_run': { outcome: 'running' } },
    });
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Sketch a garden'), parent, summary('$s2', 'Plan a greenhouse')],
      { history: startLoaded, isFoldBreak: (id: string) => show && id === '$working' }
    );

    expect([...plan.hiddenEventIds]).toEqual(show ? [] : ['$s1']);
    expect(plan.markersByEventId.get('$s2')).toEqual(
      show ? { first: false, previousSummaryText: 'Sketch a garden' } : { first: true }
    );
  });

  it('shows back-to-back summaries as one marker that titled the thread', () => {
    const plan = planThreadSummaryTimeline(
      [reply('$root'), reply('$r1'), summary('$s1', 'Push bug'), summary('$s2', 'Token refresh')],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s1']);
    expect(plan.markersByEventId.has('$s1')).toBe(false);
    expect(plan.markersByEventId.get('$s2')).toEqual({ first: true });
  });

  it.each([
    [
      'a reaction redaction',
      new MatrixEvent({
        type: 'm.room.redaction',
        event_id: '$redaction',
        redacts: '$reaction',
        content: {},
      }),
    ],
    ['a redacted message', redactedMessage],
    [
      'a state event with no notice row',
      new MatrixEvent({
        type: 'm.room.power_levels',
        event_id: '$levels',
        state_key: '',
        content: {},
      }),
    ],
  ])('folds title markers separated by %s', (_label, between) => {
    const plan = planThreadSummaryTimeline(
      [
        reply('$r1'),
        summary('$s1', 'Sketch a garden'),
        between,
        summary('$s2', 'Plan a greenhouse'),
      ],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s1']);
    expect(plan.markersByEventId.has('$s1')).toBe(false);
    expect(plan.markersByEventId.get('$s2')).toEqual({ first: true });
  });

  it('keeps titles apart when the timeline shows the redacted message between them', () => {
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Sketch a garden'), redactedMessage, summary('$s2', 'Plan a greenhouse')],
      { history: startLoaded, isHidden: () => false }
    );

    expect(plan.hiddenEventIds.size).toBe(0);
    expect(plan.markersByEventId.get('$s1')).toEqual({ first: true });
    expect(plan.markersByEventId.get('$s2')).toEqual({
      first: false,
      previousSummaryText: 'Sketch a garden',
    });
  });

  it('folds a run of summaries into its last, which replaces the title before the run', () => {
    const plan = planThreadSummaryTimeline(
      [
        summary('$s1', 'Push bug'),
        reply('$r1'),
        summary('$s2', 'APNs logs'),
        summary('$s3', 'Token refresh'),
      ],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s2']);
    expect(plan.markersByEventId.get('$s1')).toEqual({ first: true });
    expect(plan.markersByEventId.get('$s3')).toEqual({
      first: false,
      previousSummaryText: 'Push bug',
    });
  });

  it('folds summaries that only edits, reactions and ignored senders separate', () => {
    const edit = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$edit',
      room_id: '!room:example.org',
      sender: '@code:example.org',
      content: {
        msgtype: 'm.text',
        body: '* streaming',
        'm.new_content': { msgtype: 'm.text', body: 'streaming' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$r1' },
      },
    });
    const reaction = new MatrixEvent({
      type: 'm.reaction',
      event_id: '$reaction',
      room_id: '!room:example.org',
      sender: '@bas:example.org',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$r1', key: '👍' } },
    });
    const fromIgnored = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$ignored',
      room_id: '!room:example.org',
      sender: '@spam:example.org',
      content: { msgtype: 'm.text', body: 'spam' },
    });
    const plan = planThreadSummaryTimeline(
      [
        reply('$r1'),
        summary('$s1', 'Push bug'),
        edit,
        reaction,
        fromIgnored,
        summary('$s2', 'Token refresh'),
      ],
      { history: startLoaded, isHidden: isIgnored }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s1']);
    expect(plan.markersByEventId.get('$s2')).toEqual({ first: true });
  });

  it('keeps an opened summary visible when another follows it', () => {
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Push bug'), summary('$s2', 'Token refresh')],
      { history: startLoaded, revealedEventIds: new Set(['$s1']) }
    );

    expect(plan.hiddenEventIds.size).toBe(0);
    expect(plan.markersByEventId.get('$s1')).toEqual({ first: true });
    expect(plan.markersByEventId.get('$s2')).toEqual({
      first: false,
      previousSummaryText: 'Push bug',
    });
  });

  it('folds summaries that only a hidden repeat separates', () => {
    const plan = planThreadSummaryTimeline(
      [summary('$s1', 'Push bug'), summary('$s2', 'Push bug'), summary('$s3', 'Token refresh')],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds].sort()).toEqual(['$s1', '$s2']);
    expect([...plan.markersByEventId.keys()]).toEqual(['$s3']);
    expect(plan.markersByEventId.get('$s3')).toEqual({ first: true });
  });

  it('gives a folded run that returns to the title before it no text it replaces', () => {
    const plan = planThreadSummaryTimeline(
      [
        summary('$s1', 'Push bug'),
        reply('$r1'),
        summary('$s2', 'Token refresh'),
        summary('$s3', 'Push bug'),
      ],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s2']);
    expect(plan.markersByEventId.get('$s3')).toEqual({ first: false });
  });

  it('keeps the title before a run once the run moves on from returning to it', () => {
    const plan = planThreadSummaryTimeline(
      [
        summary('$s1', 'Push bug'),
        reply('$r1'),
        summary('$s2', 'Token refresh'),
        summary('$s3', 'Push bug'),
        summary('$s4', 'APNs expiry'),
      ],
      { history: startLoaded }
    );

    expect([...plan.hiddenEventIds]).toEqual(['$s2', '$s3']);
    expect(plan.markersByEventId.get('$s4')).toEqual({
      first: false,
      previousSummaryText: 'Push bug',
    });
  });
});
