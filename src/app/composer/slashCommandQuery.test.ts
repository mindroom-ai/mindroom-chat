import { createEditor, Editor, type Descendant } from 'slate';
import { describe, expect, it } from 'vitest';
import {
  getCommandSuggestions,
  isSlashCommandQuery,
  readActingCommand,
  readUnknownCommand,
} from './slashCommandQuery';
import type { SlashCommand } from './commands/useCommands';
import { LEGACY_MINDROOM_COMMANDS } from './commands/agentCommands';

const commands = {
  me: { name: 'me', description: 'Send an action.' },
  leave: { name: 'leave', description: 'Leave the room.', run: async () => undefined },
  kick: { name: 'kick', description: 'Kick a user.', run: async () => undefined },
  // MindRoom's commands, which the room's agents answer, are sent as typed.
  list_schedules: { name: 'list_schedules', description: 'List all scheduled tasks.' },
  'reload-plugins': { name: 'reload-plugins', description: 'Reload configured plugins.' },
  e2ee: { name: 'e2ee', description: 'Show encryption diagnostics.' },
} as unknown as Record<string, SlashCommand>;

const line = (...children: unknown[]) => ({ type: 'paragraph', children }) as Descendant;

const quote = (text: string): Descendant => ({
  type: 'block-quote',
  children: [{ type: 'quote-line', children: [{ text }] }],
});

const unknown = (document: Descendant[]) =>
  readUnknownCommand(document, commands, LEGACY_MINDROOM_COMMANDS);

describe('readUnknownCommand', () => {
  it('names a leading /word that is no command', () => {
    expect(unknown([line({ text: '/foobar unknown command' })])).toBe('foobar');
    expect(unknown([line({ text: '/kik @ada:example.org' })])).toBe('kik');
    expect(unknown([line({ text: '/constructor' })])).toBe('constructor');
    expect(unknown([line({ text: '/zz' })])).toBe('zz');
    expect(unknown([line({ text: '/list_jobs now' })])).toBe('list_jobs');
    expect(unknown([line({ text: '/reload-all' })])).toBe('reload-all');
    expect(unknown([line({ text: '/e2e' })])).toBe('e2e');
    // Only MindRoom's commands match in any case; a built-in keeps its exact name.
    expect(unknown([line({ text: '/Me waves' })])).toBe('Me');
  });

  it('does not treat an inline-code continuation as the end of a command word', () => {
    const code = { text: 'obar', code: true };
    expect(unknown([line({ text: '/fo' }, code)])).toBeUndefined();
    expect(unknown([line({ text: '/fo' }, { text: '', bold: true }, code)])).toBeUndefined();
    expect(unknown([line({ text: '/fo ' }, code)])).toBe('fo');
    expect(unknown([line({ text: '/fo' }, { text: ' obar', code: true })])).toBe('fo');
    expect(unknown([line({ text: '/fo' }, { text: 'o', bold: true }, code)])).toBeUndefined();
  });

  it('still warns about the first run of an unknown word split by non-code marks', () => {
    expect(unknown([line({ text: '/fo' }, { text: 'obar', bold: true })])).toBe('fo');
  });

  it("knows MindRoom's commands in any case, as MindRoom reads them", () => {
    ['/Cancel_schedule abc123', '/LIST_SCHEDULES', '/Reload-Plugins', '/E2ee', '/Compact'].forEach(
      (text) => expect(unknown([line({ text })]), text).toBeUndefined()
    );
  });

  it.each(['/goal review the release notes', '/Goal review the release notes', '/goal'])(
    'leaves %s for MindRoom to handle',
    (text) => {
      const document = [line({ text })];
      expect(unknown(document)).toBeUndefined();
      expect(readActingCommand(document, commands)).toBeUndefined();
    }
  );

  it("knows the other spellings MindRoom reads of its commands' names", () => {
    [
      '/auto-approve off',
      '/autoapprove on',
      '/reload_plugins',
      '/room-model sonnet',
      '/roommodel',
      '/thread-mode room',
      '/reply-mode',
      '/cancel-schedule 1',
      '/cancel-job 1',
      '/list-schedules',
      '/listschedules',
      '/listschedule',
      '/inspect_schedules',
      '/Inspect-Schedule',
      '/inspectschedules',
    ].forEach((text) => expect(unknown([line({ text })]), text).toBeUndefined());
    // Only `/list_schedules` has other words; a near miss of the others is still no command.
    expect(unknown([line({ text: '/inspect_jobs' })])).toBe('inspect_jobs');
    expect(unknown([line({ text: '/auto-approved' })])).toBe('auto-approved');
    expect(unknown([line({ text: '/list-schedule-all' })])).toBe('list-schedule-all');
  });

  it.each([
    ['/schedule in 5 min', 'schedule'],
    ['/edit_schedule 1 tomorrow', 'edit_schedule'],
    ['/edit-schedule 1 tomorrow', 'edit-schedule'],
  ])('treats the retired command %s as unknown', (text, name) => {
    expect(unknown([line({ text })])).toBe(name);
  });

  it('uses only the active catalog for MindRoom spellings and aliases', () => {
    const active = [
      {
        name: 'brew',
        syntax: '/brew',
        description: 'Make coffee',
        builtin: false,
        aliases: ['make-coffee'],
      },
    ];
    expect(readUnknownCommand([line({ text: '/Make-Coffee' })], commands, active)).toBeUndefined();
    expect(readUnknownCommand([line({ text: '/Make_Coffee' })], commands, active)).toBe(
      'Make_Coffee'
    );
    expect(readUnknownCommand([line({ text: '/inspectschedule' })], commands, active)).toBe(
      'inspectschedule'
    );
  });

  it('leaves commands, paths, quotes and text that does not start with a slash alone', () => {
    [
      '/me waves',
      '/kick @ada:example.org',
      '/list_schedules',
      '/reload-plugins',
      '/e2ee',
      '//foobar escaped',
      '/2024 was a year',
      '/usr/bin is a path',
      '/ alone',
      ' /foobar after a space',
      'see /foobar',
      '> /foobar',
    ].forEach((text) => expect(unknown([line({ text })]), text).toBeUndefined());
    const codeBlock = {
      type: 'code-block',
      children: [{ type: 'code-line', children: [{ text: '/foobar' }] }],
    };
    expect(unknown([codeBlock as unknown as Descendant])).toBeUndefined();
    expect(unknown([quote('/foobar')])).toBeUndefined();
  });
});

describe('readActingCommand', () => {
  it('does not run a quoted /leave but keeps a typed command’s quoted arguments', () => {
    expect(
      readActingCommand([quote('/leave this room'), line({ text: 'What does that do?' })], commands)
    ).toBeUndefined();
    expect(
      readActingCommand([line({ text: '/kick @ada:example.org' }), quote('Reason')], commands)?.args
    ).toBe('@ada:example.org\nReason');
  });

  it('runs only commands that act, and leaves the others, MindRoom ones included, to send', () => {
    expect(readActingCommand([line({ text: '/kick @ada:example.org' })], commands)).toMatchObject({
      args: '@ada:example.org',
    });
    ['/me waves', '/list_schedules', '/reload-plugins', '/e2ee now'].forEach((text) =>
      expect(readActingCommand([line({ text })], commands), text).toBeUndefined()
    );
  });
});

describe('getCommandSuggestions', () => {
  it('prefers canonical names and exact aliases over prefixes', () => {
    const substring = { name: 'publish-draft' };
    const prefix = { name: 'draft-status' };
    const alias = { name: 'write-draft', aliases: ['draft'] };
    const exact = { name: 'draft' };
    expect(getCommandSuggestions([substring, prefix, alias], 'DrAfT')).toEqual([alias, prefix]);
    expect(getCommandSuggestions([substring, prefix, alias, exact], 'DrAfT')).toEqual([exact]);
  });

  it('does not suggest /leave for /eave', () => {
    expect(getCommandSuggestions([{ name: 'leave' }], 'eave')).toEqual([]);
  });
});

it('protects slash commands in rich code without changing typed commands or their arguments', () => {
  const codeBlock = (text: string): Descendant => ({
    type: 'code-block',
    children: [{ type: 'code-line', children: [{ text }] }],
  });
  expect(unknown([line({ text: '/foobar', code: true })])).toBeUndefined();
  expect(
    readActingCommand([line({ text: '/kick @ada:example.org', code: true })], commands)
  ).toBeUndefined();
  expect(readActingCommand([codeBlock('/kick @ada:example.org')], commands)).toBeUndefined();
  expect(
    readActingCommand(
      [line({ text: '/ki' }, { text: 'ck', code: true }, { text: ' @ada:example.org' })],
      commands
    )
  ).toBeUndefined();
  expect(
    readActingCommand(
      [line({ text: '/kick ' }, { text: '@ada:example.org', code: true })],
      commands
    )?.args
  ).toBe('@ada:example.org');

  const editor = createEditor();
  for (const [document, expected] of [
    [[line({ text: '/ki' })], true],
    [[line({ text: '/ki', code: true })], false],
    [[codeBlock('/ki')], false],
    [[codeBlock(''), line({ text: '/ki' })], false],
  ] as const) {
    editor.children = [...document];
    expect(
      isSlashCommandQuery(editor, {
        prefix: '/',
        text: 'ki',
        range: Editor.range(editor, [document.length - 1]),
      })
    ).toBe(expected);
  }
});

it('does not open the slash command menu inside a quote', () => {
  const editor = createEditor();
  editor.children = [quote('/leave')];
  const range = Editor.range(editor, [0, 0]);
  editor.selection = { anchor: range.focus, focus: range.focus };
  expect(isSlashCommandQuery(editor, { prefix: '/', text: 'leave', range })).toBe(false);
});
