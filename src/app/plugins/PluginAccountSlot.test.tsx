// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginAccountSlot } from './PluginAccountSlot';

const fixture = vi.hoisted(() => ({
  disabled: false,
  mount: vi.fn<() => void>(),
  leave: vi.fn<() => void>(),
  report: vi.fn(),
}));
vi.mock('./pluginConfig', () => ({
  usePluginClientConfig: () => undefined,
  isPluginEnabled: () => !fixture.disabled,
}));
vi.mock('./registry', () => ({
  registeredPlugins: [
    {
      id: 'sample',
      tag: 'sample@1',
      accountSlot: [
        () => {
          useEffect(() => {
            fixture.mount();
            return fixture.leave;
          }, []);
          return null;
        },
        () => {
          throw new Error('Sample failure');
        },
      ],
    },
  ],
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('survives page changes and hidden content; other contributions fail independently', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const frame = (page: string, hidden = false) => (
    <>
      <PluginAccountSlot reportFailure={fixture.report} />
      <main hidden={hidden} key={page}>
        {page}
      </main>
    </>
  );
  const app = render(frame('welcome'));
  app.rerender(frame('room'));
  app.rerender(frame('plugin page', true));
  expect(fixture.mount).toHaveBeenCalledTimes(1);
  expect(fixture.leave).not.toHaveBeenCalled();
  expect(fixture.report).toHaveBeenCalledWith(
    expect.objectContaining({ message: '[plugin sample@1] Sample failure' }),
    expect.anything()
  );
  fixture.disabled = true;
  app.rerender(frame('plugin page'));
  expect(fixture.leave).toHaveBeenCalledTimes(1);
});
