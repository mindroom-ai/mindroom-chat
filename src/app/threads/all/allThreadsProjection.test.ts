import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { captureAllThreadsWriteLease } from '../../event-store/cache/eventRepository';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../../matrix/protocol/activeRunsContract';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import {
  MINDROOM_SCHEDULED_TASK_EVENT,
  SCHEDULED_TASK_EVENT_TYPES,
} from '../../matrix/protocol/scheduledTaskContract';
import { createCheckpointProjections } from './allThreadsProjection';
import { createAllThreadsRoomSnapshot } from './allThreadsRoomSnapshot';
import { ME, ROOM, saved, setup } from './test-utils/checkpointFixtures';

it('reads room metadata once per pass and keeps rows with unchanged schedules', () => {
  const room = setup();
  const now = Date.now();
  const agent = '@mindroom_gardener:example.org';
  let eventId = 0;
  const state = (type: string, key: string, content: Record<string, unknown>) =>
    new MatrixEvent({
      type,
      room_id: ROOM,
      state_key: key,
      event_id: `$state${++eventId}`,
      origin_server_ts: now,
      sender: agent,
      content,
    });
  const scheduleTs = now + 60_000;
  const schedule = (status: string) =>
    state(MINDROOM_SCHEDULED_TASK_EVENT, 'task', {
      status,
      thread_id: saved.id,
      execute_at: new Date(scheduleTs).toISOString(),
    });
  room.currentState.setStateEvents([
    state(MINDROOM_THREAD_TAGS_EVENT, JSON.stringify([saved.id, 'planting']), {
      set_by: agent,
      set_at: new Date(now).toISOString(),
    }),
    state(MINDROOM_ACTIVE_RUNS_EVENT, agent, {
      version: 1,
      updated_at: now,
      threads: [{ thread_id: saved.id }],
    }),
    state(MINDROOM_BACKGROUND_JOBS_EVENT, agent, {
      jobs: ['running', 'awaiting_approval'].map((status) => ({
        job_id: status,
        thread_id: saved.id,
        kind: 'tool',
        tool: 'shell',
        started_at: new Date(now).toISOString(),
        status,
      })),
    }),
    schedule('pending'),
  ]);
  const facts = [saved, { ...saved, id: '$other' }, { ...saved, id: '$untagged' }];
  const snapshot = createAllThreadsRoomSnapshot(
    room,
    captureAllThreadsWriteLease('projection-test', ROOM),
    new Set(),
    facts
  );
  const readState = vi.spyOn(room.currentState, 'getStateEvents');
  const scansOf = (type: string) =>
    readState.mock.calls.filter(([actual, key]) => actual === type && key === undefined).length;
  const projections = createCheckpointProjections();
  const pass = () => {
    readState.mockClear();
    const { read, deadline } = projections.forRoom(snapshot, ME, now);
    const rows = facts.map((fact) => read(fact.id, fact));
    const scans = [
      MINDROOM_THREAD_TAGS_EVENT,
      MINDROOM_ACTIVE_RUNS_EVENT,
      MINDROOM_BACKGROUND_JOBS_EVENT,
      ...SCHEDULED_TASK_EVENT_TYPES,
    ].map(scansOf);
    return { rows, deadline, scans };
  };

  const cold = pass();
  expect(cold.rows[0]?.entry?.tags).toEqual(['planting']);
  expect(cold.rows[0]?.entry?.threadRecord.status).toMatchObject({
    isStreaming: true,
    hasBackgroundJob: true,
    hasBackgroundApproval: true,
    scheduledTaskCount: 1,
  });
  expect(cold.deadline).toBe(scheduleTs);

  const hit = pass();
  hit.rows.forEach((row, i) => expect(row).toBe(cold.rows[i]));

  room.currentState.setStateEvents([schedule('cancelled')]);
  const partial = pass();
  expect(partial.rows[0]?.entry?.threadRecord.status.scheduledTaskCount).toBe(0);
  expect(partial.rows[1]).toBe(cold.rows[1]);
  expect(partial.rows[2]).toBe(cold.rows[2]);
  expect(partial.deadline).toBe(now + 180_001);

  const once = [1, 1, 1, 1, 1];
  expect({ cold: cold.scans, hit: hit.scans, partial: partial.scans }).toEqual({
    cold: once,
    hit: once,
    partial: once,
  });
});
