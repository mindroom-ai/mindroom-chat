import type { TFunction } from 'i18next';
import { revealDirectionControls } from '../ui/directional';
import { toolNameKey } from '../ui/toolNames';
import type { AgentAction } from './agentAuditTypes';

// Use recorded tool IDs, not display-name aliases. This is a call count, not a claim
// that a command was read-only or that it achieved its intended result.
const groupedToolIds = new Set([
  'run_shell_command',
  'read_file',
  'grep',
  'find_files',
  'ls',
  'google_search',
  'duckduckgo_search',
]);

const canGroup = (action: AgentAction) =>
  action.category === 'tool_call' &&
  action.source_kind === 'tool' &&
  action.status === 'completed' &&
  !!action.event_id &&
  !!action.tool_name &&
  groupedToolIds.has(action.tool_name) &&
  action.summary === 'Tool call completed';

// Regenerating the same request can add calls. event_id is not an execution ID.
const sameRequestAndContext = (a: AgentAction, b: AgentAction) =>
  a.event_id === b.event_id &&
  a.agent_name === b.agent_name &&
  a.room_id === b.room_id &&
  a.thread_id === b.thread_id &&
  a.requester_user_id === b.requester_user_id &&
  a.tool_name === b.tool_name;

export const localDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

type Calls = [AgentAction, ...AgentAction[]];
type Day = { date: number; rows: Calls[] };

// Work on the joined, de-duplicated pages in feed order, never across an intervening record.
export const timelineDays = (items: AgentAction[], everyCall: boolean): Day[] => {
  const days: Day[] = [];
  for (const action of items) {
    const date = localDay(new Date(action.timestamp));
    let day = days.at(-1);
    if (day?.date !== date) {
      day = { date, rows: [] };
      days.push(day);
    }
    const previous = day.rows.at(-1);
    if (
      !everyCall &&
      previous &&
      canGroup(previous[0]) &&
      canGroup(action) &&
      sameRequestAndContext(previous[0], action)
    ) {
      previous.push(action);
    } else day.rows.push([action]);
  }
  return days;
};

const AUDIT_TOOL_NAME_TABLE = {
  useScheduler: ['scheduler', 'run_scheduled_call'],
  delegate: ['delegate', 'run_subagent', 'continue_subagent', 'steer_subagent'],
  readEmail: ['gmail_read', 'outlook_mail_read', 'read_email', 'search_emails'],
  sendEmail: [
    'gmail_send',
    'gmail_send_to_self',
    'outlook_mail_send_message',
    'smtp_send_email',
    'resend_send_email',
    'aws_ses_send_email',
    'send_email',
  ],
  readCalendar: ['google_calendar_read', 'outlook_calendar_read'],
  changeCalendar: ['google_calendar_write', 'google_calendar_update_event'],
} as const;

type AuditToolNameKey = keyof typeof AUDIT_TOOL_NAME_TABLE;
const AUDIT_TOOL_NAMES: ReadonlyMap<string, AuditToolNameKey> = new Map(
  Object.entries(AUDIT_TOOL_NAME_TABLE).flatMap(([key, tools]) =>
    tools.map((tool) => [tool, key as AuditToolNameKey] as const)
  )
);

const commonToolNameKey = (tool: string) =>
  toolNameKey(tool === 'run_unsandboxed_shell_command' ? 'run_shell_command' : tool);

export const auditToolNameKey = (tool: string) =>
  AUDIT_TOOL_NAMES.get(tool) ?? commonToolNameKey(tool);

const readableToolIdentifier = (tool: string) =>
  revealDirectionControls(tool.replace(/_+/g, ' ').trim() || tool);

const toolOperation = (tool: string, t: TFunction) => {
  const auditKey = AUDIT_TOOL_NAMES.get(tool);
  if (auditKey) return t(`featureUi.agentAudit.toolNames.${auditKey}`);
  const key = commonToolNameKey(tool);
  return key ? t(`mindroomUi.backgroundJobs.toolNames.${key}`) : readableToolIdentifier(tool);
};

type CompletedVerb =
  | 'command'
  | 'readFile'
  | 'searchFiles'
  | 'searchWeb'
  | 'readEmail'
  | 'sendEmail'
  | 'readCalendar'
  | 'calendarCall'
  | 'gmailDraft'
  | 'readWeb';

type AnyToolNameKey = NonNullable<ReturnType<typeof auditToolNameKey>>;

const completedTools: Partial<Record<AnyToolNameKey, CompletedVerb>> = {
  runCommand: 'command',
  readFile: 'readFile',
  searchFiles: 'searchFiles',
  searchWeb: 'searchWeb',
  readEmail: 'readEmail',
  sendEmail: 'sendEmail',
  readCalendar: 'readCalendar',
  changeCalendar: 'calendarCall',
};

const completedToolIds = new Map<string, CompletedVerb>([
  ['gmail_draft', 'gmailDraft'],
  ['outlook_calendar_write', 'calendarCall'],
  ['read_url', 'readWeb'],
  ['scrape_webpage', 'readWeb'],
]);

export const actionHeadline = (action: AgentAction, count: number, t: TFunction): string => {
  const { summary, status, tool_name: tool } = action;
  const key = tool ? auditToolNameKey(tool) : undefined;
  const operation = tool ? toolOperation(tool, t) : t('featureUi.agentAudit.categories.tool_call');
  if (count > 1) {
    if (summary === 'Tool call completed' && tool === 'run_shell_command')
      return t('featureUi.agentAudit.timeline.commands', { count });
    return t('featureUi.agentAudit.timeline.calls', {
      count,
      operation:
        summary === 'Tool call completed' && key === 'readFile'
          ? t('featureUi.agentAudit.timeline.readFiles')
          : actionHeadline(action, 1, t),
    });
  }

  switch (summary) {
    case '[redacted]':
      return t('featureUi.agentAudit.timeline.redacted');
    case 'Tool approval requested':
      return key === 'sendEmail'
        ? t('featureUi.agentAudit.timeline.requestedEmail')
        : t('featureUi.agentAudit.timeline.requested', { operation });
    case 'Tool approval decided':
    case 'Tool approval expired':
      if (status === 'approved' || status === 'denied' || status === 'expired')
        return t(`featureUi.agentAudit.timeline.${status}`, { operation });
      return revealDirectionControls(summary);
    case 'Scheduled task delivery':
      return status === 'completed'
        ? t('featureUi.agentAudit.timeline.delivered')
        : t('featureUi.agentAudit.timeline.deliveryFailed');
    case 'Automation run':
      return t('featureUi.agentAudit.timeline.automation');
    case 'Delegated agent run':
      return t('featureUi.agentAudit.timeline.delegated');
    case 'Tool call completed': {
      if (!tool || status !== 'completed') return revealDirectionControls(summary);
      const verb = completedToolIds.get(tool) ?? (key && completedTools[key]);
      return verb
        ? t(`featureUi.agentAudit.timeline.${verb}`)
        : t('featureUi.agentAudit.timeline.completed', { operation: readableToolIdentifier(tool) });
    }
    case 'Tool call failed':
      return key === 'changeCalendar'
        ? t('featureUi.agentAudit.timeline.calendarFailed')
        : t('featureUi.agentAudit.timeline.failed', { operation });
    default:
      return revealDirectionControls(summary);
  }
};
