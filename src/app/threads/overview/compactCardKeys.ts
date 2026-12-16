import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { tabbablesOf } from '../../lib/overlayFocus';

/** The button of a Compact room card (room overview or Thread Board column) that opens its thread. */
const COMPACT_ROOM_CARD_SELECTOR = '[data-compact-room-view] [data-thread-root-id]';
const VIEW_SELECTOR = '[data-compact-room-view], [data-space-threads-list]';
export const compactViewOf = (element: EventTarget | null | undefined) =>
  typeof Element !== 'undefined' && element instanceof Element
    ? element.closest<HTMLElement>(VIEW_SELECTOR)
    : null;

const CARD_SELECTOR = `${COMPACT_ROOM_CARD_SELECTOR}, [data-space-threads-list] [data-thread-root-id]`;

export type CompactCardAction = (button: HTMLButtonElement) => boolean;
export type CompactCardFocusTarget = 'last' | CompactCardAction;

/** The full keyboard order and focus command for each mounted Compact scroller. */
export const compactCardNavigation = new WeakMap<
  Element,
  {
    ids: readonly string[];
    idOf?: (card: HTMLElement) => string | undefined;
    focus: (id: string | undefined, target?: CompactCardFocusTarget) => boolean;
  }
>();

export const navigationIn = (root: HTMLElement | null) => {
  const view = root?.closest(VIEW_SELECTOR) ?? root?.querySelector(VIEW_SELECTOR);
  return view ? compactCardNavigation.get(view) : undefined;
};

/**
 * Marks a card the keys focused. A browser shows `:focus-visible` on a script's focus only after
 * a plain key: after a chord (⌘ or Ctrl, Alt and an arrow) that follows a click it shows none, so
 * the card's styles draw the ring for this mark as well.
 */
export const KEY_FOCUS_ATTRIBUTE = 'data-key-focus';

export const isKeyboardFocus = (element: Element): boolean => {
  if (element.hasAttribute(KEY_FOCUS_ATTRIBUTE)) return true;
  try {
    return element.matches(':focus-visible');
  } catch {
    return true;
  }
};

/** Moves the keyboard's focus to `card`, and shows it there. False without a card. */
export const focusCompactCard = (
  card: HTMLElement | undefined,
  options?: FocusOptions
): boolean => {
  if (!card) return false;
  card.setAttribute(KEY_FOCUS_ATTRIBUTE, '');
  card.focus(options);
  if (card.ownerDocument.activeElement !== card) {
    card.removeAttribute(KEY_FOCUS_ATTRIBUTE);
    return false;
  }
  // Until the focus moves on: a window that loses the focus blurs the card too, which keeps it.
  const onBlur = () => {
    if (card.ownerDocument.activeElement === card) return;
    card.removeAttribute(KEY_FOCUS_ATTRIBUTE);
    card.removeEventListener('blur', onBlur);
  };
  card.addEventListener('blur', onBlur);
  return true;
};

export const compactCardControl = (card?: HTMLElement, target?: CompactCardFocusTarget) => {
  if (!target) return card;
  const shell = card?.closest('[data-scroll-anchor]');
  if (!shell) return undefined;
  if (target === 'last') return tabbablesOf(shell).at(-1);
  return Array.from(
    shell.querySelectorAll<HTMLButtonElement>('button:enabled:not([aria-disabled="true"])')
  ).find(target);
};

/** Focus a particular control on the card, falling back to the primary button. */
export const focusCompactCardAt = (
  card: HTMLElement | undefined,
  target?: CompactCardFocusTarget,
  scroll = false
): boolean => {
  if (!card) return false;
  const action = compactCardControl(card, target);
  if (action && action !== card) {
    if (scroll || target !== 'last') action.scrollIntoView?.({ block: 'nearest' });
    if (focusCompactCard(action)) return true;
  }
  if (scroll) card.scrollIntoView?.({ block: 'nearest' });
  return focusCompactCard(card);
};

/** The Compact cards under `root`, in the order they show; not one that is fading out (inert). */
export const compactCardsIn = (root: ParentNode | null | undefined): HTMLElement[] =>
  Array.from(root?.querySelectorAll<HTMLElement>(CARD_SELECTOR) ?? []).filter(
    (card) => !card.closest('[inert]')
  );

export const compactCardKey = (
  card: HTMLElement,
  idOf?: (card: HTMLElement) => string | undefined
): string => idOf?.(card) ?? card.dataset.threadRootId ?? '';

const controlMatcher = (element: Element, matchLabel: boolean): CompactCardAction | undefined => {
  if (element.tagName !== 'BUTTON') return undefined;
  const attr = element.getAttributeNames().find((name) => name.startsWith('data-compact-thread-'));
  if (attr) return (button) => button.hasAttribute(attr);
  const label = matchLabel && element.getAttribute('aria-label');
  return label ? (button) => button.getAttribute('aria-label') === label : undefined;
};

export const captureCompactCardFocus = (
  element: Element,
  idOf?: (card: HTMLElement) => string | undefined,
  { matchLabel = true } = {}
) => {
  const card =
    element.closest<HTMLElement>('[data-thread-root-id]') ??
    element.closest('[data-scroll-anchor]')?.querySelector<HTMLElement>('[data-thread-root-id]');
  if (!card) return undefined;
  const id = compactCardKey(card, idOf);
  const action = element === card ? undefined : controlMatcher(element, matchLabel);
  return id ? { card, id, action } : undefined;
};

export const findCompactCard = (root: HTMLElement | null, id: string): HTMLElement | undefined => {
  const idOf = navigationIn(root)?.idOf;
  return compactCardsIn(root).find((card) => compactCardKey(card, idOf) === id);
};

/** The area that scrollIntoView aims for, clear of the measured floating bars. */
export const compactScrollBounds = (view: HTMLElement) => {
  const { top, right, bottom, left } = view.getBoundingClientRect();
  const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(view);
  return {
    top: top + (Number.parseFloat(scrollPaddingTop) || 0),
    right,
    bottom: bottom - (Number.parseFloat(scrollPaddingBottom) || 0),
    left,
  };
};

/** The clipping edges shared by live cards and snapshots painted outside the scrollers. */
export const compactCardClipBounds = (element: HTMLElement, view: HTMLElement) => {
  const rects = [
    compactScrollBounds(view),
    element.closest('[data-compact-column-body]')?.getBoundingClientRect(),
    element.closest('[data-compact-columns-board], [data-thread-board]')?.getBoundingClientRect(),
  ].filter((rect) => rect !== undefined);
  return {
    top: Math.max(...rects.map(({ top }) => top)),
    right: Math.min(...rects.map(({ right }) => right)),
    bottom: Math.min(...rects.map(({ bottom }) => bottom)),
    left: Math.max(...rects.map(({ left }) => left)),
  };
};

/** Not a nested control, a parked card or one that remains mounted behind glass. */
export const isVisibleCompactCard = (
  card: Element | null | undefined,
  view: HTMLElement,
  boundsElement?: HTMLElement
): card is HTMLElement => {
  if (
    !(card instanceof HTMLElement) ||
    !card.matches('button[data-thread-root-id]:enabled:not([aria-disabled="true"])') ||
    compactViewOf(card) !== view ||
    card.closest('[inert], [hidden], [aria-hidden="true"]') ||
    card.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false
  )
    return false;
  return isCompactCardInViewport(boundsElement ?? card, view);
};

export const isCompactCardInViewport = (element: HTMLElement, view: HTMLElement): boolean => {
  const { top, right, bottom, left } = compactCardClipBounds(element, view);
  const rect = element.getBoundingClientRect();
  return (
    Math.max(top, rect.top) < Math.min(bottom, rect.bottom) &&
    Math.max(left, rect.left) < Math.min(right, rect.right)
  );
};

/** The Compact room card that has the keyboard's focus, under `root` when one is given. */
export const focusedCompactCard = (root?: Node | null): HTMLElement | undefined => {
  if (typeof document === 'undefined' || root === null) return undefined;
  const focused = document.activeElement;
  const card = focused instanceof HTMLElement && focused.matches(COMPACT_ROOM_CARD_SELECTOR);
  return card && (root === undefined || root.contains(focused)) ? focused : undefined;
};

/** The first card below the floating header, which a card scrolled under it is not. */
const firstCardInView = (cards: readonly HTMLElement[]): HTMLElement | undefined => {
  const view = compactViewOf(cards[0]);
  if (!view) return cards[0];
  const { top } = compactScrollBounds(view);
  return cards.find((card) => card.getBoundingClientRect().top >= top - 1) ?? cards[0];
};

/** Focuses a logical neighbour, including one outside the mounted window. */
export const focusCardBeside = (
  root: HTMLElement | null,
  id: string | undefined,
  step: -1 | 0 | 1,
  exact = false
): boolean => {
  const navigation = navigationIn(root);
  const index = id === undefined ? -1 : (navigation?.ids.indexOf(id) ?? -1);
  if (navigation && index >= 0) {
    return navigation.focus(navigation.ids[index + step] ?? navigation.ids[index]);
  }
  return exact ? false : focusCompactCard(firstCardInView(compactCardsIn(root)));
};

/**
 * On a focused card, the up and down arrows, Home and End move the focus between the cards. A
 * card's own buttons and every chord keep their keys.
 */
export const handleCardArrowKey = (event: ReactKeyboardEvent<HTMLElement>): void => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const { key, target } = event;
  if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return;
  const navigation = navigationIn(event.currentTarget);
  const at = navigation?.ids.indexOf(compactCardKey(target as HTMLElement, navigation.idOf)) ?? -1;
  if (!navigation || at < 0 || !compactCardsIn(event.currentTarget).includes(target as HTMLElement))
    return;
  event.preventDefault();
  const next = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: navigation.ids.length - 1 }[key];
  navigation.focus(navigation.ids[next]);
};
