import i18n from 'i18next';
import { expect, it } from 'vitest';
import { action } from './agentAudit.test.shared';
import { actionHeadline, timelineDays } from './agentActionTimelineModel';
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
  { event_id: null },
  { thread_id: '$other' },
  { agent_name: 'Other agent' },
  { requester_user_id: '@other:example.test' },
  { room_id: '!other:example.test' },
  { tool_name: 'read_file' },
  { timestamp: new Date(2026, 10, 4, 0, 0).toISOString() },
  { status: 'failed' },
  { source_kind: 'approval' },
  { category: 'approval' },
  { category: 'external_write' },
  { category: 'schedule' },
  { category: 'delegation' },
  { summary: '[redacted]' },
  { summary: 'Opened the supply checklist' },
])('does not group across a changed or non-routine record (%j)', (changes) => {
  const middle = { ...command, ...changes, action_id: 'tool:middle' };
  const last = { ...command, action_id: 'tool:last' };
  expect(timelineDays([command, middle, last], false).flatMap((day) => day.rows)).toEqual([
    [command],
    [middle],
    [last],
  ]);
});

it.each([
  'run_shell_command',
  'read_file',
  'grep',
  'find_files',
  'ls',
  'google_search',
  'duckduckgo_search',
])('groups matching %s calls for the same request even hours apart', (tool_name) => {
  const first = { ...command, tool_name };
  const earlier = {
    ...first,
    timestamp: new Date(2026, 10, 3, 1).toISOString(),
    action_id: 'tool:earlier',
  };
  expect(timelineDays([first, earlier], false)[0]?.rows).toEqual([[first, earlier]]);
  expect(timelineDays([first, earlier], true)[0]?.rows).toEqual([[first], [earlier]]);
});

it.each<Partial<AgentAction>>([
  { tool_name: 'write_file' },
  { tool_name: 'delete_file' },
  { tool_name: 'schedule_tool_call' },
  { tool_name: 'run_subagent' },
  { tool_name: 'triggers_write' },
  { tool_name: 'matrix_message' },
  { tool_name: 'browser_control' },
  { tool_name: 'run_unsandboxed_shell_command' },
  { tool_name: 'run_shell' },
  { tool_name: 'shell' },
  { tool_name: 'search_web' },
  { event_id: null },
  { tool_name: 'publish_report' },
  { summary: 'Checked the supply list' },
])('keeps non-routine or custom rows separate (%j)', (changes) => {
  const first = { ...command, ...changes };
  const second = { ...first, action_id: 'tool:second' };
  expect(timelineDays([first, second], false)[0]?.rows).toEqual([[first], [second]]);
});

it.each([
  ['gmail_draft', 1, 'Saved a Gmail draft'],
  ['gmail_send', 1, 'Submitted an email for sending'],
  ['google_calendar_write', 1, 'Completed a calendar tool call'],
  ['google_calendar_update_event', 1, 'Completed a calendar tool call'],
  ['outlook_calendar_write', 1, 'Completed a calendar tool call'],
  ['outlook_calendar_read', 1, 'Checked the calendar'],
  ['read_file', 2, 'Read files (2 calls)'],
  ['grep', 2, 'Searched files (2 calls)'],
  ['run_shell_command', 1, 'Ran a command'],
  ['run_shell_command', 6, 'Ran 6 commands'],
  ['run_unsandboxed_shell_command', 1, 'Ran a command outside the sandbox'],
  ['read_url', 1, 'Read web content'],
  ['read', 1, 'Ran a tool: read'],
  ['write_file', 1, 'Ran a tool: write_file'],
  ['matrix_message', 1, 'Ran a tool: matrix_message'],
  ['thread_tags', 1, 'Ran a tool: thread_tags'],
  ['publish_report', 1, 'Ran a tool: publish_report'],
  ['github_write_issues', 1, 'Ran a tool: github_write_issues'],
  ['read_\u202E_report', 1, 'Ran a tool: read_<U+202E>_report'],
])('describes %s without interpreting arguments or results', (tool_name, count, headline) => {
  expect(actionHeadline({ ...command, tool_name }, count, i18n.getFixedT('en'))).toBe(headline);
});

it.each([
  ['running', 'Tool approval requested', 'Asked for approval'],
  ['approved', 'Tool approval decided', 'Approval granted'],
  ['denied', 'Tool approval decided', 'Approval denied'],
  ['expired', 'Tool approval expired', 'Approval expired'],
  ['failed', 'Tool call failed', 'Tool failed'],
] as const)('keeps exact tool IDs in %s fallback headlines', (status, summary, prefix) => {
  const t = i18n.getFixedT('en');
  for (const tool_name of ['github_write_issues', 'run_unsandboxed_shell_command']) {
    expect(actionHeadline({ ...command, tool_name, status, summary }, 1, t)).toBe(
      `${prefix}: ${tool_name}`
    );
  }
});
