import { DuplicateStrategy, EventTimelineSet, MatrixEvent, ThreadFilterType } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { captureAllThreadsWriteLease } from '../../event-store/cache/eventRepository';
import { createThreadListRootReader } from '../../event-store/threads/roomThreadList';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../../matrix/protocol/activeRunsContract';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import {
  MINDROOM_SCHEDULED_TASK_EVENT,
  SCHEDULED_TASK_EVENT_TYPES,
} from '../../matrix/protocol/scheduledTaskContract';
import { createCheckpointProjections } from './allThreadsProjection';
import { createAllThreadsRoomSnapshot } from './allThreadsRoomSnapshot';
import { ME, ROOM, root, saved, setup } from './test-utils/checkpointFixtures';

it('reads room metadata once per pass and rereads only the threads whose metadata changed', () => {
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
  const tag = (name: string) =>
    state(MINDROOM_THREAD_TAGS_EVENT, JSON.stringify([saved.id, name]), {
      set_by: agent,
      set_at: new Date(now).toISOString(),
    });
  const running = (ids: string[]) =>
    state(MINDROOM_ACTIVE_RUNS_EVENT, agent, {
      version: 1,
      updated_at: now,
      threads: ids.map((thread_id) => ({ thread_id })),
    });
  const jobs = (statuses: string[]) =>
    state(MINDROOM_BACKGROUND_JOBS_EVENT, agent, {
      jobs: statuses.map((status) => ({
        job_id: status,
        thread_id: saved.id,
        kind: 'tool',
        tool: 'shell',
        started_at: new Date(now).toISOString(),
        status,
      })),
    });
  room.currentState.setStateEvents([
    tag('planting'),
    running([saved.id]),
    jobs(['running', 'awaiting_approval']),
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

  // Each change names one thread, so the other rows of the room stay as they are.
  let before = partial;
  const change = (event: MatrixEvent) => {
    room.currentState.setStateEvents([event]);
    const after = pass();
    expect(after.rows[0]).not.toBe(before.rows[0]);
    expect(after.rows[1]).toBe(cold.rows[1]);
    expect(after.rows[2]).toBe(cold.rows[2]);
    before = after;
    return after.rows[0]?.entry;
  };
  expect(change(jobs(['running']))?.threadRecord.status.hasBackgroundApproval).toBe(false);
  expect(change(running([]))?.threadRecord.status.isStreaming).toBe(false);
  expect(change(tag('watering'))?.tags).toEqual(['planting', 'watering']);

  // An agent republishes its jobs far more often than a thread's own state changes.
  room.currentState.setStateEvents([jobs(['running'])]);
  pass().rows.forEach((row, i) => expect(row).toBe(before.rows[i]));

  const once = [1, 1, 1, 1, 1];
  expect({ cold: cold.scans, hit: hit.scans, partial: partial.scans }).toEqual({
    cold: once,
    hit: once,
    partial: once,
  });
});

it('rereads a retained row when its listed root appears in an existing timeline set', () => {
  const room = setup();
  const list = new EventTimelineSet(room, { timelineSupport: true });
  const sets: EventTimelineSet[] = room.threadsTimelineSets;
  sets.push(list);
  const older = list.addTimeline();
  const snapshot = createAllThreadsRoomSnapshot(
    room,
    captureAllThreadsWriteLease('projection-test', ROOM),
    new Set(),
    [saved]
  );
  const projections = createCheckpointProjections();
  const now = Date.now();
  const pass = () => projections.forRoom(snapshot, ME, now).read(saved.id, saved);
  const before = pass();
  const listed = new MatrixEvent({
    ...root().event,
    content: { msgtype: 'm.text', body: 'New root' },
  });
  list.addEventsToTimeline([listed], true, false, older);
  const after = pass();
  expect(after).not.toBe(before);
  expect(after.local?.root?.event).toBe(listed);
  expect(pass()).toBe(after);
});

it('uses the SDK-indexed timeline and its first matching root, including local echo changes', () => {
  const room = setup();
  const list = new EventTimelineSet(
    room,
    { timelineSupport: true },
    undefined,
    undefined,
    ThreadFilterType.All
  );
  const sets: EventTimelineSet[] = room.threadsTimelineSets;
  sets.push(list);
  const older = list.addTimeline();
  const event = (id: string) => new MatrixEvent({ ...root().event, event_id: id });
  const first = event('$first');
  const pending = event('$pending');
  const filler = Array.from({ length: 64 }, (_, i) => event(`$filler${i}`));
  list.addEventsToTimeline([pending, first, ...filler], false, false, older);
  // Make duplicates without moving the SDK's ID-to-timeline index.
  list.getLiveTimeline().getEvents().push(event('$first'));
  older.getEvents().push(event('$first'));
  const read = createThreadListRootReader(room);
  expect(read('$first')).toBe(list.findEventById('$first'));
  expect(read('$first')).toBe(first);
  const replacement = event('$first');
  list.addLiveEvent(replacement, {
    addToState: false,
    duplicateStrategy: DuplicateStrategy.Replace,
  });
  expect(read('$first')).toBe(replacement);
  expect(read('$pending')).toBe(pending);
  pending.replaceLocalEventId('$sent');
  expect(read('$pending')).toBeUndefined();
  expect(read('$sent')).toBeUndefined();
  list.replaceEventId('$pending', '$sent');
  expect(read('$sent')).toBe(pending);
});
