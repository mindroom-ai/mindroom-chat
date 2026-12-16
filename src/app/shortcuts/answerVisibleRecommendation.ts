const PANE = '[data-conversation-pane]';
const ACTIVE = '[data-conversation-pane="active"]';
const CARD = '[data-question-answerable]';
const IDLE_EDITOR = '[data-question-composer="idle"] [data-slate-editor="true"]';
const READING_SURFACE = '[data-message-reading-row], [data-thread-context-banner]';
const CONTROL =
  'button, a[href], input, textarea, select, summary, [contenteditable], [role="button"], [role="link"], [tabindex]';
const HIDDEN = '[inert], [hidden], [aria-hidden="true"]';

export const isIndirectReadingFocus = (focus: Element, interaction: Element): boolean =>
  focus.matches(READING_SURFACE) && interaction.closest(CONTROL) !== focus;

const onlyVisiblePane = () => {
  const [first, second] = [...document.querySelectorAll(ACTIVE)].filter(
    (pane) => !pane.closest(HIDDEN)
  );
  return second ? undefined : first;
};

/** Only the conversation holding focus or reading interaction may act, never a neighboring pane. */
export function answerVisibleRecommendation(
  lastInteraction: Element | null,
  isCurrent: (card: Element) => boolean
): boolean {
  const { activeElement: focus, body } = document;
  if (focus && lastInteraction && isIndirectReadingFocus(focus, lastInteraction)) return false;
  const origin = focus === body ? lastInteraction : focus;
  // With no input yet, only a single active pane can own the chord.
  const pane = origin ? origin.closest(PANE) : onlyVisiblePane();
  if (!pane?.isConnected || !pane.matches(ACTIVE) || pane.closest(HIDDEN)) return false;
  const scroll = pane.querySelector('[data-message-scrollport]');
  if (
    !scroll ||
    scroll.closest(PANE) !== pane ||
    scroll.closest(HIDDEN) ||
    pane.querySelector('[data-question-composer="busy"], [data-approvals-bar]')
  )
    return false;
  const focusedCard = focus?.matches('button:enabled[aria-pressed]') ? focus.closest(CARD) : null;
  if (origin) {
    const control = origin.closest(CONTROL);
    const reading =
      origin === scroll.parentElement ||
      (scroll.contains(origin) && (control === scroll || control?.matches(READING_SURFACE)));
    if (origin.closest(HIDDEN) || !(reading || focusedCard || origin.matches(IDLE_EDITOR)))
      return false;
  }

  const viewport = scroll.getBoundingClientRect();
  const left = Math.max(viewport.left, 0);
  const right = Math.min(viewport.right, document.documentElement.clientWidth);
  const top = Math.max(viewport.top, 0);
  const bottom = Math.min(viewport.bottom, document.documentElement.clientHeight);
  const visible = (node: Element) => {
    const rect = node.getBoundingClientRect();
    return (
      rect.left < right &&
      rect.right > left &&
      rect.top < bottom &&
      rect.bottom > top &&
      rect.width > 0 &&
      rect.height > 0 &&
      !node.closest(HIDDEN) &&
      node.checkVisibility?.({ opacityProperty: true, contentVisibilityAuto: true }) !== false &&
      getComputedStyle(node).visibility === 'visible'
    );
  };
  const cards = Array.from(scroll.querySelectorAll(CARD)).filter(visible);
  const card = focusedCard
    ? cards.find((node) => node === focusedCard)
    : cards.length === 1
      ? cards[0]
      : undefined;
  const button = card?.querySelector<HTMLButtonElement>(
    'button[data-question-recommended]:enabled'
  );
  if (!card || !button || !visible(button)) return false;
  const rect = button.getBoundingClientRect();
  if (rect.left < left || rect.right > right || rect.top < top || rect.bottom > bottom)
    return false;
  // Timelines extend under the floating composer, sticky header, and side panels. A rectangle
  // alone isn't proof that the actual button is reachable.
  const hit = document.elementFromPoint?.(
    (rect.left + rect.right) / 2,
    (rect.top + rect.bottom) / 2
  );
  if (!button.contains(hit ?? null) || !isCurrent(card)) return false;
  button.click();
  return true;
}
