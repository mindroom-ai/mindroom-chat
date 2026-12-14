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

export const localDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

type Day = { date: number; rows: AgentAction[] };

// The feed has conversation targets, not invocation IDs. Do not fold calls
// together: a regenerated reply can share the same target as the original.
export const timelineDays = (items: AgentAction[]): Day[] => {
  const days: Day[] = [];
  for (const action of items) {
    const date = localDay(new Date(action.timestamp));
    let day = days.at(-1);
    if (day?.date !== date) {
      day = { date, rows: [] };
      days.push(day);
    }
    day.rows.push(action);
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
  changeCalendar: 'calendarCall',
};

const completedToolIds = new Map([
  ['gmail_draft', 'gmailDraft'],
  ['outlook_calendar_write', 'calendarCall'],
  ['read_url', 'readWeb'],
  ['scrape_webpage', 'readWeb'],
]);

export const actionHeadline = (action: AgentAction, t: TFunction): string => {
  const { summary, status, tool_name: tool } = action;
  const key = tool ? toolNameKey(tool) : undefined;
  const operation = tool
    ? key
      ? plainToolName(tool, t)
      : readableToolIdentifier(tool)
    : t('featureUi.agentAudit.categories.tool_call');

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
