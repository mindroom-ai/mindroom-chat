// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  createControlledRoomTimelineHarness,
  makeEvent,
  makeRoom,
  makeThread,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';
import { projectThreadSilentRuns } from '../useThreadSilentRuns';

// Exercise the real scroll restore without the unrelated receipt polling that can outlive jsdom.
vi.mock('../timelineReadReceiptController', () => {
  const handleMarkAsRead = vi.fn();
  return { useTimelineReadReceiptController: () => ({ handleMarkAsRead }) };
});

importBeforeTests(() => import('../RoomTimeline'));
afterEach(cleanup);

it.each(['delayed', 'ready'] as const)(
  'lands at the saved offset with %s quiet audit history',
  async (history) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const rootId = '$root';
    const root = makeEvent(rootId, { ts: 1, isThreadRoot: true });
    const sender = '@mindroom_scout:example.org';
    const relation = { rel_type: 'm.thread', event_id: rootId };
    const reply = (id: string, ts: number, content: Record<string, unknown>) =>
      makeEvent(id, {
        ts,
        sender,
        threadRootId: rootId,
        relation,
        content: { msgtype: 'm.text', 'm.relates_to': relation, ...content },
      });
    const schedule = (id: string, ts: number) =>
      reply(id, ts, {
        body: `Check ${id}`,
        'com.mindroom.source_kind': 'scheduled',
        'io.mindroom.scheduled_task_id': `task-${id}`,
      });
    const replies = [
      schedule('$first', 10),
      schedule('$saved', 20),
      reply('$between', 30, { body: 'Other reply' }),
    ];
    const audit = makeEvent('$audit', {
      ts: 40,
      sender,
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      content: {
        'm.relates_to': { rel_type: 'm.reference', event_id: rootId },
        'io.mindroom.silent_scheduled': true,
        'io.mindroom.scheduled_run': {
          version: 1,
          task_id: 'task-$saved',
          trigger_event_id: '$saved',
          agent_name: 'scout',
          outcome: 'no_report',
          started_at_ms: 20,
          ended_at_ms: 40,
        },
      },
    });
    const room = Object.assign(
      makeRoom({ liveEvents: [root], threads: [makeThread(rootId, root, replies)] }),
      { myUserId: '@alice:example.org' }
    );
    const events = [root, ...replies];
    const audits = history === 'ready' ? [audit] : [];
    threadRenderStateMock.ownThreadEvents = events;
    threadRenderStateMock.projectQuiet = ({ room: model, keepIds }) => {
      const projection = projectThreadSilentRuns(
        events as never,
        audits as never,
        rootId,
        undefined,
        new Set(),
        model,
        false,
        0,
        keepIds
      );
      const indexes = new Map(projection.foldedRows);
      projection.rows.forEach((row, index) => indexes.set(row.getId()!, index));
      return {
        threadEvents: projection.rows,
        quietProjection: projection,
        threadEventIndexMap: indexes,
        threadEventIndexMapRef: { current: indexes },
      };
    };

    const target =
      history === 'ready' ? '[data-quiet-fold-id="$audit"]' : '[data-message-id="$saved"]';
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return this.matches(target) ? new DOMRect(0, 140, 320, 80) : new DOMRect(0, 0, 320, 400);
      });
    const scrollBy = vi.fn();
    const prior = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollBy');
    Object.defineProperty(HTMLElement.prototype, 'scrollBy', {
      configurable: true,
      value: scrollBy,
    });
    onTestFinished(() => {
      bounds.mockRestore();
      if (prior) Object.defineProperty(HTMLElement.prototype, 'scrollBy', prior);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollBy');
    });
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const memory = { place: { eventId: '$saved', offset: -18, preserveFold: true } };
    const tree = () =>
      createElement(Harness, {
        room,
        threadId: rootId,
        extraProps: { threadReadingMemory: memory },
      });
    const { container, rerender } = render(tree());
    await waitFor(() => expect(scrollBy).toHaveBeenCalledWith({ top: 158, behavior: 'instant' }), {
      onTimeout: (error) => error,
    });
    expect(container.querySelector(target)).not.toBeNull();

    if (history === 'delayed') {
      audits.push(audit);
      rerender(tree());
      expect(container.querySelector('[data-quiet-fold-id="$audit"]')).not.toBeNull();
    }
    expect(container.querySelector('[data-message-id="$saved"]')).toBeNull();
  }
);
