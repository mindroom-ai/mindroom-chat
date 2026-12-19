import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type KeyboardEventHandler,
  type Ref,
  type RefCallback,
} from 'react';

// The WAI-ARIA menu pattern for every menu built on the shared Menu and MenuItem: the menu is a
// `menu`, its rows are `menuitem`s (or say they are checkbox or radio items), and ArrowDown,
// ArrowUp, Home and End move between the rows, also from the button that opened the menu with a
// pointer, which keeps focus. Focus on opening a menu from the keyboard and focus back to its
// button after Escape are lib/overlayFocus.ts's, as for every layer.

const MenuRoleContext = createContext<string | undefined>(undefined);

/** Tells the rows inside a menu surface which role the surface has. */
export const MenuRoleProvider = MenuRoleContext;

const ROW_ROLES: Record<string, string> = { menu: 'menuitem', listbox: 'option' };

/** A menu row's role: the one it names, else `menuitem` in a `menu` and `option` in a `listbox`. */
export const useMenuItemRole = (role: string | undefined): string | undefined => {
  const menuRole = useContext(MenuRoleContext);
  return role ?? (menuRole ? ROW_ROLES[menuRole] : undefined);
};

const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
const NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End']);

/**
 * The rows of `menu` a reader can reach, in order, without those of a menu inside it. A row the
 * menu offers but that cannot run here (`aria-disabled`) stays reachable, as WAI-ARIA asks for
 * disabled menu items, so a screen reader hears it and its reason; a `disabled` button is skipped.
 */
const menuItems = (menu: HTMLElement): HTMLElement[] =>
  Array.from(menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).filter(
    (item) =>
      item.closest('[role="menu"]') === menu &&
      !item.matches(':disabled') &&
      // A row a menu hides (display: none) is skipped; without checkVisibility every row counts.
      (item.checkVisibility?.() ?? true)
  );

const editsText = (element: Element): boolean =>
  element instanceof HTMLTextAreaElement ||
  element instanceof HTMLSelectElement ||
  (element instanceof HTMLInputElement &&
    !['button', 'checkbox', 'radio', 'range', 'reset', 'submit'].includes(element.type)) ||
  (element instanceof HTMLElement && element.isContentEditable);

type NavigationKey = Pick<
  KeyboardEvent,
  'altKey' | 'ctrlKey' | 'defaultPrevented' | 'key' | 'metaKey' | 'shiftKey' | 'target'
> & { preventDefault: () => void };

/**
 * Moves focus between the rows of `menu` for ArrowDown and ArrowUp (wrapping at the ends), Home
 * and End. From outside the rows, ArrowDown and Home go to the first row, ArrowUp and End to the
 * last. Other keys and keys in a text field pass through.
 */
export const moveMenuFocus = (event: NavigationKey, menu: HTMLElement): void => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.shiftKey || !NAVIGATION_KEYS.has(event.key)) return;
  const target = event.target as Element | null;
  if (target && editsText(target)) return;
  const items = menuItems(menu);
  if (items.length === 0) return;
  const current = items.findIndex((item) => !!target && item.contains(target));
  const last = items.length - 1;
  let next: number;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = last;
  else if (event.key === 'ArrowDown') next = current < 0 || current === last ? 0 : current + 1;
  else next = current <= 0 ? last : current - 1;
  event.preventDefault();
  items[next]?.focus();
};

/**
 * The last press anywhere in the page, whether its click has come yet, and the surface it opened.
 */
let lastPress:
  | { target: Element; at: number; clicked: boolean; opened?: { current: HTMLElement | null } }
  | undefined;
const PRESS_MS = 1_000;
const BUTTON_SELECTOR = 'button, [role="button"], a[href]';

// Presses are followed from the start, so the press that opens the first menu counts too.
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (event.target instanceof Element) {
        lastPress = { target: event.target, at: performance.now(), clicked: false };
      }
    },
    true
  );
  window.addEventListener(
    'click',
    () => {
      if (lastPress) lastPress.clicked = true;
    },
    true
  );
}

/**
 * Keeps a menu closed when a press on the button that opened it closes it. The menu's focus trap
 * closes it as the press starts, a click outside it; the click that ends the press then reaches
 * the button, which would open it again. That one click is dropped, so each press decides once.
 * The click tells, not where the press began: on a touch screen the press lands on a layer over
 * the button, even past the button's box, where a finger still reaches the button (its 44 px
 * touch area). Only trigger-opened surfaces can claim a press, regardless of ARIA role.
 * A press opens at most one such surface, the first that shows after it.
 */
const useButtonPressCloses = (
  element: { current: HTMLElement | null },
  ownsTriggerPress: boolean
) => {
  useEffect(() => {
    if (!ownsTriggerPress) return undefined;
    const opened = performance.now();
    const press = lastPress;
    const fromPress =
      press &&
      (!press.opened || press.opened === element) &&
      opened - press.at < PRESS_MS &&
      !element.current?.contains(press.target);
    const button = fromPress ? press.target.closest(BUTTON_SELECTOR) : null;
    if (!press || !button) return undefined;
    press.opened = element;
    return () => {
      const closing = lastPress;
      if (!closing || closing.at <= opened || closing.clicked) return;
      if (performance.now() - closing.at > PRESS_MS) return;
      // Only the click that ends this press, and only on the button: the next press, or this
      // press's click anywhere, ends the watch.
      const stop = () => {
        window.removeEventListener('click', drop, true);
        window.removeEventListener('pointerdown', stop, true);
        window.clearTimeout(timer);
      };
      const drop = (event: MouseEvent) => {
        // Keyboard and assistive clicks do not consume the pending pointer suppression.
        if (event.detail === 0) return;
        stop();
        if (!(event.target instanceof Node) || !button.contains(event.target)) return;
        event.stopPropagation();
        event.preventDefault();
      };
      window.addEventListener('click', drop, true);
      window.addEventListener('pointerdown', stop, true);
      const timer = window.setTimeout(stop, PRESS_MS);
    };
  }, [element, ownsTriggerPress]);
};

/**
 * Only a `menu` gets the roles and keys, and a trigger-owned surface handles the closing press
 * on its button. Returns a ref that also fills `forwardedRef`, and the caller's key handler
 * wrapped with the menu's own.
 */
export const useMenuBehaviour = <T extends HTMLElement>(
  role: string | undefined,
  forwardedRef: Ref<T> | undefined,
  onKeyDown: KeyboardEventHandler<T> | undefined,
  ownsTriggerPress = true
) => {
  const isMenu = role === 'menu';
  const element = useRef<T | null>(null);

  const ref: RefCallback<T> = useCallback(
    (node: T | null) => {
      element.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) (forwardedRef as { current: T | null }).current = node;
    },
    [forwardedRef]
  );

  useButtonPressCloses(element, ownsTriggerPress);

  // A menu opened with a pointer leaves focus where it was (its button, or the page); the arrow
  // keys there go into the menu. They are heard before the page's own handlers, since a sidebar
  // row that can be dragged keeps its buttons' keys to itself.
  useEffect(() => {
    const menu = element.current;
    if (!isMenu || !menu) return undefined;
    const opener = document.activeElement;
    const enter = (event: KeyboardEvent) => {
      const { target } = event;
      if (target !== opener && target !== document.body) return;
      if (target instanceof Node && menu.contains(target)) return;
      moveMenuFocus(event, menu);
    };
    document.addEventListener('keydown', enter, true);
    return () => document.removeEventListener('keydown', enter, true);
  }, [isMenu]);

  return {
    ref,
    onKeyDown: (event: ReactKeyboardEvent<T>) => {
      onKeyDown?.(event);
      // A list a row opened in a portal (the tag picker in a thread's menu) keeps its keys, which
      // React hands on to this menu too.
      if (isMenu && event.currentTarget.contains(event.target as Node)) {
        moveMenuFocus(event, event.currentTarget);
      }
    },
  };
};
