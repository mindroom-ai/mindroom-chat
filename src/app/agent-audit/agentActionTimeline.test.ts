import { expect, it } from 'vitest';
import { action } from './agentAudit.test.shared';
import { timelineDays } from './agentActionTimeline';
import type { AgentAction } from './agentAuditTypes';

const command = {
  ...action,
  event_id: '$request',
  thread_id: '$thread',
  timestamp: new Date(2026, 10, 3, 23, 59).toISOString(),
  tool_name: 'run_shell_command',
  summary: 'Tool call completed',
};

it.each<Partial<AgentAction>>([
  { event_id: '$other' },
  { event_id: '' },
  { thread_id: '$other' },
  { agent_name: 'Other agent' },
  { requester_user_id: '@other:example.test' },
  { room_id: '!other:example.test' },
  { tool_name: 'read_file' },
  { timestamp: new Date(2026, 10, 4, 0, 0).toISOString() },
  { status: 'failed' },
  { category: 'approval' },
  { category: 'external_write' },
  { category: 'schedule' },
  { category: 'delegation' },
  { summary: '[redacted]' },
])('does not group across a changed or non-routine record (%j)', (changes) => {
  const middle = { ...command, ...changes, action_id: 'tool:middle' };
  const last = { ...command, action_id: 'tool:last' };
  expect(timelineDays([command, middle, last], false).flatMap((day) => day.rows)).toEqual([
    [command],
    [middle],
    [last],
  ]);
});

it('groups matching calls on the same local day regardless of time between calls', () => {
  const earlier = {
    ...command,
    timestamp: new Date(2026, 10, 3, 1).toISOString(),
    action_id: 'tool:earlier',
  };
  expect(timelineDays([command, earlier], false)[0]?.rows).toEqual([[command, earlier]]);
});

it.each(['write_file', 'delete_file', 'schedule_tool_call', 'run_subagent', 'triggers_write'])(
  'keeps %s separate even when recorded as a tool call',
  (tool_name) => {
    const first = { ...command, tool_name };
    const second = { ...first, action_id: 'tool:second' };
    expect(timelineDays([first, second], false)[0]?.rows).toEqual([[first], [second]]);
  }
);
