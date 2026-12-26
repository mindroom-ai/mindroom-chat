import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveDestination } from '../../destinations/destinationRegistry';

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

  it.skipIf(!chatUiContractFixture)(
    'retains the legacy Chat UI contract across rolling upgrades',
    () => {
      if (!chatUiContractFixture) throw new Error('CHAT_UI_CONTRACT_FIXTURE is required');
      type Fixture = { version: number; cases: { id: string }[] };
      const legacy = ({ cases }: Fixture) =>
        cases.filter(
          ({ id }) => !id.includes('/open_ui/') && !id.endsWith('/open_settings/privacy')
        );
      const chat = JSON.parse(readChatFixture(chatUiFixturePath)) as Fixture;
      const backend = JSON.parse(readFileSync(chatUiContractFixture, 'utf8')) as Fixture;
      expect(backend.version).toBe(chat.version);
      expect(legacy(backend)).toEqual(legacy(chat));
    }
  );

  const catalogPath =
    mindroomCheckout &&
    join(mindroomCheckout, 'src/mindroom/custom_tools/ui_destinations_catalog_v1.json');
  it.skipIf(!catalogPath || !existsSync(catalogPath))(
    'can resolve the packaged backend catalog',
    () => {
      if (!catalogPath) throw new Error('Backend catalog path is required');
      const backend = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
        schema_version: number;
        destinations: { target_destination: string; fixed_params?: Record<string, string> }[];
      };
      expect(backend.schema_version).toBe(1);
      expect(backend.destinations.length).toBeGreaterThan(0);
      for (const { target_destination, fixed_params } of backend.destinations) {
        expect(
          resolveDestination(target_destination, fixed_params),
          target_destination
        ).toMatchObject({ ok: true });
      }
    }
  );
});
