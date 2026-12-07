import { describe, expect, it } from 'vitest';
import { commandCatalogRequest, parseCommandCatalogResponse } from './commandCatalogProtocol';

const entry = {
  name: 'brew',
  syntax: '/brew <coffee>',
  description: 'Make coffee.',
  builtin: false,
  aliases: ['coffee'],
};
const response = {
  version: 1,
  request_id: 'request',
  room_id: '!room:test',
  revision: 'next',
  commands: [entry],
};

describe('command catalog protocol', () => {
  it('builds the v1 request and accepts display-only catalogs, including an empty one', () => {
    expect(commandCatalogRequest('request', '!room:test')).toEqual({
      version: 1,
      request_id: 'request',
      room_id: '!room:test',
    });
    expect(parseCommandCatalogResponse(response)).toEqual(response);
    const empty = { ...response, revision: '', commands: [] };
    expect(parseCommandCatalogResponse(empty)).toEqual(empty);
  });

  it('counts Unicode code points and accepts up to 16 aliases', () => {
    const max = {
      ...entry,
      syntax: `/${'😀'.repeat(159)}`,
      description: '😀'.repeat(300),
      aliases: Array.from({ length: 16 }, (_, i) => `coffee${i}`),
    };
    const catalog = { ...response, commands: [max] };
    expect(parseCommandCatalogResponse(catalog)).toEqual(catalog);
    for (const command of [
      { ...max, syntax: `${max.syntax}😀` },
      { ...max, description: `${max.description}😀` },
      { ...max, aliases: [...max.aliases, 'espresso'] },
    ]) {
      expect(parseCommandCatalogResponse({ ...response, commands: [command] })).toBeUndefined();
    }
  });

  it.each([
    null,
    [],
    { ...response, version: '1' },
    { ...response, version: 2 },
    { ...response, request_id: '' },
    { ...response, request_id: 'r'.repeat(129) },
    { ...response, room_id: 'r'.repeat(1025) },
    { ...response, revision: 'r'.repeat(129) },
    { ...response, commands: undefined },
    { ...response, commands: Array(257).fill(entry) },
  ])('rejects malformed response %#', (payload: unknown) => {
    expect(parseCommandCatalogResponse(payload)).toBeUndefined();
  });

  it.each([
    { name: 'Brew' },
    { name: 'a'.repeat(65) },
    { syntax: '!brew' },
    { syntax: `/${'a'.repeat(160)}` },
    { description: 3 },
    { description: 'd'.repeat(301) },
    { builtin: 'true' },
    { aliases: null },
    { aliases: ['contains a space'] },
    { aliases: Array(17).fill('coffee') },
    { run: '/kick user' },
  ])('rejects the entire catalog if any command is malformed: %j', (fields) => {
    expect(
      parseCommandCatalogResponse({ ...response, commands: [entry, { ...entry, ...fields }] })
    ).toBeUndefined();
  });
});
