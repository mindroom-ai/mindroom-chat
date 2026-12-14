import i18n from 'i18next';
import { expect, it } from 'vitest';
import { action } from './agentAudit.test.shared';
import { actionHeadline, localDay, timelineDays } from './agentActionTimelineModel';

const completed = {
  ...action,
  event_id: '$request',
  thread_id: '$thread',
  timestamp: new Date(2026, 10, 3, 23, 59).toISOString(),
  summary: 'Tool call completed',
};

it.each(['read_file', 'run_shell_command', 'run_unsandboxed_shell_command', 'triggers_write'])(
  'keeps adjacent %s calls separate even when they share a reply target',
  (tool_name) => {
    const first = { ...completed, tool_name };
    const second = { ...first, action_id: 'tool:second' };
    expect(timelineDays([first, second])).toEqual([
      { date: localDay(new Date(first.timestamp)), rows: [first, second] },
    ]);
  }
);

it('keeps feed order and separates local calendar days', () => {
  const yesterday = {
    ...completed,
    timestamp: new Date(2026, 10, 2, 23, 59).toISOString(),
  };
  expect(timelineDays([completed, yesterday])).toEqual([
    { date: new Date(2026, 10, 3).getTime(), rows: [completed] },
    { date: new Date(2026, 10, 2).getTime(), rows: [yesterday] },
  ]);
});

it.each([
  ['gmail_draft', 'Saved a Gmail draft'],
  ['gmail_send', 'Submitted an email for sending'],
  ['google_calendar_write', 'Completed a calendar tool call'],
  ['google_calendar_update_event', 'Completed a calendar tool call'],
  ['outlook_calendar_write', 'Completed a calendar tool call'],
  ['outlook_calendar_read', 'Checked the calendar'],
  ['read_file', 'Read a file'],
  ['grep', 'Searched files'],
  ['read_url', 'Read web content'],
  ['read', 'Ran a tool: read'],
  ['write_file', 'Ran a tool: write file'],
  ['matrix_message', 'Ran a tool: matrix message'],
  ['thread_tags', 'Ran a tool: thread tags'],
  ['publish_report', 'Ran a tool: publish report'],
])('describes %s without interpreting arguments or results', (tool_name, headline) => {
  expect(actionHeadline({ ...completed, tool_name }, i18n.getFixedT('en'))).toBe(headline);
});
