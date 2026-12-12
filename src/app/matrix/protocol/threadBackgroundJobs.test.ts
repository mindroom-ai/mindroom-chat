import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import {
  classifyThreadWorkflow,
  type ThreadWorkflowStatus,
} from '../../event-store/threads/threadWorkflow';
import { indexThreadBackgroundJobs } from './threadBackgroundJobs';
import { selectBackgroundJobs, type BackgroundJob } from './backgroundJobsContract';

const job = (threadId: string | null, status: string): BackgroundJob => ({
  jobId: status,
  threadId,
  status,
  agentId: '@mindroom_agent:example.org',
  kind: 'tool',
  tool: 'shell',
  startedAt: '2026-11-15T00:00:00Z',
});
it('joins by root only, ignores room-wide jobs, and retains approval alongside work', () => {
  expect(
    indexThreadBackgroundJobs([
      job(null, 'running'),
      job('$active', 'running'),
      job('$active', 'awaiting_approval'),
      job('$queued', 'queued'),
    ])
  ).toEqual(
    new Map([
      ['$active', { hasBackgroundJob: true, hasBackgroundApproval: true }],
      ['$queued', { hasBackgroundJob: true, hasBackgroundApproval: false }],
    ])
  );
});

it.each<{
  name: string;
  status?: string;
  work?: boolean;
  thread?: Partial<ThreadWorkflowStatus>;
  flags: [work: boolean, approval: boolean];
  bucket: string;
}>([
  { name: 'service only', flags: [false, false], bucket: 'needsYou' },
  {
    name: 'stopping service',
    status: 'cancel_requested',
    flags: [false, false],
    bucket: 'needsYou',
  },
  { name: 'with work', work: true, flags: [true, false], bucket: 'working' },
  {
    name: 'waiting for approval',
    status: 'awaiting_approval',
    flags: [false, true],
    bucket: 'needsYou',
  },
  {
    name: 'with streaming',
    thread: { isStreaming: true },
    flags: [false, false],
    bucket: 'working',
  },
  { name: 'snoozed', thread: { snoozedUntilTs: 2000 }, flags: [false, false], bucket: 'later' },
  { name: 'resolved', thread: { isResolved: true }, flags: [false, false], bucket: 'done' },
])('projects published service jobs: $name', ({ work, status, thread, flags, bucket }) => {
  const rawJob = {
    job_id: 'service',
    thread_id: '$root',
    status: status ?? 'running',
    kind: 'tool',
    tool: 'shell',
    started_at: '2026-11-15T00:00:00Z',
  };
  const event = new MatrixEvent({
    state_key: '@mindroom_agent:example.org',
    content: {
      jobs: [{ ...rawJob, service: true }, ...(work ? [{ ...rawJob, job_id: 'work' }] : [])],
    },
  });
  const { jobs, passiveTotal, activeTotal } = selectBackgroundJobs([event]);
  expect(passiveTotal).toBe(status === 'awaiting_approval' ? 0 : 1);
  expect(activeTotal).toBe(work || status === 'awaiting_approval' ? 1 : 0);
  const projected = indexThreadBackgroundJobs(jobs).get('$root');
  expect(projected).toEqual({ hasBackgroundJob: flags[0], hasBackgroundApproval: flags[1] });
  expect(
    classifyThreadWorkflow(
      { isResolved: false, isStreaming: false, scheduledTaskCount: 0, ...projected, ...thread },
      1000
    )
  ).toBe(bucket);
});

it('reuses the room join until trusted state or agent membership changes', async () => {
  const { roomThreadBackgroundJobs } = await import('./threadBackgroundJobs');
  const agent = '@mindroom_agent:example.org';
  let membership = 'join';
  const event = (status: string, sender = agent) =>
    new MatrixEvent({
      type: 'io.mindroom.background_jobs',
      state_key: agent,
      sender,
      content: {
        jobs: [
          {
            job_id: 'job',
            thread_id: '$root',
            status,
            kind: 'tool',
            tool: 'shell',
            started_at: '2026-11-15T00:00:00Z',
          },
        ],
      },
    });
  let events = [event('running')];
  const room = {
    myUserId: '@reader:example.org',
    currentState: { getStateEvents: () => events },
    getMember: () => ({ membership }),
  } as unknown as import('matrix-js-sdk').Room;
  const first = roomThreadBackgroundJobs(room);
  expect(first.get('$root')?.hasBackgroundJob).toBe(true);
  expect(roomThreadBackgroundJobs(room)).toBe(first);
  events = [event('awaiting_approval')];
  expect(roomThreadBackgroundJobs(room).get('$root')).toEqual({
    hasBackgroundApproval: true,
    hasBackgroundJob: false,
  });
  events = [
    new MatrixEvent({
      type: 'io.mindroom.background_jobs',
      state_key: agent,
      sender: agent,
      content: { jobs: [] },
    }),
  ];
  expect(roomThreadBackgroundJobs(room).size).toBe(0);
  events = [event('running')];
  membership = 'leave';
  expect(roomThreadBackgroundJobs(room).size).toBe(0);
  membership = 'join';
  events = [event('running', '@impostor:example.org')];
  expect(roomThreadBackgroundJobs(room).size).toBe(0);
});

it('indexes discovered custom-agent jobs only while the sender is joined and trusted', async () => {
  const { MatrixEvent } = await import('matrix-js-sdk');
  const { setKnownMindroomAgents } = await import('./agentTrustStore');
  const { roomThreadBackgroundJobs } = await import('./threadBackgroundJobs');
  const viewer = '@reader:example.org';
  const sender = '@builder:example.org';
  const event = new MatrixEvent({
    type: 'io.mindroom.background_jobs',
    state_key: sender,
    sender,
    content: {
      jobs: [
        {
          job_id: 'job',
          kind: 'tool',
          tool: 'shell',
          status: 'awaiting_approval',
          thread_id: '$root',
          started_at: '2026-11-15T00:00:00Z',
        },
      ],
    },
  });
  let membership = 'join';
  const room = {
    myUserId: viewer,
    currentState: { getStateEvents: () => [event] },
    getMember: () => ({ membership }),
  } as unknown as import('matrix-js-sdk').Room;
  try {
    expect(roomThreadBackgroundJobs(room).size).toBe(0);
    setKnownMindroomAgents(viewer, new Set([sender]));
    expect(roomThreadBackgroundJobs(room).get('$root')?.hasBackgroundApproval).toBe(true);
    membership = 'leave';
    expect(roomThreadBackgroundJobs(room).size).toBe(0);
    membership = 'join';
    setKnownMindroomAgents(viewer, new Set());
    expect(roomThreadBackgroundJobs(room).size).toBe(0);
  } finally {
    setKnownMindroomAgents(viewer, new Set());
  }
});
