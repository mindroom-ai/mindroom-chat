// @vitest-environment jsdom
import { Suspense } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { routeModule } from './routeModule';

afterEach(cleanup);

it('shares an in-flight preload with the first page and renders other exports immediately', async () => {
  const load = vi.fn(async () => ({
    First: () => <p>First</p>,
    Other: ({ label }: { label: string }) => <p>{label}</p>,
  }));
  const onLoad = vi.fn();
  const pages = routeModule(load, onLoad);
  const First = pages.page((module) => module.First);
  const Other = pages.page((module) => module.Other);
  expect(load).not.toHaveBeenCalled();
  const preload = pages.load();
  const { rerender } = render(
    <Suspense fallback="Loading">
      <First />
    </Suspense>
  );
  expect(screen.getByText('Loading')).toBeTruthy();
  expect(await screen.findByText('First')).toBeTruthy();
  await preload;

  rerender(
    <Suspense fallback="Loading">
      <Other label="Other" />
    </Suspense>
  );
  expect(screen.getByText('Other')).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(1);
  expect(onLoad).toHaveBeenCalledTimes(1);
});

it('lets a route try again after a failed preload', async () => {
  const load = vi
    .fn(async () => ({ Page: () => <p>Ready</p> }))
    .mockRejectedValueOnce(new Error('offline'));
  const pages = routeModule(load);
  const Page = pages.page((module) => module.Page);
  await expect(pages.load()).rejects.toThrow('offline');
  render(
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  );
  expect(await screen.findByText('Ready')).toBeTruthy();
});
