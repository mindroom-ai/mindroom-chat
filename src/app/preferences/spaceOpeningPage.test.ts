// @vitest-environment jsdom
import { createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { clearSpaceOpeningPagesStore, getSpaceOpeningPagesAtom } from './spaceOpeningPage';

const session = 'session-a';
const key = `spaceOpeningPage:${session}`;
const first = '!garden:example.org';
const second = '!meadow';

afterEach(() => clearSpaceOpeningPagesStore(session));

it('persists independent space choices and removes each override on reset', async () => {
  const store = createStore();
  const pages = getSpaceOpeningPagesAtom(session);
  store.set(pages, first, 'threads');
  store.set(pages, second, 'overview');

  vi.resetModules();
  const fresh = await import('./spaceOpeningPage');
  const reloaded = createStore();
  const reloadedPages = fresh.getSpaceOpeningPagesAtom(session);
  expect([...reloaded.get(reloadedPages)]).toEqual([
    [first, 'threads'],
    [second, 'overview'],
  ]);
  reloaded.set(reloadedPages, first, 'resume');
  expect(localStorage.getItem(key)).toBe(JSON.stringify({ [second]: 'overview' }));
  reloaded.set(reloadedPages, second, 'resume');
  expect(localStorage.getItem(key)).toBeNull();
});

it.each(['not JSON', '[]', '{"!garden:example.org":true,"!meadow":"resume","bad":"threads"}'])(
  'defaults to Resume for invalid stored choices: %s',
  (raw) => {
    localStorage.setItem(key, raw);
    expect(createStore().get(getSpaceOpeningPagesAtom(session)).size).toBe(0);
  }
);
