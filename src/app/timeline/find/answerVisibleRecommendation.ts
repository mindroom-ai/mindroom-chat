const CARD = '[data-question-answerable]';
const IDLE_EDITOR = '[data-question-composer="idle"] [data-slate-editor="true"]';
const READING_ROW = '[data-message-reading-row]';
const CONTROL =
  'button, a[href], input, textarea, select, summary, [contenteditable], [role="button"], [role="link"], [tabindex]';
const HIDDEN = '[inert], [hidden], [aria-hidden="true"]';

/** Only the owned timeline can turn the chord into an ordinary option click. */
export function answerVisibleRecommendation(
  pane: HTMLElement,
  scroll: HTMLElement | null,
  timeline: HTMLElement | null,
  readingOrigin: Element | null
): boolean {
  if (
    !scroll ||
    scroll.closest(HIDDEN) ||
    pane.querySelector('[data-question-composer="busy"], [data-approvals-bar]')
  )
    return false;
  // On WebKit, clicking a control can leave focus on body rather than the clicked control.
  if (readingOrigin && !readingOrigin.closest(IDLE_EDITOR)) {
    const control = readingOrigin.closest(CONTROL);
    if (
      !scroll.contains(readingOrigin) ||
      readingOrigin.closest(HIDDEN) ||
      (control && control !== scroll && control !== timeline && !control.matches(READING_ROW))
    )
      return false;
  }
  const { activeElement: focus, body } = document;
  const focusedCard = focus?.matches('button[aria-pressed]') ? focus.closest(CARD) : null;
  if (
    focus !== body &&
    focus !== timeline &&
    focus !== scroll &&
    !focusedCard &&
    !focus?.matches(IDLE_EDITOR) &&
    !(focus?.matches(READING_ROW) && scroll.contains(focus) && !focus.closest(HIDDEN))
  )
    return false;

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
  if (!button || !visible(button)) return false;
  const rect = button.getBoundingClientRect();
  if (rect.left < left || rect.right > right || rect.top < top || rect.bottom > bottom)
    return false;
  // Timelines extend under the floating composer, sticky header, and side panels. A rectangle
  // alone isn't proof that the actual button is reachable.
  const hit = document.elementFromPoint?.(
    (rect.left + rect.right) / 2,
    (rect.top + rect.bottom) / 2
  );
  if (!button.contains(hit ?? null)) return false;
  button.click();
  return true;
}
