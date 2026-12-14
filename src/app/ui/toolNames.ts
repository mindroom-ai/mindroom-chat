import type { TFunction } from 'i18next';
import { revealDirectionControls } from './directional';

/** A tool job's name in plain words, under `mindroomUi.backgroundJobs.toolNames`. */
export type ToolNameKey = keyof typeof TOOL_NAME_TABLE | 'useBrowser';

/** Each name and the tools (MindRoom's own and its bundled toolkits') that it stands for. */
const TOOL_NAME_TABLE = {
  readFile: ['read_file', 'read_file_chunk'],
  writeFile: ['write_file', 'save_file'],
  editFile: ['edit_file', 'replace_file_chunk'],
  searchFiles: ['grep', 'search_content', 'search_files'],
  browseFiles: ['find_files', 'ls', 'list_files'],
  runCommand: ['run_shell_command', 'run_unsandboxed_shell_command', 'shell', 'run_shell'],
  openPage: ['read_url', 'read', 'crawl', 'scrape_webpage'],
  searchWeb: [
    'search_google',
    'search_news',
    'google_search',
    'web_search',
    'duckduckgo_search',
    'search_web',
  ],
  checkMemory: ['search_memories', 'list_memories', 'get_memory'],
  updateMemory: ['add_memory', 'update_memory'],
  deleteMemory: ['delete_memory'],
  useMessages: ['matrix_message'],
  schedule: ['schedule', 'schedule_tool_call'],
  checkSchedule: ['list_schedules'],
  updateSchedule: ['edit_schedule'],
  cancelSchedule: ['cancel_schedule'],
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

const TOOL_NAMES: ReadonlyMap<string, ToolNameKey> = new Map(
  Object.entries(TOOL_NAME_TABLE).flatMap(([key, tools]) =>
    tools.map((tool) => [tool, key as keyof typeof TOOL_NAME_TABLE] as const)
  )
);

export const toolNameKey = (tool: string): ToolNameKey | undefined =>
  TOOL_NAMES.get(tool) ?? (tool.startsWith('browser') ? 'useBrowser' : undefined);

export const readableToolIdentifier = (tool: string) =>
  revealDirectionControls(tool.replace(/_+/g, ' ').trim() || tool);

/**
 * A tool job's name in plain words, from its tool alone: its row of the table, every browser tool
 * (`browser`, `browser_control`, …) the browser, else "Use" its name in words, its direction
 * controls written out so none can reorder the phrase.
 */
export const plainToolName = (tool: string, t: TFunction): string => {
  const key = toolNameKey(tool);
  if (key) return t(`mindroomUi.backgroundJobs.toolNames.${key}`);
  return t('mindroomUi.backgroundJobs.toolNames.use', { tool: readableToolIdentifier(tool) });
};
