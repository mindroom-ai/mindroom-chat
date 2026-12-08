import { MatrixEvent } from 'matrix-js-sdk';
import type { WorkflowRunStatus } from '../../matrix/protocol/workflowFrame';
import { WORKFLOW_RUN_CONTENT_KEY } from '../../matrix/protocol/workflowRunContent';

export const ROOM = '!workflows:example.test';
export const AGENT = '@mindroom_sample:example.test';
export const VIEWER = '@viewer:example.test';
export const START = new Date(2026, 0, 15, 12).getTime();
export const runId = (index: number) => `wf-${index.toString(16).padStart(32, '0')}`;

export const workflowContent = (
  index: number,
  status: WorkflowRunStatus = 'completed',
  costUsd: number | null = 0.5
) => ({
  msgtype: 'm.notice',
  body: `Example workflow ${index}`,
  [WORKFLOW_RUN_CONTENT_KEY]: {
    run: runId(index),
    status,
    attempt: 1,
    title: `Example workflow ${index}`,
    counts: {
      queued: 0,
      running: 0,
      waiting: 0,
      completed: index,
      failed: 0,
      indeterminate: 0,
      cached: 0,
    },
    usage: { input_tokens: 10, output_tokens: 2, tool_calls: 0, cost_usd: costUsd ?? undefined },
  },
});

export const workflowEvent = (
  index: number,
  options: {
    status?: WorkflowRunStatus;
    ts?: number;
    sender?: string;
    costUsd?: number | null;
    requester?: string;
  } = {}
) => {
  const content = workflowContent(index, options.status, options.costUsd);
  return new MatrixEvent({
    type: 'm.room.message',
    event_id: `$run${index}`,
    room_id: ROOM,
    sender: options.sender ?? AGENT,
    origin_server_ts: options.ts ?? START + index * 1000,
    content: {
      ...content,
      [WORKFLOW_RUN_CONTENT_KEY]: {
        ...content[WORKFLOW_RUN_CONTENT_KEY],
        requester: options.requester,
      },
    },
  });
};
