import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { isComposingKey } from '../../lib/keyboard';
import { tabbablesOf } from '../../lib/overlayFocus';
import { usesCommandKey } from '../../shortcuts/shortcuts';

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
    prepareEnd?: () => void;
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

/** Not a nested control, a parked card or one that remains mounted behind glass. */
export const isVisibleCompactCard = (
  card: Element | null | undefined,
  view: HTMLElement
): card is HTMLElement => {
  if (
    !(card instanceof HTMLElement) ||
    !card.matches('button[data-thread-root-id]:enabled:not([aria-disabled="true"])') ||
    compactViewOf(card) !== view ||
    card.closest('[inert], [hidden], [aria-hidden="true"]') ||
    card.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false
  )
    return false;
  const rects = [
    compactScrollBounds(view),
    card.getBoundingClientRect(),
    card.closest('[data-compact-column-body]')?.getBoundingClientRect(),
    card.closest('[data-compact-columns-board], [data-thread-board]')?.getBoundingClientRect(),
  ].filter((rect) => rect !== undefined);
  return (
    Math.max(...rects.map(({ top }) => top)) < Math.min(...rects.map(({ bottom }) => bottom)) &&
    Math.max(...rects.map(({ left }) => left)) < Math.min(...rects.map(({ right }) => right))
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

/** Enters the visible list, revealing the focused card if it is clipped. */
export const focusFirstVisibleCompactCard = (view: HTMLElement): boolean =>
  focusCompactCardAt(
    firstCardInView(compactCardsIn(view).filter((card) => isVisibleCompactCard(card, view))),
    undefined,
    true
  );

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
  if (key === 'End') navigation.prepareEnd?.();
  navigation.focus(navigation.ids[next]);
};

/** Finish a projected view's End before native scrolling can aim at an estimated extent. */
export const handleProjectedViewEnd = (event: ReactKeyboardEvent<HTMLElement>): void => {
  const { currentTarget: view, target, key, ctrlKey, metaKey } = event;
  const plainEnd = key === 'End' && !ctrlKey && !metaKey;
  const alias =
    (key === 'ArrowDown' && metaKey && !ctrlKey && usesCommandKey()) ||
    (key === 'End' && ctrlKey && !metaKey && !usesCommandKey());
  if (
    event.defaultPrevented ||
    (!plainEnd && !alias) ||
    event.altKey ||
    event.shiftKey ||
    isComposingKey(event) ||
    !(target instanceof HTMLElement) ||
    compactViewOf(target) !== view
  )
    return;
  // Plain End stays with the existing card and track handlers.
  const button =
    target.matches('button[type="button"]:enabled') &&
    (alias || !target.hasAttribute('data-thread-root-id'));
  const track = alias && target.parentElement === view && target.matches('[role="scrollbar"]');
  if (target !== view && !button && !track) return;
  if (
    target.closest(
      'dialog, [role="dialog"], [role="menu"], [contenteditable]:not([contenteditable="false"])'
    )
  )
    return;
  for (
    let parent = target.parentElement;
    target !== view && parent && parent !== view;
    parent = parent.parentElement
  ) {
    if (
      /^(auto|scroll)$/.test(getComputedStyle(parent).overflowY) &&
      parent.scrollHeight > parent.clientHeight
    )
      return;
  }
  const prepareEnd = compactCardNavigation.get(view)?.prepareEnd;
  if (!prepareEnd) return;
  event.preventDefault();
  prepareEnd();
  view.scrollTop = view.scrollHeight - view.clientHeight;
};
