// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { AutoDiscoveryInfoProvider } from '../matrix/hooks/useAutoDiscoveryInfo';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  dragBack,
  finishBack,
  liftFinger,
  mockSwipeWidth,
} from '../navigation/__tests__/swipeTouch';
import { Modal500 } from '../ui/Modal500';
import { Settings } from './Settings';

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap } = await original<typeof import('focus-trap-react')>();
  return {
    FocusTrap: (props: ComponentProps<typeof FocusTrap>) => (
      <FocusTrap
        {...props}
        focusTrapOptions={{ ...props.focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});
vi.mock(import('../native/nativeSso'), async (original) => ({
  ...(await original()),
  isMobileTouchPlatform: () => true,
}));

beforeEach(() => {
  mockSwipeWidth();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

const openSettings = (size: ScreenSize, initialPage?: 'chats') => {
  const baseUrl = 'https://test.invalid';
  const client = new MatrixClient({ baseUrl, userId: '@me:test.invalid' });
  const close = vi.fn();
  const onActivePageChange = vi.fn();
  const store = createStore();
  const view = (viewport: ScreenSize) => (
    <Provider store={store}>
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={client}>
          <AutoDiscoveryInfoProvider value={{ 'm.homeserver': { base_url: baseUrl } }}>
            <ScreenSizeProvider value={viewport}>
              <Modal500 requestClose={close}>
                <Settings
                  initialPage={initialPage}
                  requestClose={close}
                  onActivePageChange={onActivePageChange}
                />
              </Modal500>
            </ScreenSizeProvider>
          </AutoDiscoveryInfoProvider>
        </MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  const { rerender } = render(view(size));
  return {
    dialog: screen.getByRole('dialog', { name: 'Settings' }),
    onActivePageChange,
    resize: (viewport: ScreenSize) => rerender(view(viewport)),
  };
};

it('swipes a search-opened page back to its menu without duplicating the dialog title', async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const { dialog, onActivePageChange } = openSettings(ScreenSize.Mobile);
  const titleId = dialog.getAttribute('aria-labelledby');
  const search = within(dialog).getByRole('combobox');
  fireEvent.change(search, { target: { value: 'Media compression' } });
  fireEvent.click(within(dialog).getByRole('option', { name: /^Media compression/ }));
  expect(
    dialog.querySelector('[data-setting-id="mediaCompression"][data-settings-highlight]')
  ).not.toBeNull();
  const page = within(dialog).getByRole('heading', { name: 'Chats' });
  dragBack(page, 80, 270);
  expect(dialog.querySelector('nav [role=listbox]')).not.toBeNull();
  expect(dialog.querySelector('nav')?.parentElement?.inert).toBe(true);
  expect(dialog.querySelector('[data-dialog-title]')?.closest('nav')).toBeNull();
  expect(dialog.querySelectorAll('[data-dialog-title]')).toHaveLength(1);
  expect([...dialog.querySelectorAll('[id]')].filter((node) => node.id === titleId)).toHaveLength(
    1
  );
  liftFinger(page);
  await finishBack();
  expect(within(dialog).getByRole('navigation').parentElement?.inert).toBeFalsy();
  expect(dialog.querySelector('nav [data-dialog-title]')?.id).toBe(titleId);
  expect(onActivePageChange.mock.calls).toEqual([[undefined], ['chats'], [undefined]]);
});

it('leaves desktop settings in split view when dragged', async () => {
  const { dialog } = openSettings(ScreenSize.Desktop, 'chats');
  const page = within(dialog).getByRole('heading', { name: 'Chats' });
  dragBack(page);
  liftFinger(page);
  await finishBack();
  expect(page.isConnected).toBe(true);
  expect(within(dialog).getByRole('navigation')).toBeTruthy();
});

it('does not steal a swipe from a menu open above Settings', async () => {
  const { dialog } = openSettings(ScreenSize.Mobile, 'chats');
  fireEvent.click(dialog.querySelector('[aria-description="Media compression"]')!);
  expect(screen.getByRole('menu')).toBeTruthy();
  const page = within(dialog).getByRole('heading', { name: 'Chats' });
  dragBack(page);
  liftFinger(page);
  await finishBack();
  // An outside touch may close the menu, but the same touch must not navigate Settings.
  expect(page.isConnected).toBe(true);
  expect(dialog.querySelector('nav')).toBeNull();
});

it('steps back from a personal image pack to Chats before returning to the menu', async () => {
  const { dialog } = openSettings(ScreenSize.Mobile, 'chats');
  fireEvent.click(within(dialog).getByRole('button', { name: 'View' }));
  const pack = within(dialog).getByRole('heading', { name: 'Emojis & Stickers' });
  dragBack(pack, 80, 270);
  liftFinger(pack);
  await finishBack();
  const chats = within(dialog).getByRole('heading', { name: 'Chats' });
  expect(pack.isConnected).toBe(false);
  expect(dialog.querySelector('nav')).toBeNull();

  dragBack(chats, 80, 270);
  liftFinger(chats);
  await finishBack();
  expect(within(dialog).getByRole('navigation')).toBeTruthy();
});

it('preserves an unapplied image pack edit when rotating out of and back into phone layout', async () => {
  const { dialog, resize } = openSettings(ScreenSize.Mobile, 'chats');
  const settings = within(dialog);
  fireEvent.click(settings.getByRole('button', { name: 'View' }));
  fireEvent.click(settings.getByRole('button', { name: 'Edit' }));
  fireEvent.change(settings.getByLabelText('Name'), { target: { value: 'Draft pack name' } });
  fireEvent.click(settings.getByRole('button', { name: 'Save' }));

  resize(ScreenSize.Tablet);
  expect(settings.getByRole('navigation')).toBeTruthy();
  expect(settings.getByText('Draft pack name')).toBeTruthy();
  expect(settings.getByRole('button', { name: 'Apply Changes' })).toBeTruthy();

  resize(ScreenSize.Mobile);
  expect(settings.queryByRole('navigation')).toBeNull();
  expect(settings.getByText('Draft pack name')).toBeTruthy();
  const pack = settings.getByRole('heading', { name: 'Emojis & Stickers' });
  dragBack(pack, 80, 270);
  liftFinger(pack);
  await finishBack();
  expect(settings.getByRole('heading', { name: 'Chats' })).toBeTruthy();
  expect(settings.queryByRole('navigation')).toBeNull();
});
