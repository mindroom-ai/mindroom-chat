import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildDestinationsCatalog, serializeDestinationsCatalog } from './catalogBuilder';
import { resolveDestination } from './destinationRegistry';
import { parseDestinationHref } from './destinationUrl';

it('publishes a fresh, unique catalog that roundtrips through the live client', () => {
  const { destinations, patterns } = buildDestinationsCatalog();
  expect(new Set(destinations.map(({ id }) => id)).size).toBe(destinations.length);
  for (const result of destinations) {
    const request = parseDestinationHref(result.url);
    expect(request, result.id).toEqual({
      destination: result.target_destination,
      params: result.fixed_params ?? {},
    });
    expect(
      resolveDestination(result.target_destination, result.fixed_params),
      result.id
    ).toMatchObject({ ok: true });
    result.aliases.forEach((alias) =>
      expect(resolveDestination(alias), alias).toMatchObject({
        ok: true,
        id: result.target_destination,
      })
    );
  }
  for (const pattern of patterns) {
    const id = pattern.id.replace('{pluginId}', 'example-plugin').replace('{panelId}', 'inspector');
    expect(resolveDestination(id), id).toMatchObject({ ok: true });
  }
  expect(serializeDestinationsCatalog()).toBe(
    readFileSync(new URL('./__fixtures__/ui-destinations-catalog-v1.json', import.meta.url), 'utf8')
  );
});

it('publishes the Canvas panel as a passive destination', () => {
  const { destinations } = buildDestinationsCatalog();
  expect(destinations.find(({ id }) => id === 'room/panel/canvas')).toMatchObject({
    auto_openable: false,
    url: 'mindroom://ui/room/panel/canvas',
  });
});

it('does not claim extra feature gates for Room Settings tabs', () => {
  const { destinations } = buildDestinationsCatalog();
  for (const id of ['room/settings/mindroom', 'room/settings/developer-tools']) {
    expect(destinations.find((entry) => entry.id === id)).toMatchObject({
      availability: { requires: [] },
    });
  }
});

it('projects fixed settings as only that tile while retaining room and thread parameters', () => {
  const { destinations } = buildDestinationsCatalog();
  for (const entry of destinations.filter(({ fixed_params }) => fixed_params)) {
    const parent = destinations.find(({ id }) => id === entry.target_destination);
    expect(parent, entry.id).toBeDefined();
    expect(entry.params, entry.id).toEqual(
      parent?.params.map((spec) =>
        spec.name === 'setting' ? { ...spec, enum: [entry.fixed_params?.setting] } : spec
      )
    );
  }
});

it('publishes useful labels for dynamic settings without interpolation or account data', () => {
  const { destinations } = buildDestinationsCatalog();
  for (const { id, title, description, keywords } of destinations)
    expect([title, description, ...keywords].join(' '), id).not.toMatch(/\{\{|\}\}/);

  const setting = (id: string) =>
    destinations.find(({ fixed_params }) => fixed_params?.setting === id);
  expect(setting('notifyUserMention')?.title).toBe('Mention User ID');
  expect(setting('notifyUsername')?.title).toBe('Contains Username');
  expect(setting('voiceHoldShortcut')?.title).toMatch(/\S+ records voice messages/);
});

it('only offers downgrades understood by the original Settings wire reader', () => {
  const wires = buildDestinationsCatalog().destinations.flatMap(({ target_destination, wire }) =>
    wire?.legacy_action === 'open_settings' ? [[target_destination, wire.legacy_value]] : []
  );
  expect(Object.fromEntries(wires)).toEqual({
    'settings/account': 'account',
    'settings/about': 'about',
    'settings/appearance': 'general',
    'settings/chats': 'emojis-stickers',
    'settings/developer-tools': 'developer',
    'settings/notifications': 'notifications',
    'settings/privacy': 'devices',
  });
});
