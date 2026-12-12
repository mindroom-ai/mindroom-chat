import { createStore } from 'jotai';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { THREAD_NAV_CATEGORY_ID } from '../sidebar/threads/ThreadNavCategory';
import { RECENTLY_OPENED_NAV_CATEGORY_ID } from '../sidebar/threads/recentlyOpenedCategory';
import type { ClosedNavCategoriesAtom } from '../ui/nav/closedNavCategories';
import { useClosedNavCategoriesAtom } from '../ui/nav/useClosedNavCategories';
import { seedSidebarFolds } from '../../test/utils/sidebarFolds';
import { ClientInitStorageAtom } from './ClientInitStorageAtom';

const USER_ID = '@reader:example.org';

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getSafeUserId: () => USER_ID }),
}));

/** The collapsed-categories atom a fresh mount of the account's storage provides. */
const mountAtom = (): ClosedNavCategoriesAtom => {
  let provided: ClosedNavCategoriesAtom | undefined;
  function Probe() {
    provided = useClosedNavCategoriesAtom();
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <ClientInitStorageAtom>
        <Probe />
      </ClientInitStorageAtom>
    );
  });
  act(() => renderer.unmount());
  if (!provided) throw new Error('ClientInitStorageAtom provided no atom');
  return provided;
};

describe('ClientInitStorageAtom collapsed categories', () => {
  it('starts Live threads open and Direct’s Recently Opened collapsed for a new account', () => {
    const store = createStore();
    seedSidebarFolds(store, USER_ID);
    expect(store.get(mountAtom())).toEqual(new Set([RECENTLY_OPENED_NAV_CATEGORY_ID]));
  });

  it('remembers an explicit Live fold and keeps it isolated to the account', () => {
    const store = createStore();
    seedSidebarFolds(store, USER_ID, { 'home|room': true });
    store.set(mountAtom(), { type: 'PUT', categoryId: THREAD_NAV_CATEGORY_ID });
    expect(store.get(mountAtom())).toEqual(new Set([
      'home|room', RECENTLY_OPENED_NAV_CATEGORY_ID, THREAD_NAV_CATEGORY_ID,
    ]));
    seedSidebarFolds(store, '@other:example.org');
    expect(store.get(mountAtom()).has(THREAD_NAV_CATEGORY_ID)).toBe(false);
  });
});
