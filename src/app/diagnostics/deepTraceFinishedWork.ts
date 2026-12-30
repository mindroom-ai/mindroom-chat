export const FINISHED_WORK_CONTACT_EVENT = 'interaction.finished_work.contact';

const MESSAGE = '[data-message-id]';
const CONTACT_FLAGS = new Set([
  'expanded',
  'toggle_contact',
  'opening',
  'closing',
  'nested_disclosure_open',
  'trailing_work_element',
]);
const CONTACT_OFFSETS = new Set([
  'seam_to_inner_bottom_px',
  'inner_to_grid_bottom_px',
  'grid_to_wrapper_bottom_px',
  'wrapper_to_answer_top_px',
]);
const MAX_OFFSET_PX = 100_000;

export const sanitizeFinishedWorkContact = (data: Readonly<Record<string, unknown>>) => {
  const fields: Record<string, boolean | number> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'boolean' && CONTACT_FLAGS.has(key)) fields[key] = value;
    if (typeof value === 'number' && Number.isFinite(value) && CONTACT_OFFSETS.has(key)) {
      fields[key] = Math.max(-MAX_OFFSET_PX, Math.min(MAX_OFFSET_PX, Math.round(value))) || 0;
    }
  }
  return Object.keys(fields).length ? fields : undefined;
};

const nextContent = (element: Element): Node | null => {
  for (let node = element.nextSibling; node; node = node.nextSibling) {
    if (node.nodeType === Node.COMMENT_NODE) continue;
    // Markdown can leave many separate whitespace nodes. A nonbreaking space is not ignorable.
    if (node.nodeType === Node.TEXT_NODE && !/[^ \t\r\n\f]/.test(node.nodeValue ?? '')) continue;
    return node;
  }
  return null;
};

const readSpacing = (inner: Element, grid: Element, wrapper: Element) => {
  const answer = nextContent(wrapper);
  if (
    !(answer instanceof HTMLParagraphElement) ||
    answer.matches(MESSAGE) ||
    answer.querySelector(MESSAGE)
  )
    return;
  const seam = Array.from(inner.querySelectorAll('[data-compaction-seam]')).at(-1);
  if (!seam) return;
  const seamRect = seam.getBoundingClientRect();
  const answerRect = answer.getBoundingClientRect();
  if (!(seamRect.height > 0 && answerRect.height > 0)) return;

  let trailing: Node | null = null;
  for (let box: Element | null = seam; box && box !== inner && !trailing; box = box.parentElement) {
    trailing = nextContent(box);
  }
  // Round relative edges first so their signed differences add up through clipping and margins.
  const fromSeam = (edge: number) => Math.round(edge - seamRect.bottom);
  const innerBottom = fromSeam(inner.getBoundingClientRect().bottom);
  const gridBottom = fromSeam(grid.getBoundingClientRect().bottom);
  const wrapperBottom = fromSeam(wrapper.getBoundingClientRect().bottom);
  const answerTop = fromSeam(answerRect.top);
  if (![innerBottom, gridBottom, wrapperBottom, answerTop].every(Number.isFinite)) return;
  return {
    // This describes DOM structure, not whether every pixel below the seam is empty.
    ...(!(trailing instanceof Text) && { trailing_work_element: trailing instanceof Element }),
    seam_to_inner_bottom_px: innerBottom,
    inner_to_grid_bottom_px: gridBottom - innerBottom,
    grid_to_wrapper_bottom_px: wrapperBottom - gridBottom,
    wrapper_to_answer_top_px: answerTop - wrapperBottom,
  };
};

export const readFinishedWorkContact = (hit: Element) => {
  const message = hit.closest(MESSAGE);
  if (!message) return;
  const [toggle, other] = Array.from(message.querySelectorAll('button[data-work-fold]')).filter(
    (button) => button.closest(MESSAGE) === message
  );
  const wrapper = toggle?.parentElement;
  const body = wrapper?.parentElement;
  if (!toggle || other || !wrapper?.matches('div') || wrapper === message || !body) return;
  // The body or an ancestor can itself be the hit in space between its children.
  if (!body.contains(hit) && !hit.contains(body)) return;
  // FinishedWorkFold renders the toggle, animated grid and inner box in this order.
  if (wrapper.firstElementChild !== toggle) return;
  const ariaExpanded = toggle.getAttribute('aria-expanded');
  if (ariaExpanded !== 'true' && ariaExpanded !== 'false') return;
  const expanded = ariaExpanded === 'true';
  const grid = toggle.nextElementSibling;
  const motion = grid?.getAttribute('data-motion') ?? undefined;
  const opening = motion === 'opening';
  const closing = motion === 'closing';
  if ((motion !== undefined && !opening && !closing) || (opening && !expanded)) return;
  if ((expanded || closing) !== !!grid || (closing && expanded)) return;
  const state = { expanded, toggle_contact: toggle.contains(hit), opening, closing };
  if (!grid) return state;
  const inner = grid.firstElementChild;
  if (!grid.matches('div') || grid.nextElementSibling || !inner?.matches('div')) return;
  if (inner.nextElementSibling || inner.querySelector(MESSAGE)) return state;
  return {
    ...state,
    nested_disclosure_open: !!inner.querySelector('button[aria-expanded="true"],details[open]'),
    ...readSpacing(inner, grid, wrapper),
  };
};
