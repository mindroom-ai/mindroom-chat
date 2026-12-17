import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

it('renders the installed workspace with Chat’s React and no browser or network access', async () => {
  const { ConnectionsWorkspace } = await import('@mindroom/connections-ui');
  const html = renderToStaticMarkup(
    createElement(ConnectionsWorkspace, {
      view: 'overview',
      backendOrigin: 'https://gateway.example.test',
      identity: {
        matrix_user_id: '@reader:example.test',
        display_name: 'Fixture Reader',
        email: null,
        is_administrator: true,
        egress_enabled: true,
        contacts_enabled: true,
        dashboard_url: '/dashboard',
      },
      request: async () => {
        throw new Error('No requests during render');
      },
      navigate: () => {},
      onBack: () => {},
    })
  );
  expect(html).toContain('mr-connections-root');
  expect(html).toContain('Fixture Reader');
  expect(html).not.toContain('/dashboard');
});

// npm can restore a tarball by integrity from its cache. Check the bytes in this checkout too.
it('pins exactly one vendored Connections archive to the lockfile', () => {
  const root = new URL('../', import.meta.url);
  const lock: {
    packages: Record<string, { version: string; integrity: string; resolved: string }>;
  } = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  const pin = lock.packages['node_modules/@mindroom/connections-ui'];
  if (!pin || !/^0\.0\.0-g[a-f0-9]{40}$/.test(pin.version)) {
    throw new Error('A full MindRoom source revision is required');
  }
  const filename = `mindroom-connections-ui-${pin.version}.tgz`;
  const vendor = new URL('vendor/connections/', root);
  expect(readdirSync(vendor).filter((file) => file.endsWith('.tgz'))).toEqual([filename]);
  expect(pin.resolved).toBe(`file:vendor/connections/${filename}`);
  const hash = createHash('sha512')
    .update(readFileSync(new URL(filename, vendor)))
    .digest('base64');
  expect(`sha512-${hash}`).toBe(pin.integrity);
});
