import { RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import {
  AGENT,
  completedWorkflowIds,
  shelfRows,
  START,
  workflowEvent,
} from '../messages/workflow-run/workflowRunEvents.test-utils';
import { planWorkflowRunShelves } from '../messages/workflow-run/workflowRunShelves';
import { planQuietUpdates } from './quietUpdateFolds';
import {
  event,
  fixture,
  inThread,
  prData,
  reply,
  ROOT,
  run,
  wake,
  wakeContent,
} from './threadActivityFolds.test-utils';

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
    const { project, rules } = fixture();
    const w1 = wake(1);
    const w2 = wake(2);
    const root = event(ROOT, 0, { msgtype: 'm.text', body: 'Root' });
    const first = run(3, '$pr1');
    const second = run(4, '$pr2');
    const rows = [root, w1, w2, wake(5)];
    const plan = (runs: MatrixEvent[], protectedId?: string) => {
      const { rows: projected, view } = project(rows, runs);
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

  it('uses the revision selected for Checked without looking up the absorbed wake again', () => {
    const workflow = workflowEvent(1);
    const { project, room, rules } = fixture({
      completedWorkflowIds: completedWorkflowIds([workflow]),
    });
    const source = wake(1);
    const audit = run(3, '$pr1');
    source.makeReplaced(
      event('$edit', 2, {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$pr1' },
        'm.new_content': wakeContent({ ...prData, number: 8 }),
      })
    );
    const { rows, view } = project([source, workflow], [audit]);
    expect(view.breaks.get('$audit3')?.audit?.runs[0]?.wake?.info.pullRequest?.number).toBe(8);

    const timelineSetFor = vi.fn(rules.timelineSetFor);
    const activity = () =>
      planQuietUpdates(rows, { ...rules, audits: view, timelineSetFor, activityOnly: true })
        .activityFolds;
    expect(activity()).toMatchObject([
      { eventIds: ['$audit3', '$run1', '$pr1'], prCount: 1, count: 2 },
    ]);
    expect(timelineSetFor).not.toHaveBeenCalled();

    source.makeReplaced(event('$pending', 4, {}, AGENT, 'm.room.encrypted'));
    expect(project([source, workflow], [audit]).rows).toContain(source);

    source.makeRedacted(event('$redact', 5, {}, AGENT, 'm.room.redaction'), room);
    expect(activity()).toEqual([]);
    expect(project([source, workflow], [audit], undefined, true).rows).toContain(source);
  });

  it('keeps six alternating PR and scheduled audits in one legacy row beside a workflow', () => {
    const workflow = workflowEvent(1);
    const { project, rules } = fixture({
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
    const { rows, view } = project([wake(1), wake(5), wake(9), workflow], audits);
    expect(rows).toEqual([audits[0], workflow]);
    expect(view.breaks.get('$audit2')?.audit?.eventIds).toEqual(
      audits.map((audit) => audit.getId())
    );
    expect(planQuietUpdates(rows, { ...rules, audits: view }).activityFolds).toEqual([]);
  });

  it('keeps a cross-day PR audit group in one legacy row beside a workflow', () => {
    const midnight = new Date(2026, 0, 16).getTime() - START;
    const workflow = workflowEvent(1, { ts: START + midnight + 3 });
    const { project, rules } = fixture({
      completedWorkflowIds: completedWorkflowIds([workflow]),
    });
    const prior = wake(midnight - 2);
    const current = wake(midnight);
    const olderAudit = run(midnight - 1, prior.getId()!);
    const newerAudit = run(midnight + 1, current.getId()!);
    const { rows, view } = project([prior, current, workflow], [olderAudit, newerAudit]);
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
  ])('folds $count PR audits and a workflow (encrypted: $encrypted)', ({ count, encrypted }) => {
    const workflow = workflowEvent(1);
    const { project, room, rules } = fixture({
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
      const { rows, view } = project(
        [...wakes, ...progress, workflow],
        audits,
        undefined,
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
      const { project, room, rules } = fixture({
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
      const { rows, view } = project(
        [wake(1), between, wake(4), workflow],
        [first, second],
        new Set(redacted ? [] : [sender])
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
      const { project, rules } = fixture({
        completedWorkflowIds: completedWorkflowIds([workflow]),
      });
      const { rows, view } = project([root, cachedWake, ...liveRows], audits);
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
    const { project, rules } = fixture();
    const liveStart = event('$reaction', 4, {}, AGENT, 'm.reaction');
    const audits = [run(3, '$pr1'), run(5, '$pr2')];
    const { rows, view, foldedRows } = project([wake(1), wake(2), liveStart], audits);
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
    const { project } = fixture();
    const failure = wake(1, { ...prData, items: [{ type: 'ci_failure' }] });
    const { rows, view } = project([failure], [run(2, '$pr1')]);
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
});
