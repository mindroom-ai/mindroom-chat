import type { TFunction } from 'i18next';

export type AgentCommandItem = {
  name: string;
  syntax: string;
  description: string;
  builtin: boolean;
  aliases?: readonly string[];
};

// Frozen fallback for rooms without a command catalog (including older MindRoom deployments).
export const LEGACY_MINDROOM_COMMANDS: readonly AgentCommandItem[] = [
  {
    name: 'help',
    builtin: true,
    syntax: '/help [topic]',
    description: 'Get help about available capabilities or a specific topic.',
  },
  {
    name: 'reload-plugins',
    builtin: true,
    syntax: '/reload-plugins',
    description: 'Reload configured plugins (admin only).',
  },
  {
    name: 'schedule',
    builtin: true,
    syntax: '/schedule <task>',
    description: 'Schedule a task for later execution.',
  },
  {
    name: 'list_schedules',
    aliases: ['listschedule', 'inspectschedules', 'inspectschedule'],
    builtin: true,
    syntax: '/list_schedules',
    description: 'List all scheduled tasks.',
  },
  {
    name: 'cancel_schedule',
    builtin: true,
    syntax: '/cancel_schedule <id|all>',
    description: 'Cancel one schedule by id or all schedules.',
  },
  {
    name: 'edit_schedule',
    builtin: true,
    syntax: '/edit_schedule <id> <task>',
    description: 'Update an existing schedule task.',
  },
  {
    name: 'jobs',
    builtin: true,
    syntax: '/jobs',
    description: 'List the background jobs running here.',
  },
  {
    name: 'cancel_job',
    builtin: true,
    syntax: '/cancel_job <id|all>',
    description: 'Cancel one background job by id or all of them here.',
  },
  {
    name: 'config',
    builtin: true,
    syntax: '/config <operation>',
    description: 'Manage MindRoom configuration (admin only).',
  },
  {
    name: 'desktop',
    builtin: true,
    syntax: '/desktop [setup|status|confirm|rotate|disconnect]',
    description: 'Manage your Desktop target.',
  },
  {
    name: 'mode',
    builtin: true,
    syntax: '/mode <agent> minimal|standard|show|reset',
    description: 'Switch one agent between standard tools and a Bash-only interface.',
  },
  {
    name: 'compact',
    builtin: true,
    syntax: '/compact [agent_or_team]',
    description: "Compact the agents' context before their next reply in this conversation.",
  },
  {
    name: 'model',
    builtin: true,
    syntax: '/model [name|list|reset]',
    description: 'Show or switch the model used in the current thread.',
  },
  {
    name: 'room_model',
    builtin: true,
    syntax: '/room_model [name|list|reset]',
    description: 'Show the room model default or switch it (set/reset require a room admin).',
  },
  {
    name: 'thread_mode',
    builtin: true,
    syntax: '/thread_mode [room|thread|reset|show]',
    description: 'Show or switch the thread mode used in the current room (room admin only).',
  },
  {
    name: 'reply_mode',
    builtin: true,
    syntax: '/reply_mode [auto|mentions|reset|show]',
    description:
      'Show or switch whether agents need a mention to start a conversation here (set/reset require a room admin).',
  },
  {
    name: 'auto_approve',
    builtin: true,
    syntax: '/auto_approve [<minutes>|<hours>h|off]',
    description:
      'Run your tool calls in this thread without approval for a while, or show or end that window.',
  },
  {
    name: 'encrypt',
    builtin: true,
    syntax: '/encrypt [confirm]',
    description: 'Review or enable end-to-end encryption for the current room.',
  },
  {
    name: 'e2ee',
    builtin: true,
    syntax: '/e2ee',
    description: 'Show encryption diagnostics for the current room.',
  },
  {
    name: 'hi',
    builtin: true,
    syntax: '/hi',
    description: 'Show welcome information.',
  },
  {
    name: 'goal',
    builtin: true,
    syntax: '/goal <task>',
    description: 'Keep working on this task until the goal is complete.',
  },
];

/** Only built-in descriptions have translation keys; backend plugin text is display-only. */
export const agentCommandDescription = (
  t: TFunction,
  { name, description, builtin }: AgentCommandItem
): string =>
  builtin
    ? String(t(`mindroomUi.commands.descriptions.${name}`, { defaultValue: description }))
    : description;

export const mergeRuntimeCommands = (
  catalogs: readonly { runtimeId: string; commands: readonly AgentCommandItem[] }[]
): readonly AgentCommandItem[] => {
  if (!catalogs.length) return LEGACY_MINDROOM_COMMANDS;
  const commands = new Map<string, AgentCommandItem>();
  // Stable runtime order, regardless of reply order. The first entry supplies display text.
  for (const { commands: entries } of [...catalogs].sort((a, b) =>
    a.runtimeId < b.runtimeId ? -1 : a.runtimeId === b.runtimeId ? 0 : 1
  )) {
    for (const entry of entries) {
      const previous = commands.get(entry.name);
      commands.set(
        entry.name,
        previous
          ? {
              ...previous,
              builtin: previous.builtin || entry.builtin,
              aliases: [...new Set([...(previous.aliases ?? []), ...(entry.aliases ?? [])])],
            }
          : entry
      );
    }
  }
  return [...commands.values()];
};
