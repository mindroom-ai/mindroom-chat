import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { buildDestinationsCatalog, serializeDestinationsCatalog } from './catalogBuilder';
import { DESTINATION_DEFINITIONS, TOUR_STEP_IDS } from './destinationDefinitions';
import { resolveDestination } from './destinationRegistry';
import { parseDestinationHref } from './destinationUrl';

const { exportedKeys } = vi.hoisted(() => ({ exportedKeys: new Set<string>() }));
vi.mock(import('./agentGuides'), async (importOriginal) => {
  const { agentGuides, destinationDescriptions } = await importOriginal();
  return {
    destinationDescriptions,
    agentGuides: (t: Parameters<typeof agentGuides>[0], keys: Parameters<typeof agentGuides>[1]) =>
      agentGuides((key) => {
        exportedKeys.add(key);
        return t(key);
      }, keys),
  };
});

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

it('publishes a description for every surface', () => {
  const { destinations, patterns } = buildDestinationsCatalog();
  for (const { id, description } of [
    ...destinations.filter((entry) => !entry.fixed_params),
    ...patterns,
  ]) {
    expect(description.trim(), `Add a description for ${id} in agentGuides.ts`).not.toBe('');
  }
});

it('publishes unique guides with public links and covers every tour step', () => {
  const { guides } = buildDestinationsCatalog();
  expect(new Set(guides.map(({ id }) => id)).size).toBe(guides.length);
  const steps = new Set<string>();
  for (const guide of guides) {
    expect(JSON.stringify(guide), guide.id).not.toContain('{{');
    for (const { destination, params } of guide.links) {
      expect(Object.hasOwn(DESTINATION_DEFINITIONS, destination), guide.id).toBe(true);
      expect(params, guide.id).not.toHaveProperty('room');
      expect(params, guide.id).not.toHaveProperty('thread');
      expect(resolveDestination(destination, params), guide.id).toMatchObject({ ok: true });
      if (destination === 'dialog/tour' && params.level === 'full' && params.step)
        steps.add(params.step);
    }
  }
  for (const step of TOUR_STEP_IDS)
    expect(steps, `Add a guide for tour step ${step}`).toContain(step);
});

it('uses only translations still referenced by the app', () => {
  buildDestinationsCatalog();
  const root = new URL('../', import.meta.url);
  const strings = new Set<string>();
  for (const path of globSync('**/*.{ts,tsx}', {
    cwd: fileURLToPath(root),
    exclude: ['destinations/**', '**/*.test.*', '**/*.spec.*', '**/__tests__/**'],
  })) {
    const source = readFileSync(new URL(path, root), 'utf8');
    const prefixes = [
      ...source.matchAll(
        /const (\w+) = (?:\w+ \? )?['`"]([\w.${}]+)['`"](?: : ['`"]([\w.${}]+)['`"])?/g
      ),
    ];
    // Expand local string prefixes (including a conditional choice) before matching dynamic segments.
    for (const [value] of source.matchAll(
      /(?<=['"`])(?:[\w.]+(?:\$\{[^}\n]+\}[\w.]*)*|\$\{\w+\}[\w.]+)(?=['"`])/g
    )) {
      if (!value.startsWith('${')) strings.add(value);
      if (!value.includes('${')) continue;
      for (const [, name, first, second] of prefixes) {
        if (!name || !value.includes('${' + name + '}')) continue;
        for (const prefix of [first, second])
          if (prefix) strings.add(value.replaceAll('${' + name + '}', () => prefix));
      }
    }
  }
  const dynamic = [...strings]
    .filter((value) => value.includes('${'))
    .map((value) => {
      const parts = value.split(/\$\{[^}]+\}/).map((part) => part.replaceAll('.', '\\.'));
      return new RegExp(`^${parts.join('[^.]+')}$`);
    });
  for (const key of exportedKeys) {
    expect(
      strings.has(key) || dynamic.some((pattern) => pattern.test(key)),
      `Guide translation ${key} is no longer used in app code`
    ).toBe(true);
  }
});

it('answers thread recovery before describing the filters', () => {
  const { guides } = buildDestinationsCatalog();
  expect(guides.find(({ id }) => id === 'reopen-thread')?.answer).toMatch(
    /^Click .*Undo.*Filters.*Reopen thread/
  );
  expect(guides.find(({ id }) => id === 'filter-threads')?.links).toContainEqual({
    title: 'Show how',
    destination: 'dialog/tour',
    params: { level: 'full', step: 'filters' },
  });
});
