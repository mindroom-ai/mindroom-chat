import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDestinationsCatalog } from '../../destinations/catalogBuilder';
import {
  parameterEnum,
  type DestinationParameter,
} from '../../destinations/destinationDefinitions';
import { resolveDestination } from '../../destinations/destinationRegistry';
import { parseDestinationHref, type DestinationParams } from '../../destinations/destinationUrl';
import { isSettingsPageRequest } from '../../preferences/settingsRegistry';
import { chatUiActionToDestination, type ChatUiAction } from './chatUiProtocol';

const mindroomCheckout = process.env.E2E_MINDROOM_CHECKOUT;
const chatUiContractFixture = process.env.CHAT_UI_CONTRACT_FIXTURE;
const chatUiFixturePath = 'src/app/ui-actions/__fixtures__/chatUiBackendContract.json';

const sharedFixtures = [
  [
    'tests/live_frames/fixtures/live-frames-v1.json',
    'src/app/messages/live/__fixtures__/live-frames-v1.json',
  ],
  [
    'tests/live_frames/fixtures/subagent-frames-v1.json',
    'src/app/messages/live/__fixtures__/subagent-frames-v1.json',
  ],
  [
    'tests/live_frames/fixtures/live-markdown-parity-v1.json',
    'src/app/messages/live/__fixtures__/live-markdown-parity-v1.json',
  ],
  [
    'tests/fixtures/tool-positions-v1.json',
    'src/app/matrix/protocol/__fixtures__/tool-positions-v1.json',
  ],
  [
    'tests/fixtures/provider_usage_contract.json',
    'src/app/usage/__fixtures__/providerUsageContract.json',
  ],
  [
    'tests/fixtures/thread-workflow-cases.json',
    'src/app/event-store/threads/fixtures/thread-workflow-cases.json',
  ],
  ['docs/dev/thread-links-v2.json', 'src/app/matrix/protocol/__fixtures__/thread-links-v2.json'],
  [
    'tests/fixtures/nested-tool-handoff.json',
    'src/app/messages/__fixtures__/nested-tool-handoff.json',
  ],
] as const;

const readChatFixture = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

const expectBackendParity = (backendPath: string, chatPath: string) => {
  if (!mindroomCheckout) throw new Error('E2E_MINDROOM_CHECKOUT is required');
  const source = join(mindroomCheckout, backendPath);
  expect(readChatFixture(chatPath), `Fixture drift: copy ${source} to ${chatPath}`).toBe(
    readFileSync(source, 'utf8')
  );
};

type ChatCatalog = ReturnType<typeof buildDestinationsCatalog>;
type Catalog = Omit<ChatCatalog, 'guide_groups' | 'guides'> & {
  guides?: Omit<ChatCatalog['guides'][number], 'group'>[];
};
type Entry = Catalog['destinations'][number];
type Pattern = Catalog['patterns'][number];

const resolve = (id: string, params?: DestinationParams) => {
  const target = resolveDestination(id, params);
  if (!target.ok) throw new Error(`Cannot resolve ${id} ${JSON.stringify(params)}: ${target.code}`);
  return target.id;
};

function expectParamCompatibility(
  backend: Entry | Pattern,
  chat: Entry | Pattern,
  check: (params: DestinationParams) => void,
  fixed: DestinationParams = {}
) {
  const specs = new Map(backend.params.map((spec) => [spec.name, spec]));
  const label = backend.id;
  expect(specs.size, label).toBe(backend.params.length);
  expect(backend.scope, label).toBe(chat.scope);
  if (backend.auto_openable) expect(chat.auto_openable, label).toBe(true);
  for (const spec of chat.params) {
    if (spec.required) expect(specs.get(spec.name)?.required, label).toBe(true);
  }
  let combinations: DestinationParams[] = [fixed];
  for (const spec of backend.params) {
    const current = chat.params.find(({ name }) => name === spec.name);
    if (!current) throw new Error(`Unknown parameter ${label}:${spec.name}`);
    if (Object.hasOwn(fixed, spec.name)) continue;
    const values = spec.enum;
    if (!values) {
      // Regex inclusion is not inferred. Identical patterns or a relaxed reader are compatible.
      expect(current.enum, `${label}:${spec.name}`).toBeUndefined();
      if (current.pattern) expect(spec.pattern, `${label}:${spec.name}`).toBe(current.pattern);
      continue;
    }
    combinations = combinations.flatMap((params) => [
      ...(spec.required ? [] : [params]),
      ...values.map((value) => ({ ...params, [spec.name]: value })),
    ]);
  }
  const accepts = (spec: DestinationParameter, params: DestinationParams) => {
    const value = params[spec.name];
    const allowed = parameterEnum(spec, params);
    if (value === undefined) return !spec.required;
    return (
      (!allowed || allowed.includes(value)) &&
      (!spec.pattern || new RegExp(spec.pattern, 'u').test(value))
    );
  };
  for (const params of combinations) {
    if (backend.params.every((spec) => accepts(spec, params))) check(params);
  }
}

function expectWireCompatibility(backend: Entry, chat: Entry, targetId: string) {
  const wire = backend.wire;
  if (!wire) return; // An older publisher need not offer every available downgrade.
  expect(wire, backend.id).toEqual(chat.wire);
  const source = { eventId: '$notice', agentUserId: '@mindroom_agent:example.test' };
  let action: ChatUiAction;
  switch (wire.legacy_action) {
    case 'open_settings':
      if (!isSettingsPageRequest(wire.legacy_value))
        throw new Error(`Invalid legacy Settings section: ${wire.legacy_value}`);
      action = { ...source, action: 'open_settings', section: wire.legacy_value };
      break;
    case 'open_panel':
      expect(wire.legacy_value).toBe('members');
      action = { ...source, action: 'open_panel', panel: 'members' };
      break;
    case 'show_computer':
      action = { ...source, action: 'show_computer' };
      break;
  }
  const intent = chatUiActionToDestination(action, '!room:example.test');
  expect(resolve(intent.destination, intent.params), backend.id).toBe(targetId);
}

function expectCatalogCompatibility(backend: Catalog) {
  const chat = buildDestinationsCatalog();
  expect(backend.schema_version).toBe(chat.schema_version);
  expect(backend.scheme).toBe(chat.scheme);
  for (const guide of backend.guides ?? []) {
    for (const { destination, params } of guide.links) resolve(destination, params);
  }
  expect(backend.destinations.length).toBeGreaterThan(0);
  expect(backend.patterns.length).toBeGreaterThan(0);
  const ids = [
    ...backend.destinations.flatMap(({ id, aliases }) => [id, ...aliases]),
    ...backend.patterns.map(({ id }) => id),
  ];
  expect(new Set(ids).size).toBe(ids.length);
  for (const entry of backend.destinations) {
    const fixed = entry.fixed_params ?? {};
    const targetId = resolve(entry.target_destination, fixed);
    const current = chat.destinations.find(
      (item) => item.target_destination === targetId && item.id === item.target_destination
    );
    if (!current) throw new Error(`No public Chat destination for ${entry.id}`);
    expect(entry.url, entry.id).toBe(`${backend.scheme}${entry.id}`);
    expect(parseDestinationHref(entry.url), entry.id).toEqual({
      destination: entry.target_destination,
      params: fixed,
    });
    if (entry.fixed_params) {
      expect(
        chat.destinations.some(
          (item) =>
            item.target_destination === targetId &&
            JSON.stringify(item.fixed_params) === JSON.stringify(fixed)
        ),
        entry.id
      ).toBe(true);
    }
    expectParamCompatibility(
      entry,
      current,
      (params) => {
        const canonical = resolve(entry.target_destination, params);
        for (const alias of entry.aliases) expect(resolve(alias, params), alias).toBe(canonical);
      },
      fixed
    );
    expectWireCompatibility(entry, current, targetId);
  }
  const optionalTail = (pattern: Pattern) =>
    'optional_tail_segments' in pattern ? pattern.optional_tail_segments : undefined;
  for (const pattern of backend.patterns) {
    const current = chat.patterns.find(({ id }) => id === pattern.id);
    if (!current) throw new Error(`Unknown plugin template ${pattern.id}`);
    expect(pattern.url_template, pattern.id).toBe(current.url_template);
    expect(pattern.segments, pattern.id).toEqual(current.segments);
    const backendTail = optionalTail(pattern);
    const chatTail = optionalTail(current);
    if (backendTail) {
      expect(backendTail.pattern, pattern.id).toBe(chatTail?.pattern);
      expect(backendTail.max, pattern.id).toBeLessThanOrEqual(chatTail?.max ?? 0);
    }
    const base = pattern.id.replace(/\{[A-Za-z][A-Za-z0-9]*\}/g, 'example-plugin');
    const check = (params: DestinationParams) => {
      expect(resolve(base, params), pattern.id).toBe(base);
      if (backendTail) {
        const withTail = `${base}${'/example-1'.repeat(backendTail.max)}`;
        expect(resolve(withTail, params), pattern.id).toBe(withTail);
      }
    };
    expectParamCompatibility(pattern, current, check);
  }
}

const catalogPath =
  mindroomCheckout &&
  join(mindroomCheckout, 'src/mindroom/custom_tools/ui_destinations_catalog_v1.json');
const hasBackendCatalog = !!catalogPath && existsSync(catalogPath);

describe.skipIf(!mindroomCheckout)('shared backend fixture parity', () => {
  it.each(sharedFixtures)('matches MindRoom %s', expectBackendParity);

  const placementCapability = 'tests/test_inline_canvas_placement_contract.py';
  it.skipIf(!mindroomCheckout || !existsSync(join(mindroomCheckout, placementCapability)))(
    'matches the backend inline Canvas placement fixture',
    () =>
      expectBackendParity(
        'tests/fixtures/inline-canvas-placement-v1.json',
        'src/app/ui-actions/__fixtures__/inline-canvas-placement-v1.json'
      )
  );

  it.skipIf(!chatUiContractFixture)('matches the overlapping Chat UI contract', () => {
    if (!chatUiContractFixture) throw new Error('CHAT_UI_CONTRACT_FIXTURE is required');
    type Fixture = {
      version: number;
      room_id: string;
      viewer_id: string;
      cases: { id: string; event: { content: Record<string, unknown> } }[];
    };
    const chat = JSON.parse(readChatFixture(chatUiFixturePath)) as Fixture;
    const backend = JSON.parse(readFileSync(chatUiContractFixture, 'utf8')) as Fixture;
    // Destination notices contain catalog labels. Compare their wire, not the spelling of the fallback.
    const withoutLabel = (item: Fixture['cases'][number]) => {
      if (!item.id.includes('/open_ui/')) return item;
      expect(item.event.content.body).toEqual(expect.any(String));
      const content = { ...item.event.content };
      delete content.body;
      return { ...item, event: { ...item.event, content } };
    };
    // A backend with a packaged catalog must emit the complete contract. Do not infer the
    // expected cases from the emitted fixture: a dropped destination case must fail parity.
    const cases = hasBackendCatalog
      ? chat.cases
      : chat.cases.filter(
          ({ id }) => !id.includes('/open_ui/') && !id.endsWith('/open_settings/privacy')
        );
    expect(
      { ...backend, cases: backend.cases.map(withoutLabel) },
      'Fixture drift: export with `uv run --frozen --no-dev python -m tests.chat_ui_contract_fixture --output <path>` from the backend checkout, adding `--include-destinations` when it has a packaged catalog'
    ).toEqual({ ...chat, cases: cases.map(withoutLabel) });
  });

  it.skipIf(!hasBackendCatalog)('can resolve the packaged backend catalog', () => {
    if (!catalogPath) throw new Error('Backend catalog path is required');
    expectCatalogCompatibility(JSON.parse(readFileSync(catalogPath, 'utf8')) as Catalog);
  });
});

describe('catalog compatibility gate', () => {
  it('accepts older labels and expects only the older enum subset', () => {
    const backend = buildDestinationsCatalog();
    backend.destinations = backend.destinations.map((entry) => ({
      ...entry,
      title: 'An earlier English label',
      params: entry.params.map((spec) =>
        spec.name === 'mode' ? { ...spec, enum: ['actions'] } : spec
      ),
    }));
    expectCatalogCompatibility(backend);
  });

  it('accepts older catalogs without a feature map, but rejects a broken guide link', () => {
    const { guides: currentGuides, guide_groups: _groups, ...backend } = buildDestinationsCatalog();
    expectCatalogCompatibility(backend);
    const params = { level: 'full', step: 'resolve' };
    const guides = currentGuides
      .filter(({ id }) => id === 'resolve-thread')
      .map(({ group: _group, ...guide }) => ({
        ...guide,
        answer: 'An earlier answer.',
        links: [{ title: 'Show how', destination: 'dialog/tour', params }],
      }));
    expectCatalogCompatibility({ ...backend, guides });
    params.step = 'removed-step';
    expect(() => expectCatalogCompatibility({ ...backend, guides })).toThrow(
      'Cannot resolve dialog/tour'
    );
  });

  it.each(['alias', 'enum', 'combination', 'plugin', 'wire'] as const)(
    'rejects an incompatible backend %s',
    (defect) => {
      const backend = buildDestinationsCatalog();
      if (defect === 'plugin') {
        backend.patterns = backend.patterns.map((pattern) => ({
          ...pattern,
          segments: { ...pattern.segments, pluginId: '^.*$' },
        }));
      } else {
        backend.destinations = backend.destinations.map((entry) => {
          if (defect === 'alias' && entry.id === 'settings/appearance')
            return { ...entry, aliases: [...entry.aliases, 'settings/about'] };
          if (defect === 'enum' && entry.id === 'dialog/command-palette')
            return {
              ...entry,
              params: entry.params.map((spec) =>
                spec.name === 'mode' ? { ...spec, enum: ['unknown'] } : spec
              ),
            };
          if (defect === 'combination' && entry.id === 'dialog/tour')
            return {
              ...entry,
              params: entry.params.map((spec) => ({ ...spec, enum_by: undefined })),
            };
          if (defect === 'wire' && entry.id === 'settings/privacy' && entry.wire)
            return { ...entry, wire: { ...entry.wire, legacy_value: 'privacy' } };
          return entry;
        });
      }
      expect(() => expectCatalogCompatibility(backend)).toThrow();
    }
  );
});
