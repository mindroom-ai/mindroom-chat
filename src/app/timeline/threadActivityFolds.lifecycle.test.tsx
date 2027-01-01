// @vitest-environment jsdom
import { useMemo } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  MatrixEvent,
  MatrixEventEvent,
  ReceiptType,
  RelationType,
  type Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import {
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../matrix/protocol/longText';
import { EXTERNAL_TRIGGER_KIND_KEY, SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  AGENT,
  completedWorkflowIds,
  ROOM,
  VIEWER,
  workflowEvent,
} from '../messages/workflow-run/workflowRunEvents.test-utils';
import { planQuietUpdates, useQuietUpdatePlanner, useQuietUpdates } from './quietUpdateFolds';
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
import { useThreadUnreadAtOpen } from './threadUnreadAtOpen';
import { useThreadSilentRuns } from './useThreadSilentRuns';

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

describe('thread activity lifecycle', () => {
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
      const { project, room, rules } = fixture({
        completedWorkflowIds: completedWorkflowIds(workflows),
      });
      const runs = [run(200, '$pr100'), run(1300, '$pr1200'), run(2300, '$pr2200')];
      const { rows: projected, view } = project(rows, runs);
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
      const { project, room, rules } = fixture();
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
      const projection = project(rows, audits);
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

  it('replans both passes as unmounted rows decrypt, change or redact', () => {
    const { mx, room, rules } = fixture();
    const first = event('$encrypted', 1, {}, AGENT, 'm.room.encrypted');
    const second = wake(2);
    const rows = [first, second, reply(5, '$pr2')];
    const activityRules = { ...rules, activityOnly: true };
    const quietRules = { ...rules, thread: true, completedWorkflowIds: undefined };
    const { result } = renderHook(() => {
      const plan = useQuietUpdatePlanner(rows, mx, room, true);
      const activity = useMemo(() => plan(activityRules), [plan]);
      const { quietFolds } = useMemo(
        () => plan({ ...quietRules, claimedActivityIds: activity.claimedActivityIds }),
        [activity, plan]
      );
      return { activityFolds: activity.activityFolds, quietFolds };
    });
    expect(result.current.activityFolds).toEqual([]);
    expect(result.current.quietFolds[0]?.eventIds).toEqual(['$pr2', '$reply5']);
    act(() => {
      first['setClearData']({ clearEvent: { type: 'm.room.message', content: wakeContent() } });
      mx.emit(MatrixEventEvent.Decrypted, first);
    });
    expect(result.current.activityFolds).toHaveLength(1);
    expect(result.current.quietFolds).toEqual([]);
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

  it.each([
    { type: 'comment', previewControl: false },
    { type: 'comment', previewControl: true },
    { type: 'ci_failure', previewControl: false },
  ])(
    'reprojects a silent audit after wake hydration ($type, preview control: $previewControl)',
    async ({ type, previewControl }) => {
      const { mx, project, room, rules } = fixture();
      vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
      const preview = withLongTextSidecarMetadata(
        {
          msgtype: 'm.file',
          url: 'mxc://example.test/audited-wake',
          body: 'Preview without PR context',
          [SOURCE_KIND_KEY]: 'reactive_trigger',
          ...(previewControl && { [CHAT_UI_ACTION_KEY]: {} }),
        },
        500
      );
      const target = event('$sidecar', 1, preview);
      const rows = [target, wake(3)];
      const audit = run(2, '$sidecar');
      room.getUnfilteredTimelineSet().addLiveEvent(audit, { addToState: false });
      const { result } = renderHook(() => {
        const runs = useThreadSilentRuns(room, ROOT);
        return useMemo(() => project(rows, runs), [runs]);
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
      const { activityFolds } = planQuietUpdates(result.current.rows, {
        ...rules,
        audits: result.current.view,
      });
      expect(activityFolds.map(({ eventIds }) => eventIds)).toEqual(
        previewControl ? [] : [['$audit2', '$pr3', '$sidecar']]
      );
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
