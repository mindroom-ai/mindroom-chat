import { describe, expect, it } from 'vitest';
import { englishCatalog } from '../../i18n/englishResources';
import i18n from '../../i18n/i18n';
import {
  agentCommandDescription,
  LEGACY_MINDROOM_COMMANDS,
  mergeRuntimeCommands,
} from './agentCommands';

describe('LEGACY_MINDROOM_COMMANDS', () => {
  it('keeps the frozen legacy command set', () => {
    const names = LEGACY_MINDROOM_COMMANDS.map((c) => c.name);
    expect(names).toEqual([
      'help',
      'reload-plugins',
      'list_schedules',
      'cancel_schedule',
      'jobs',
      'cancel_job',
      'config',
      'desktop',
      'mode',
      'compact',
      'model',
      'room_model',
      'thread_mode',
      'reply_mode',
      'auto_approve',
      'encrypt',
      'e2ee',
      'hi',
      'goal',
    ]);
  });

  it('prefixes every syntax with the command name', () => {
    LEGACY_MINDROOM_COMMANDS.forEach((command) => {
      expect(command.syntax.startsWith(`/${command.name}`)).toBe(true);
    });
  });

  it('has a translated description for every command', () => {
    const descriptions: Record<string, string> = englishCatalog.mindroomUi.commands.descriptions;
    LEGACY_MINDROOM_COMMANDS.forEach((command) => {
      expect(descriptions[command.name]).toBe(command.description);
    });
  });
});

it('keeps and translates schedule when a runtime explicitly advertises it', () => {
  const schedule = {
    name: 'schedule',
    syntax: '/schedule <task>',
    description: 'Runtime schedule',
    builtin: true,
  };
  const [command] = mergeRuntimeCommands([{ runtimeId: 'runtime', commands: [schedule] }]);
  expect(command).toEqual(schedule);
  expect(agentCommandDescription(i18n.getFixedT('en'), command!)).toBe(
    'Schedule a task for later execution.'
  );
});
