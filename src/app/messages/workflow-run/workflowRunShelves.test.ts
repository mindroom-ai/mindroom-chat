import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { STREAM_STATUS_KEY } from '../../matrix/protocol/aiRun';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { WORKFLOW_QUESTION_CONTENT_KEY } from '../../matrix/protocol/workflowRunContent';
import {
  AGENT,
  START,
  VIEWER,
  runId,
  shelfRows,
  workflowContent,
  workflowEdit,
  workflowEvent,
} from './workflowRunEvents.test-utils';
import { planWorkflowRunShelves } from './workflowRunShelves';

const plan = (
  events: MatrixEvent[],
  options?: Partial<Parameters<typeof planWorkflowRunShelves>[0]>
) => planWorkflowRunShelves(shelfRows(events, options));

const redact = (event: MatrixEvent) => {
  event.makeRedacted(new MatrixEvent({ type: 'm.room.redaction', event_id: '$redaction' }), {
    getUnfilteredTimelineSet: () => undefined,
  } as never);
  return event;
};

describe('planWorkflowRunShelves', () => {
  it('uses the newest edit, ignoring its row and hidden events including a redacted message', () => {
    const first = workflowEvent(1);
    const second = workflowEvent(2, { status: 'waiting' });
    const edit = workflowEdit('$run2', workflowContent(2, 'interrupted', null), {
      eventId: '$edit',
      ts: START + 5000,
    });
    second.makeReplaced(edit);
    const redacted = redact(workflowEvent(3));
    const result = plan([first, workflowEvent(4), redacted, second, edit], {
      isHidden: (event) => event === redacted || event.getId() === '$run4',
    });
    expect([...result.hiddenEventIds]).toEqual(['$run2']);
    const shelf = result.byAnchor.get('$run1')!;
    expect(shelf.members.map(({ record }) => [record.card.run, record.receivedAt])).toEqual([
      [runId(1), first.getTs()],
      [runId(2), edit.getTs()],
    ]);
    expect(shelf.summary).toMatchObject({
      status: 'interrupted',
      completedSteps: 3,
      costUsd: 0.5,
      costUnknown: true,
    });
  });

  it('keeps shelves on either side of a visible redacted message', () => {
    const result = plan([
      workflowEvent(1),
      workflowEvent(2),
      redact(workflowEvent(3)),
      workflowEvent(4),
      workflowEvent(5),
    ]);
    expect([...result.byAnchor.keys()]).toEqual(['$run1', '$run4']);
    expect([...result.hiddenEventIds]).toEqual(['$run2', '$run5']);
  });

  it.each([true, false])('only splits shelves at a visible Working disclosure (%s)', (show) => {
    const parent = new MatrixEvent({
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      event_id: '$working',
      content: { 'io.mindroom.scheduled_run': { outcome: 'running' } },
    });
    const result = plan([workflowEvent(1), parent, workflowEvent(2)], {
      isFoldBreak: (id: string) => show && id === '$working',
    });
    expect([...result.hiddenEventIds]).toEqual(show ? [] : ['$run2']);
  });

  it('sums known costs exactly before reporting a partial total', () => {
    const result = plan([
      workflowEvent(1, { costUsd: 0.1 }),
      workflowEvent(2, { costUsd: 0.7 }),
      workflowEvent(3, { costUsd: null }),
    ]);
    expect(result.byAnchor.get('$run1')?.summary).toMatchObject({
      costUsd: 0.8,
      costUnknown: true,
    });
  });

  it.each([
    ['sender change', workflowEvent(2, { sender: '@mindroom_second:example.test' })],
    ['non-agent sender', workflowEvent(2, { sender: VIEWER })],
    ['live run', workflowEvent(2, { status: 'starting' })],
    [
      'streaming reply with a finished workflow record',
      new MatrixEvent({
        ...workflowEvent(2).event,
        content: { ...workflowContent(2), [STREAM_STATUS_KEY]: 'streaming' },
      }),
    ],
    [
      'workflow question',
      new MatrixEvent({
        type: 'm.room.message',
        event_id: '$question',
        sender: AGENT,
        origin_server_ts: START + 2000,
        content: {
          msgtype: 'm.notice',
          body: 'Choose a sample',
          [WORKFLOW_QUESTION_CONTENT_KEY]: {
            run: runId(2),
            node: 'sample',
            question_id: 'sample-question',
            text: 'Choose a sample',
            status: 'open',
          },
        },
      }),
    ],
  ] as const)('does not group across a %s', (_label, middle) => {
    expect(plan([workflowEvent(1), middle, workflowEvent(3)]).byAnchor.size).toBe(0);
  });

  it.each([
    { pinnedIds: new Set(['$run2']) },
    { forkPrefixEventIds: new Set(['$run1']) },
    { forkStartId: '$run2' },
    { shownForkPoint: '$run2' },
    { forksByPoint: new Map([['$run2', []]]) },
    { hasThreadReplies: (id: string) => id === '$run2' },
    { readUptoAbsoluteIndex: 0, getAbsoluteIndex: (index: number) => index },
  ])('keeps both events visible at boundary %#', (options) => {
    expect(plan([workflowEvent(1), workflowEvent(2)], options).hiddenEventIds.size).toBe(0);
  });

  it('groups fork prefix receipts only within the same ancestor thread', () => {
    const events = [1, 2, 3, 4].map((index) => {
      const event = workflowEvent(index);
      Object.defineProperty(event, 'threadRootId', { value: index < 3 ? '$parent' : '$ancestor' });
      return event;
    });
    const result = plan(events, {
      forkPrefixEventIds: new Set(events.map((event) => event.getId()!)),
    });
    expect([...result.byAnchor.keys()]).toEqual(['$run1', '$run3']);
    expect([...result.hiddenEventIds]).toEqual(['$run2', '$run4']);
  });

  it('splits across midnight, but groups when no unread boundary is supplied', () => {
    const first = workflowEvent(1);
    expect(plan([first, workflowEvent(2, { ts: START + 86_400_000 })]).byAnchor.size).toBe(0);
    expect(
      plan([first, workflowEvent(2)], {
        getAbsoluteIndex: (index) => index,
      }).byAnchor.size
    ).toBe(1);
  });
});
