// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Menu } from './GlassPrimitives';
import { useMenuBehaviour } from './menuBehaviour';

vi.unmock('./GlassPrimitives');

// A press on the button of an open menu closes the menu (its focus trap closes it as the press
// starts), and the click that ends that press must not open it again. A surface that appears later
// for another reason, as a message's hover toolbar does, was not opened by that button.

type Controls = {
  setMenu: (open: boolean) => void;
  setToolbar: (shown: boolean) => void;
  clicks: number;
};

const controls: Controls = { setMenu: () => {}, setToolbar: () => {}, clicks: 0 };

function Page({ role = 'menu' }: { role?: 'menu' | 'none' }) {
  const [menu, setMenu] = useState(false);
  const [toolbar, setToolbar] = useState(false);
  controls.setMenu = setMenu;
  controls.setToolbar = setToolbar;
  return (
    <>
      <button
        type="button"
        onClick={() => {
          controls.clicks += 1;
          setMenu(true);
        }}
      >
        Options
      </button>
      {menu && <div data-backdrop="" />}
      {menu && <Menu role={role} aria-label="Options" />}
      {toolbar && <Menu aria-label="Toolbar" />}
    </>
  );
}

describe('a press on the button of a menu', () => {
  let container: HTMLDivElement;
  let root: Root;
  const button = () => container.querySelector('button') as HTMLButtonElement;
  const menuShown = () => !!container.querySelector('[aria-label="Options"]');
  const fire = (type: string, target: HTMLElement = button(), detail = type === 'click' ? 1 : 0) =>
    act(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
    });

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    controls.clicks = 0;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it.each(['menu', 'none'] as const)('that closes a %s surface does not reopen it', (role) => {
    act(() => root.render(<Page role={role} />));
    fire('pointerdown');
    fire('click');
    expect(menuShown()).toBe(true);

    fire('pointerdown');
    act(() => controls.setMenu(false));
    fire('click');
    expect(controls.clicks).toBe(1);
    expect(menuShown()).toBe(false);
  });

  it('reopens from the keyboard and still suppresses the trailing pointer click', () => {
    act(() => root.render(<Page />));
    fire('pointerdown');
    fire('click');

    fire('pointerdown', container.querySelector<HTMLElement>('[data-backdrop]')!);
    act(() => controls.setMenu(false));
    expect(menuShown()).toBe(false);

    fire('click', button(), 0);
    expect(menuShown()).toBe(true);

    fire('click');
    expect(controls.clicks).toBe(2);
  });

  it('reaches the button when another surface closes during it', () => {
    act(() => root.render(<Page />));
    fire('pointerdown');
    fire('click');
    act(() => controls.setMenu(false));
    // The pointer moves on and a hover toolbar shows, within a second of that press.
    act(() => controls.setToolbar(true));

    // The next press on the button moves focus out of the toolbar, which closes it.
    fire('pointerdown');
    act(() => controls.setToolbar(false));
    fire('click');
    expect(controls.clicks).toBe(2);
    expect(menuShown()).toBe(true);
  });
});

// A control in the menu can open its own list in a portal, as the tag picker in a thread's menu
// does; React hands that list's keys to the menu too, which must leave them to the list.
function MenuWithPopup({ popup }: { popup: ReactNode }) {
  const menu = useMenuBehaviour<HTMLDivElement>('menu', undefined, undefined);
  return (
    <div ref={menu.ref} role="menu" aria-label="Options" tabIndex={-1} onKeyDown={menu.onKeyDown}>
      <button type="button" role="menuitem">
        First
      </button>
      <button type="button" role="menuitem">
        Second
      </button>
      {createPortal(popup, document.body)}
    </div>
  );
}

describe('the arrow keys of a menu', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const press = (target: Element, key: string) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });

  it('move between its rows', () => {
    act(() => root.render(<MenuWithPopup popup={null} />));
    const first = container.querySelector<HTMLButtonElement>('button')!;
    first.focus();
    press(first, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Second');
  });

  it('leave the keys of a list it opened in a portal to that list', () => {
    act(() =>
      root.render(
        <MenuWithPopup
          popup={
            <div data-popup="">
              <button type="button">Suggestion</button>
            </div>
          }
        />
      )
    );
    const suggestion = document.querySelector<HTMLButtonElement>('[data-popup] button')!;
    suggestion.focus();
    const event = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      suggestion.dispatchEvent(event);
    });
    expect(document.activeElement).toBe(suggestion);
    expect(event.defaultPrevented).toBe(false);
  });
});
