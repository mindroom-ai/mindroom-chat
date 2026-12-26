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
