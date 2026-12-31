import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { agentGuideGroups, agentGuides } from './agentGuides';
import { buildDestinationsCatalog, serializeDestinationsCatalog } from './catalogBuilder';
import { DESTINATION_DEFINITIONS, TOUR_STEP_IDS } from './destinationDefinitions';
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

it('publishes a feature map that assigns each guide to exactly one group', () => {
  const catalog = buildDestinationsCatalog();
  expect(catalog).toHaveProperty('guide_groups', expect.any(Array));
  const { guide_groups: groups, guides } = catalog;
  const groupIds = groups.map(({ id }) => id);
  expect(groupIds).toEqual(agentGuideGroups((key) => key).map(({ id }) => id));
  expect(new Set(groupIds).size).toBe(groupIds.length);
  expect(new Set(guides.map(({ group }) => group))).toEqual(new Set(groupIds));
  for (const { id, title, summary } of groups) {
    expect(id).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
    for (const text of [title, summary]) {
      expect(text.trim(), id).not.toBe('');
      expect(text, id).not.toContain('{{');
    }
  }
  expect(Object.fromEntries(guides.map(({ id, group }) => [id, group]))).toMatchObject({
    'resolve-thread': 'threads',
    'pin-message': 'messages',
    'shortcuts-general': 'navigation',
    'glass-blur': 'account-and-settings',
  });
});

it.each([
  ['messages', 'Activity → Reminders'],
  ['rooms-and-spaces', 'Notifications → Mute'],
])('includes the control path in the %s summary without needing a ranked guide', (id, path) => {
  const { guide_groups } = buildDestinationsCatalog();
  expect(guide_groups.find((group) => group.id === id)?.summary).toContain(path);
});

it('distinguishes stopping a reply from stopping its already running jobs', () => {
  const { guide_groups, guides } = buildDestinationsCatalog();
  const summary = guide_groups.find(({ id }) => id === 'agent-replies')?.summary;
  const answer = guides.find(({ id }) => id === 'background-jobs')?.answer;
  for (const text of [summary, answer]) {
    expect(text).toContain('can leave jobs running');
    expect(text).toContain('denies their pending and future approvals');
  }
});

it('uses only translations still referenced by the app', { timeout: 16_000 }, () => {
  const guideKeys = new Set<string>();
  const recordKey = (key: string) => {
    guideKeys.add(key);
    return key;
  };
  agentGuideGroups(recordKey);
  agentGuides(recordKey, (id) => id);
  const root = new URL('../', import.meta.url);
  const source = globSync('**/*.{ts,tsx}', {
    cwd: fileURLToPath(root),
    exclude: [
      'destinations/**',
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      '**/__fixtures__/**',
    ],
  })
    .map((path) => readFileSync(new URL(path, root), 'utf8'))
    .join('\n');
  const used = (text: string) => ["'", '"', '`'].some((q) => source.includes(q + text + q));
  for (const key of guideKeys) {
    // The tour, shortcut and thread-state registries build these keys.
    if (/^(tour\.steps|shortcuts|thread\.status)\./.test(key)) continue;
    // Some components keep a prefix in a variable: `${KEY}.leave`.
    // BlockControl chooses the suffix inside the template instead of appending a literal suffix.
    if (/^sharedUi\.userChips\.(blockUser|unblockUser)$/.test(key)) {
      expect(used('sharedUi.userChips') && used(key.slice('sharedUi.userChips.'.length)), key).toBe(
        true
      );
      continue;
    }
    const segments = key.split('.');
    const prefixed = segments.some((_, i) => i > 1 && used(segments.slice(0, i).join('.')));
    expect(
      used(key) || (prefixed && new RegExp(`\`\\$\\{\\w+\\}\\.${segments.at(-1)}\``).test(source)),
      `Guide translation ${key} is no longer used in app code`
    ).toBe(true);
  }
});
