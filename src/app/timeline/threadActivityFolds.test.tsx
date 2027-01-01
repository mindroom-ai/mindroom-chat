// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createClient, MatrixEvent, MatrixEventEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import {
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../matrix/protocol/longText';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { parseWorkflowRunCard } from '../matrix/protocol/workflowRunContent';
import {
  AGENT,
  ROOM,
  START,
  VIEWER,
  workflowEvent,
} from '../messages/workflow-run/workflowRunEvents.test-utils';
import { planQuietUpdates, useQuietUpdates, type QuietUpdateRules } from './quietUpdateFolds';
import { projectThreadSilentRuns } from './useThreadSilentRuns';

const ROOT = '$root';
const event = (
  id: string,
  ts: number,
  content: Record<string, unknown>,
  sender = AGENT,
  type = 'm.room.message'
) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender,
    origin_server_ts: START + ts,
    type,
    content,
  });
const prData = { repo: 'sample/widgets', number: 7, items: [{ type: 'comment' }] };
const wakeContent = (data: unknown = prData) => ({
  msgtype: 'm.text',
  body: `Check the update.\n<untrusted_event_data>\n${JSON.stringify({ source_type: 'github_pr', data })}\n</untrusted_event_data>`,
  [SOURCE_KIND_KEY]: 'reactive_trigger',
});
const wake = (ts: number, data?: unknown, sender?: string) =>
  event(`$pr${ts}`, ts, wakeContent(data), sender);
const reply = (ts: number, target?: string) =>
  event(`$reply${ts}`, ts, {
    msgtype: 'm.text',
    body: 'NO_REPLY',
    [STREAM_STATUS_KEY]: 'completed',
    'm.relates_to': target ? { 'io.mindroom.in_reply_to': { event_id: target } } : undefined,
  });
const run = (ts: number, trigger: string) =>
  event(
    `$audit${ts}`,
    ts,
    {
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'example',
        agent_name: 'sample',
        trigger_event_id: trigger,
        description: 'Check sample/widgets#7',
        outcome: 'no_report',
        started_at_ms: START,
        ended_at_ms: START + ts,
      },
    },
    AGENT,
    SILENT_SCHEDULE_RUN_EVENT_TYPE
  );
const fixture = (overrides?: Partial<QuietUpdateRules>) => {
  trustAgentsOfViewer(VIEWER);
  const mx = createClient({ baseUrl: 'https://example.test', userId: VIEWER });
  const room = new Room(ROOM, mx, VIEWER);
  mx.store.storeRoom(room);
  const rules: QuietUpdateRules = {
    room,
    timelineSetFor: () => room.getUnfilteredTimelineSet(),
    isSkipped: () => false,
    protects: () => false,
    completedWorkflows: new Map(),
    ...overrides,
  };
  return { mx, room, rules, plan: (events: MatrixEvent[]) => planQuietUpdates(events, rules) };
};
const completed = (...events: MatrixEvent[]) =>
  new Map(
    events.map((ev) => [
      ev.getId()!,
      {
        event: ev,
        eventId: ev.getId()!,
        record: {
          sender: AGENT,
          card: parseWorkflowRunCard(ev.getContent())!,
          receivedAt: ev.getTs(),
          threadId: ROOT,
        },
      },
    ])
  );

afterEach(cleanup);

describe('thread activity planning', () => {
  it('uses interleaved source order, and counts distinct PRs and workflows once', () => {
    const workflow = workflowEvent(1);
    const { plan } = fixture({ completedWorkflows: completed(workflow) });
    const result = plan([wake(0), workflow, wake(2000, { ...prData, number: 8 })]);
    expect(result.activityFolds).toMatchObject([
      {
        eventIds: ['$pr0', '$run1', '$pr2000'],
        activity: {
          prCount: 2,
          workflowCount: 1,
          firstTs: START,
          lastTs: START + 2000,
          items: [{ kind: 'pr' }, { kind: 'workflow' }, { kind: 'pr' }],
        },
      },
    ]);
    expect([...result.claimedWorkflowIds]).toEqual(['$run1']);
  });

  it('counts a wake and its explicit quiet reply once without joining neighboring legacy quiet folds', () => {
    const { plan } = fixture();
    expect(plan([wake(1), reply(2, '$pr1')]).activityFolds).toEqual([]);
    const result = plan([reply(0), wake(1), reply(2, '$pr1'), wake(3), reply(4)]);
    expect(result.activityFolds).toMatchObject([
      {
        eventIds: ['$pr1', '$reply2', '$pr3'],
        activity: {
          prCount: 2,
          workflowCount: 0,
          items: [{ reply: { event: expect.any(MatrixEvent) } }, { kind: 'pr' }],
        },
      },
    ]);
    expect(result.quietFolds.map(({ eventIds }) => eventIds)).toEqual([['$reply0'], ['$reply4']]);
    expect(plan([wake(1), reply(2), wake(3)]).activityFolds).toEqual([]);
  });

  it('counts each projected PR audit once; rejects mixed and silent-only audits', () => {
    const { room, rules } = fixture();
    const w1 = wake(1);
    const w2 = wake(2);
    const root = event(ROOT, 0, { msgtype: 'm.text', body: 'Root' });
    const first = run(3, '$pr1');
    const second = run(4, '$pr2');
    const rows = [root, w1, w2, wake(5)];
    const plan = (runs: MatrixEvent[], protectedId?: string) => {
      const { rows: projected, view } = projectThreadSilentRuns(
        rows,
        runs,
        ROOT,
        undefined,
        new Set(),
        room
      );
      return planQuietUpdates(projected, {
        ...rules,
        audits: view,
        protects: (_e, id) => id === protectedId,
      });
    };
    expect(plan([first, second]).activityFolds).toMatchObject([
      {
        eventIds: ['$audit3', '$audit4', '$pr5', '$pr1', '$pr2'],
        activity: { prCount: 3, items: [{ id: '$audit3' }, { id: '$audit4' }, { id: '$pr5' }] },
      },
    ]);
    expect(plan([first, second], '$audit4').activityFolds).toEqual([]);
    expect(plan([first, run(4, '$not-loaded')]).activityFolds).toEqual([]);
    expect(plan([run(4, '$not-loaded')]).claimedActivityIds.has('$audit4')).toBe(false);
  });

  it('does not absorb an attention-needed wake into a legacy audit', () => {
    const { room } = fixture();
    const failure = wake(1, { ...prData, items: [{ type: 'ci_failure' }] });
    const { rows, view } = projectThreadSilentRuns(
      [failure],
      [run(2, '$pr1')],
      ROOT,
      undefined,
      new Set(),
      room
    );
    expect(rows[0]).toBe(failure);
    expect(view.breaks.get('$audit2')?.audit?.runs[0]?.wake).toBeUndefined();
  });

  it.each([
    wake(2, { ...prData, items: [{ type: 'ci_failure' }] }),
    wake(2, { ...prData, items: [{ type: 'review', state: 'changes_requested' }] }),
    wake(2, JSON.stringify(prData)),
    wake(2, prData, '@person:example.test'),
    event('$encrypted', 2, {}, AGENT, 'm.room.encrypted'),
    event('$question', 2, { msgtype: 'm.text', body: 'What should I do?' }),
  ])('leaves both sides of a visible barrier standalone ($event.event_id)', (boundary) => {
    const { plan } = fixture();
    const { activityFolds, quietFolds } = plan([
      wake(1),
      boundary,
      reply(3, boundary.getId()),
      wake(4),
    ]);
    expect(activityFolds).toEqual([]);
    expect(quietFolds.map(({ eventIds }) => eventIds)).toEqual([['$reply3']]);
  });

  it.each([
    { pinnedIds: new Set(['$pr2']) },
    { protects: (_e: MatrixEvent, id: string) => id === '$pr2' },
    { splitGroupBefore: (_from: string, to: string) => to === '$pr2' },
    { breakBefore: (_e: MatrixEvent, index: number) => index === 1 },
  ])(
    'does not group across a pin, Find/editing target, unread divider or fork/pagination seam (%#)',
    (rules) => {
      expect(fixture(rules).plan([wake(1), wake(2)]).activityFolds).toEqual([]);
    }
  );

  it('keeps dates intact and requires a PR to claim any workflows', () => {
    const wf1 = workflowEvent(1);
    const wf2 = workflowEvent(2);
    const { plan } = fixture({ completedWorkflows: completed(wf1, wf2) });
    expect(plan([wf1, wf2]).claimedActivityIds.size).toBe(0);
    expect(plan([wake(1), wake(86_400_001)]).activityFolds).toEqual([]);
  });

  it('replans on late decryption, edits and redaction while the row is unmounted', () => {
    const { mx, room, rules } = fixture();
    const first = event('$encrypted', 1, {}, AGENT, 'm.room.encrypted');
    const second = wake(2);
    const rows = [first, second];
    const { result } = renderHook(() => useQuietUpdates(rows, mx, rules));
    expect(result.current.activityFolds).toEqual([]);
    act(() => {
      first['setClearData']({ clearEvent: { type: 'm.room.message', content: wakeContent() } });
      mx.emit(MatrixEventEvent.Decrypted, first);
    });
    expect(result.current.activityFolds).toHaveLength(1);
    act(() => {
      second.makeReplaced(
        event('$edit', 3, {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$pr2' },
          'm.new_content': wakeContent({ ...prData, items: [{ type: 'ci_failure' }] }),
        })
      );
      mx.emit(MatrixEventEvent.Replaced, second);
    });
    expect(result.current.activityFolds).toEqual([]);
    act(() => {
      second.makeReplaced(undefined);
      mx.emit(MatrixEventEvent.Replaced, second);
    });
    expect(result.current.activityFolds).toHaveLength(1);
    act(() => {
      const removal = event('$remove', 4, {}, AGENT, 'm.room.redaction');
      second.makeRedacted(removal, room);
      room.emit(RoomEvent.Redaction, removal, room);
    });
    expect(result.current.activityFolds).toEqual([]);
  });

  it('waits for validated long-text content before folding a PR wake', async () => {
    const { mx, rules } = fixture();
    const preview = withLongTextSidecarMetadata(
      {
        ...wakeContent(),
        msgtype: 'm.file',
        url: 'mxc://example.test/activity',
        body: 'Preview only',
      },
      500
    );
    const rows = [event('$sidecar', 1, preview), wake(2)];
    const { result } = renderHook(() => useQuietUpdates(rows, mx, rules));
    expect(result.current.activityFolds).toEqual([]);
    await act(async () => {
      await hydrateLongTextSource(
        getLongTextSource(preview)!,
        async () => JSON.stringify(wakeContent()),
        mx
      );
    });
    expect(result.current.activityFolds[0]?.eventIds).toEqual(['$sidecar', '$pr2']);
  });
});
