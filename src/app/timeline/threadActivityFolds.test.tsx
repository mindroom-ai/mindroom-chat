// @vitest-environment jsdom
import { useMemo } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import {
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../matrix/protocol/longText';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { EXTERNAL_TRIGGER_KIND_KEY, SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import {
  AGENT,
  completedWorkflowIds,
  ROOM,
  shelfRows,
  START,
  VIEWER,
  workflowEvent,
} from '../messages/workflow-run/workflowRunEvents.test-utils';
import { planWorkflowRunShelves } from '../messages/workflow-run/workflowRunShelves';
import { planQuietUpdates, useQuietUpdates, type QuietUpdateRules } from './quietUpdateFolds';
import { useThreadUnreadAtOpen } from './threadUnreadAtOpen';
import { projectThreadSilentRuns, useThreadSilentRuns } from './useThreadSilentRuns';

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
      'm.relates_to': { rel_type: RelationType.Reference, event_id: ROOT },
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
    completedWorkflowIds: new Set(),
    ...overrides,
  };
  return { mx, room, rules, plan: (events: MatrixEvent[]) => planQuietUpdates(events, rules) };
};
const inThread = (row: MatrixEvent) => {
  const content = row.getContent<{ 'm.relates_to'?: Record<string, unknown> }>();
  return new MatrixEvent({
    ...row.event,
    content: {
      ...content,
      'm.relates_to': {
        ...content['m.relates_to'],
        rel_type: RelationType.Thread,
        event_id: ROOT,
      },
    },
  });
};

const openingEvidence = (room: Room, ownEvents: MatrixEvent[], read?: MatrixEvent) => {
  const thread = room.createThread(
    ROOT,
    event(ROOT, 0, { msgtype: 'm.text', body: 'Root' }),
    [],
    false
  );
  if (read) {
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: ROOM,
        content: {
          [read.getId()!]: {
            [ReceiptType.Read]: { [VIEWER]: { ts: read.getTs(), thread_id: ROOT } },
          },
        },
      })
    );
  }
  const replies = getThreadReplyEventsForRoot(ownEvents, ROOT);
  const { result } = renderHook(() =>
    useThreadUnreadAtOpen({
      viewKey: ROOT,
      room,
      threadId: ROOT,
      thread,
      viewerId: VIEWER,
      tail: true,
      hasOlder: false,
      ownEvents,
      replies,
      revision: '0',
    })
  );
  expect(result.current?.covered).toBe(true);
  return result.current!;
};

afterEach(cleanup);

describe('thread activity planning', () => {
  it('uses interleaved source order, and counts distinct PRs and workflows once', () => {
    const workflow = workflowEvent(1);
    const { plan } = fixture({ completedWorkflowIds: completedWorkflowIds([workflow]) });
    const result = plan([wake(0), workflow, wake(2000, { ...prData, number: 8 })]);
    expect(result.activityFolds).toMatchObject([
      {
        eventIds: ['$pr0', '$run1', '$pr2000'],
        prCount: 2,
        count: 3,
        lastTs: START + 2000,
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
        prCount: 2,
        count: 2,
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
        prCount: 3,
        count: 3,
      },
    ]);
    expect(plan([first, second], '$audit4').activityFolds).toEqual([]);
    expect(plan([first, run(4, '$not-loaded')]).activityFolds).toEqual([]);
    expect(plan([run(4, '$not-loaded')]).claimedActivityIds.has('$audit4')).toBe(false);
  });

  it('keeps six alternating PR and scheduled audits in one legacy row beside a workflow', () => {
    const workflow = workflowEvent(1);
    const { room, rules } = fixture({
      completedWorkflowIds: completedWorkflowIds([workflow]),
    });
    const audits = [
      run(2, '$pr1'),
      run(4, '$scheduled1'),
      run(6, '$pr5'),
      run(8, '$scheduled2'),
      run(10, '$pr9'),
      run(12, '$scheduled3'),
    ];
    const { rows, view } = projectThreadSilentRuns(
      [wake(1), wake(5), wake(9), workflow],
      audits,
      ROOT,
      undefined,
      new Set(),
      room
    );
    expect(rows).toEqual([audits[0], workflow]);
    expect(view.breaks.get('$audit2')?.audit?.eventIds).toEqual(
      audits.map((audit) => audit.getId())
    );
    expect(planQuietUpdates(rows, { ...rules, audits: view }).activityFolds).toEqual([]);
  });

  it('keeps a cross-day PR audit group in one legacy row beside a workflow', () => {
    const midnight = new Date(2026, 0, 16).getTime() - START;
    const workflow = workflowEvent(1, { ts: START + midnight + 3 });
    const { room, rules } = fixture({
      completedWorkflowIds: completedWorkflowIds([workflow]),
    });
    const prior = wake(midnight - 2);
    const current = wake(midnight);
    const olderAudit = run(midnight - 1, prior.getId()!);
    const newerAudit = run(midnight + 1, current.getId()!);
    const { rows, view } = projectThreadSilentRuns(
      [prior, current, workflow],
      [olderAudit, newerAudit],
      ROOT,
      undefined,
      new Set(),
      room
    );
    expect(rows).toEqual([olderAudit, workflow]);
    expect(view.breaks.get(olderAudit.getId()!)?.audit?.eventIds).toEqual([
      olderAudit.getId(),
      newerAudit.getId(),
    ]);
    expect(planQuietUpdates(rows, { ...rules, audits: view }).activityFolds).toEqual([]);
  });

  it.each([
    { count: 1, encrypted: false },
    { count: 4, encrypted: false },
    { count: 1, encrypted: true },
    { count: 4, encrypted: true },
  ])('folds $count PR audits and a workflow (encrypted: $encrypted)', (scenario) => {
    const { count, encrypted } = scenario;
    const workflow = workflowEvent(1);
    const { room, rules } = fixture({
      completedWorkflowIds: completedWorkflowIds([workflow]),
    });
    const wakes = Array.from({ length: count }, (_, index) => inThread(wake(index * 4 + 1)));
    const progress = wakes.map((_, index) =>
      inThread(
        event(
          `$thinking${index}`,
          index * 4 + 2,
          encrypted
            ? { ciphertext: 'unreadable' }
            : { msgtype: 'm.notice', body: 'Thinking...', [STREAM_STATUS_KEY]: 'streaming' },
          AGENT,
          encrypted ? 'm.room.encrypted' : 'm.room.message'
        )
      )
    );
    const audits = wakes.map((source, index) => run(index * 4 + 3, source.getId()!));
    const plan = (showHiddenEvents = false, pinnedIds?: ReadonlySet<string>) => {
      const { rows, view } = projectThreadSilentRuns(
        [...wakes, ...progress, workflow],
        audits,
        ROOT,
        undefined,
        new Set(),
        room,
        showHiddenEvents
      );
      return planQuietUpdates(rows, {
        ...rules,
        audits: view,
        activityPinnedIds: pinnedIds,
        isSkipped: (row) => !showHiddenEvents && row.isRedacted(),
      }).activityFolds;
    };
    expect(plan()).toEqual([]);
    progress.forEach((row, index) =>
      row.makeRedacted(event(`$remove${index}`, 20, {}, AGENT, 'm.room.redaction'), room, false)
    );
    expect(plan()).toMatchObject([{ prCount: count, count: count + 1 }]);
    expect(plan(true)).toEqual([]);
    expect(plan(false, new Set([progress.at(-1)!.getId()!]))).toEqual([]);
  });

  it.each(['redacted', 'moderator deletion', 'ignored', 'rowless'])(
    'preserves the projected audit span and checks for hidden conversation (%s)',
    (kind) => {
      const workflow = workflowEvent(1);
      const { room, rules } = fixture({
        completedWorkflowIds: completedWorkflowIds([workflow]),
      });
      const participant = '@participant:example.test';
      const sender = kind === 'moderator deletion' ? AGENT : participant;
      const redacted = kind === 'redacted' || kind === 'moderator deletion';
      const between =
        kind === 'rowless'
          ? event('$between', 3, {}, sender, 'm.reaction')
          : event('$between', 3, { msgtype: 'm.text', body: 'Conversation' }, sender);
      if (redacted)
        between.makeRedacted(event('$redaction', 6, {}, participant, 'm.room.redaction'), room);
      const first = run(2, '$pr1');
      const second = run(5, '$pr4');
      const { rows, view } = projectThreadSilentRuns(
        [wake(1), between, wake(4), workflow],
        [first, second],
        ROOT,
        undefined,
        new Set(redacted ? [] : [sender]),
        room
      );
      expect(rows).toEqual([first, workflow]);
      expect(view.breaks.get('$audit2')?.audit).toMatchObject({
        eventIds: ['$audit2', '$audit5'],
        spanIds: ['$audit2', '$between', '$audit5'],
      });
      const { activityFolds } = planQuietUpdates(rows, { ...rules, audits: view });
      if (kind === 'rowless') expect(activityFolds).toMatchObject([{ prCount: 2, count: 3 }]);
      else expect(activityFolds).toEqual([]);
    }
  );

  it.each([false, true])(
    'keeps a cached PR check out of activity below a real sync gap (live wake: %s)',
    (withLiveWake) => {
      const root = event(ROOT, 0, { msgtype: 'm.text', body: 'Root' });
      const cachedWake = inThread(wake(1));
      const workflow = inThread(workflowEvent(1, { ts: START + 10 }));
      const liveRows = [workflow, ...(withLiveWake ? [inThread(wake(11))] : [])];
      const audits = [run(12, '$pr1'), ...(withLiveWake ? [run(13, '$pr11')] : [])];
      const { room, rules } = fixture({
        completedWorkflowIds: completedWorkflowIds([workflow]),
      });
      const { rows, view } = projectThreadSilentRuns(
        [root, cachedWake, ...liveRows],
        audits,
        ROOT,
        undefined,
        new Set(),
        room
      );
      expect(rows).toEqual([root, workflow, audits[0]]);
      expect(view.breaks.get('$audit12')?.audit?.eventIds).toEqual(audits.map((a) => a.getId()));
      const belowLoadOlder = {
        ...rules,
        audits: view,
        breakBefore: (row: MatrixEvent) => row === workflow,
      };
      const plan = planQuietUpdates(rows, { ...belowLoadOlder, activitySyncGap: workflow });
      expect(plan.activityFolds).toEqual([]);
      expect(plan.claimedWorkflowIds.has('$run1')).toBe(false);
      // With the ordinary root-level Load older line the same rows are eligible.
      expect(planQuietUpdates(rows, belowLoadOlder).activityFolds).toHaveLength(1);
    }
  );

  it('does not claim one Checked row when its audit span straddles the sync gap', () => {
    const { room, rules } = fixture();
    const liveStart = event('$reaction', 4, {}, AGENT, 'm.reaction');
    const audits = [run(3, '$pr1'), run(5, '$pr2')];
    const { rows, view, foldedRows } = projectThreadSilentRuns(
      [wake(1), wake(2), liveStart],
      audits,
      ROOT,
      undefined,
      new Set(),
      room
    );
    expect(rows).toEqual([audits[0]]);
    expect(view.breaks.get('$audit3')?.audit?.eventIds).toEqual(['$audit3', '$audit5']);
    const plan = planQuietUpdates(rows, {
      ...rules,
      audits: view,
      activitySyncGap: liveStart,
      breakBefore: (_row, index) => index === foldedRows.get('$reaction'),
    });
    expect(plan.activityFolds).toEqual([]);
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

  it('does not fold across a skipped message from an ignored agent', () => {
    const sender = '@mindroom_ignored:example.test';
    const ignored = event('$ignored', 2, { msgtype: 'm.text', body: 'Conversation' }, sender);
    const workflow = workflowEvent(1);
    const { mx, plan } = fixture({
      completedWorkflowIds: completedWorkflowIds([workflow]),
      isSkipped: (row) => row === ignored,
    });
    vi.spyOn(mx, 'isUserIgnored').mockImplementation((id) => id === sender);
    expect(plan([wake(1), ignored, workflow]).activityFolds).toEqual([]);
  });

  it.each([
    { pinnedIds: new Set(['$pr2']) },
    { protects: (_e: MatrixEvent, id: string) => id === '$pr2' },
    { activityUnreadBoundary: wake(2) },
    { breakBefore: (_e: MatrixEvent, index: number) => index === 1 },
  ])(
    'does not group across a pin, Find/editing target, unread divider or fork/pagination seam (%#)',
    (rules) => {
      expect(fixture(rules).plan([wake(1), wake(2)]).activityFolds).toEqual([]);
    }
  );

  it.each([false, true])(
    'uses the opening receipt boundary across projected audits (read prefix: %s)',
    (readPrefix) => {
      const workflows = [workflowEvent(1), workflowEvent(2), workflowEvent(3)];
      const rows = [
        wake(100),
        workflows[0]!,
        wake(1200),
        workflows[1]!,
        wake(2200),
        workflows[2]!,
      ].map(inThread);
      const { room, rules } = fixture({
        completedWorkflowIds: completedWorkflowIds(workflows),
      });
      const runs = [run(200, '$pr100'), run(1300, '$pr1200'), run(2300, '$pr2200')];
      const { rows: projected, view } = projectThreadSilentRuns(
        rows,
        runs,
        ROOT,
        undefined,
        new Set(),
        room
      );
      const evidence = openingEvidence(room, rows, readPrefix ? rows[1] : undefined);
      const boundary = evidence.candidates.values().next().value?.row;
      expect(boundary?.getId()).toBe(readPrefix ? '$pr1200' : '$pr100');
      expect(evidence.candidates.has('$audit1300')).toBe(false);
      const { activityFolds } = planQuietUpdates(projected, {
        ...rules,
        audits: view,
        activityUnreadBoundary: boundary,
      });
      expect(
        activityFolds.map(({ eventIds }) => eventIds.filter((id) => !id.startsWith('$pr')))
      ).toEqual(
        readPrefix
          ? [
              ['$audit200', '$run1'],
              ['$audit1300', '$run2', '$audit2300', '$run3'],
            ]
          : [['$audit200', '$run1', '$audit1300', '$run2', '$audit2300', '$run3']]
      );
    }
  );

  it.each([
    { withAudits: false, readPrefix: true },
    { withAudits: true, readPrefix: true },
    { withAudits: true, readPrefix: false },
  ])(
    'keeps ordinary quiet groups whole at opening (audits: $withAudits, read prefix: $readPrefix)',
    ({ withAudits, readPrefix }) => {
      const { room, rules } = fixture();
      const scheduled = (ts: number) =>
        event(`$scheduled${ts}`, ts, {
          msgtype: 'm.notice',
          body: 'Check the sample.',
          [SOURCE_KIND_KEY]: 'reactive_trigger',
        });
      const rows = [
        scheduled(1),
        reply(2, '$scheduled1'),
        ...(withAudits ? [scheduled(3)] : []),
        scheduled(5),
        reply(6, '$scheduled5'),
        ...(withAudits ? [scheduled(7)] : []),
        scheduled(9),
        reply(10, '$scheduled9'),
      ].map(inThread);
      const audits = withAudits ? [run(4, '$scheduled3'), run(8, '$scheduled7')] : [];
      const projection = projectThreadSilentRuns(rows, audits, ROOT, undefined, new Set(), room);
      const evidence = openingEvidence(room, rows, readPrefix ? rows[1] : undefined);
      const boundary = evidence.candidates.values().next().value?.row;
      expect(boundary?.getId()).toBe(
        !readPrefix ? '$scheduled1' : withAudits ? '$scheduled3' : '$scheduled5'
      );
      // Shelves and plugin groups may split on reply membership; quiet folds must not use it.
      const { quietFolds, activityFolds } = planQuietUpdates(projection.rows, {
        ...rules,
        ...evidence,
        activityUnreadBoundary: boundary,
        audits: projection.view,
      });
      expect(activityFolds).toEqual([]);
      expect(quietFolds).toMatchObject([
        {
          count: withAudits ? 5 : 3,
          eventIds: [
            '$scheduled1',
            '$reply2',
            ...(withAudits ? ['$audit4'] : []),
            '$scheduled5',
            '$reply6',
            ...(withAudits ? ['$audit8'] : []),
            '$scheduled9',
            '$reply10',
          ],
        },
      ]);
    }
  );

  it('keeps room pins out of the ordinary workflow shelf rules', () => {
    const workflows = [workflowEvent(1), workflowEvent(2)];
    const { plan, rules } = fixture({
      activityPinnedIds: new Set(['$run1']),
      completedWorkflowIds: completedWorkflowIds(workflows),
    });
    expect(plan([wake(1), ...workflows]).activityFolds).toEqual([]);
    const shelf = planWorkflowRunShelves(shelfRows(workflows, { pinnedIds: rules.pinnedIds }));
    expect([...shelf.byAnchor.keys()]).toEqual(['$run1']);
    expect([...shelf.hiddenEventIds]).toEqual(['$run2']);
  });

  it('keeps dates intact and requires a PR to claim any workflows', () => {
    const wf1 = workflowEvent(1);
    const wf2 = workflowEvent(2);
    const { plan } = fixture({ completedWorkflowIds: completedWorkflowIds([wf1, wf2]) });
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

  it.each(['comment', 'ci_failure'])(
    'reprojects a silent audit after wake hydration (%s)',
    async (type) => {
      const { mx, room, rules } = fixture();
      vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
      const preview = withLongTextSidecarMetadata(
        {
          msgtype: 'm.file',
          url: 'mxc://example.test/audited-wake',
          body: 'Preview without PR context',
          [SOURCE_KIND_KEY]: 'reactive_trigger',
        },
        500
      );
      const target = event('$sidecar', 1, preview);
      const rows = [target, wake(3)];
      const audit = run(2, '$sidecar');
      room.getUnfilteredTimelineSet().addLiveEvent(audit, { addToState: false });
      const { result } = renderHook(() => {
        const runs = useThreadSilentRuns(room, ROOT);
        return useMemo(
          () => projectThreadSilentRuns(rows, runs, ROOT, undefined, new Set(), room),
          [runs]
        );
      });
      await waitFor(() => expect(result.current.rows).toContain(audit));
      expect(result.current.rows).toContain(target);
      expect(result.current.view.breaks.get('$audit2')?.audit?.runs[0]?.wake).toBeUndefined();
      await act(async () => {
        const { body } = wakeContent({ ...prData, items: [{ type }] });
        await hydrateLongTextSource(
          getLongTextSource(preview)!,
          async () => JSON.stringify({ msgtype: 'm.text', body }),
          mx
        );
      });
      if (type === 'ci_failure') {
        expect(result.current.rows).toContain(target);
        expect(result.current.view.breaks.get('$audit2')?.audit?.runs[0]?.wake).toBeUndefined();
        return;
      }
      expect(result.current.rows).not.toContain(target);
      expect(result.current.view.breaks.get('$audit2')?.audit?.runs[0]?.wake?.event).toBe(target);
      expect(
        planQuietUpdates(result.current.rows, { ...rules, audits: result.current.view })
          .activityFolds[0]?.eventIds
      ).toEqual(['$audit2', '$pr3', '$sidecar']);
      act(() => {
        target.makeReplaced(
          event('$attention-edit', 4, {
            'm.relates_to': { rel_type: RelationType.Replace, event_id: '$sidecar' },
            'm.new_content': wakeContent({
              ...prData,
              items: [{ type: 'review', state: 'changes_requested' }],
            }),
          })
        );
        mx.emit(MatrixEventEvent.Replaced, target);
      });
      expect(result.current.rows).toContain(target);
      expect(result.current.view.breaks.get('$audit2')?.audit?.runs[0]?.wake).toBeUndefined();
    }
  );

  it('waits for validated long-text content before folding a PR wake', async () => {
    const { mx, rules } = fixture();
    const preview = withLongTextSidecarMetadata(
      {
        msgtype: 'm.file',
        url: 'mxc://example.test/activity',
        body: 'Preview only',
        [SOURCE_KIND_KEY]: 'external_trigger',
        [EXTERNAL_TRIGGER_KIND_KEY]: 'github_pr.update',
      },
      500
    );
    const rows = [event('$sidecar', 1, preview), wake(2)];
    const { result } = renderHook(() => useQuietUpdates(rows, mx, rules));
    expect(result.current.activityFolds).toEqual([]);
    await act(async () => {
      await hydrateLongTextSource(
        getLongTextSource(preview)!,
        async () => JSON.stringify({ msgtype: 'm.text', body: wakeContent().body }),
        mx
      );
    });
    expect(result.current.activityFolds[0]?.eventIds).toEqual(['$sidecar', '$pr2']);
  });
});
