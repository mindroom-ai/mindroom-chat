import type { TFunction } from 'i18next';
import { revealDirectionControls } from '../ui/directional';
import {
  plainToolName,
  readableToolIdentifier,
  toolNameKey,
  type ToolNameKey,
} from '../ui/toolNames';
import type { AgentAction } from './agentAuditTypes';

export const isRedactedAction = (action: AgentAction) => action.summary === '[redacted]';

// Unknown tools and dispatchers can mutate state even when recorded as ordinary tool calls.
const groupedTools = new Set<ToolNameKey>([
  'readFile',
  'searchFiles',
  'browseFiles',
  'searchWeb',
  'runCommand',
]);

const canGroup = (action: AgentAction) => {
  if (
    action.category !== 'tool_call' ||
    action.source_kind !== 'tool' ||
    action.status !== 'completed' ||
    !action.event_id ||
    !action.tool_name ||
    action.summary !== 'Tool call completed'
  )
    return false;
  const key = toolNameKey(action.tool_name);
  return key !== undefined && groupedTools.has(key);
};

const sameInvocation = (a: AgentAction, b: AgentAction) =>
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
      sameInvocation(previous[0], action)
    ) {
      previous.push(action);
    } else day.rows.push([action]);
  }
  return days;
};

const completedTools: Partial<Record<ToolNameKey, string>> = {
  runCommand: 'command',
  readFile: 'readFile',
  searchFiles: 'searchFiles',
  searchWeb: 'searchWeb',
  readEmail: 'readEmail',
  sendEmail: 'sendEmail',
  readCalendar: 'readCalendar',
  changeCalendar: 'changeCalendar',
};

const completedToolIds = new Map([
  ['gmail_draft', 'gmailDraft'],
  ['outlook_calendar_write', 'changeCalendar'],
  ['read_url', 'readWeb'],
  ['scrape_webpage', 'readWeb'],
]);

export const actionHeadline = (action: AgentAction, count: number, t: TFunction): string => {
  const { summary, status, tool_name: tool } = action;
  const key = tool ? toolNameKey(tool) : undefined;
  const operation = tool
    ? key
      ? plainToolName(tool, t)
      : readableToolIdentifier(tool)
    : t('featureUi.agentAudit.categories.tool_call');
  if (count > 1) {
    if (summary === 'Tool call completed' && key === 'runCommand')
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
