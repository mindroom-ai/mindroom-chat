import type { TFunction } from 'i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { resolveThreadPrimaryPresentation } from '../event-store/threads/threadPresentation';
import type { PreviousThreadFrame } from '../routes/roomNavigateState';
import * as bannerCss from '../threads/ThreadContextBanner.css';
import { getThreadRootTitle } from '../threads/ThreadRootTitle';
import { revealDirectionControls } from '../ui/directional';
import * as css from './previousThreadPreview.css';

// Clone only the chrome we can reuse, not arbitrary controls or plugin contents.
const cloneChrome = <T extends Element>(node: T, ...keep: (Element | null)[]): T => {
  const copy = node.cloneNode(keep.includes(node)) as T;
  if (!keep.includes(node)) {
    for (const child of node.children) {
      if (keep.some((leaf) => child.contains(leaf))) copy.append(cloneChrome(child, ...keep));
    }
  }
  return copy;
};

const markPart = (node: HTMLElement, part: string) => {
  for (const child of [node, ...node.querySelectorAll('*')]) {
    for (const name of child.getAttributeNames()) {
      if (/^(id$|title$|data-(?!directional$))/.test(name)) child.removeAttribute(name);
    }
  }
  node.setAttribute('data-preview-part', part);
};

export const fillPreviousThreadPreview = (
  backdrop: HTMLElement,
  mx: MatrixClient,
  { roomId, threadId }: PreviousThreadFrame,
  t: TFunction,
  outgoing?: Element | null
) => {
  const room = mx.getRoom(roomId);
  const thread = room?.getThread(threadId);
  const rootEvent = thread?.rootEvent ?? room?.findEventById(threadId);
  const presentation =
    room && resolveThreadPrimaryPresentation({ room, thread, threadRootId: threadId, rootEvent });
  const primary =
    presentation?.summaryText ||
    (room && presentation && getThreadRootTitle(room, presentation, t));
  const title = primary
    ? revealDirectionControls(primary)
    : t('mindroomUi.recent-threads.summary.thread');
  backdrop.setAttribute('data-thread-swipe-preview', '');
  backdrop.inert = true;
  backdrop.classList.add(css.Preview);
  const make = (className: string) => {
    const node = backdrop.ownerDocument.createElement('div');
    node.className = className;
    return node;
  };
  const shell = outgoing?.querySelector<HTMLElement>('[data-room-header]');
  const heading = shell?.querySelector('h1');
  const banner = outgoing?.querySelector<HTMLElement>('[data-thread-context-banner]');
  const row = banner?.querySelector(`.${bannerCss.TitleRow}`);
  const labelHook = '[data-thread-context-summary], [data-thread-context-root-title]';
  const label = row?.querySelector(labelHook);
  const bannerRect = banner?.getBoundingClientRect();
  const fallback = make(css.Header);
  fallback.dir = 'auto';
  fallback.textContent = title;
  const messages = make(css.Messages);
  backdrop.append(fallback, messages);
  if (room?.name && shell && heading && banner && row && label && bannerRect?.height) {
    const bounds = backdrop.getBoundingClientRect();
    const rtl = getComputedStyle(backdrop).direction === 'rtl';
    const align = (node: HTMLElement, rect: DOMRect) => {
      node.style.inlineSize = `${rect.width}px`;
      node.style.marginInlineStart = `${rtl ? bounds.right - rect.right : rect.left - bounds.left}px`;
    };
    const header = cloneChrome(shell, heading);
    const name = header.querySelector('h1');
    if (name) name.textContent = revealDirectionControls(room.name);
    markPart(header, 'room');
    header.style.insetBlockStart = `${Math.max(0, shell.getBoundingClientRect().top - bounds.top)}px`;
    backdrop.append(header);
    const bar = cloneChrome(banner, label, row.querySelector(':scope > button'));
    bar.className = bannerCss.Banner;
    bar.querySelector(`.${bannerCss.TitleRow}`)?.classList.remove(bannerCss.StackedPhoneTitleRow);
    const copiedTitle = bar.querySelector(labelHook);
    if (copiedTitle) {
      copiedTitle.classList.remove(bannerCss.SummaryTextChanged);
      copiedTitle.textContent = title;
      copiedTitle.parentElement?.style.setProperty('margin-block-start', '0');
    }
    markPart(bar, 'thread');
    bar.style.margin = '0';
    align(bar, bannerRect);
    bar.style.marginBlockStart = `${Math.max(0, bannerRect.top - bounds.top)}px`;
    fallback.replaceWith(bar);
    const editorGrid = outgoing?.querySelector('[data-room-footer] [data-editor-layout]');
    const rect = editorGrid?.parentElement?.getBoundingClientRect();
    if (rect?.height) {
      const outline = make(css.Composer);
      align(outline, rect);
      outline.style.blockSize = `${rect.height}px`;
      outline.style.marginBlockEnd = `${Math.max(0, bounds.bottom - rect.bottom)}px`;
      backdrop.append(outline);
    }
  }
  for (let i = 0; i < 20; i += 1) messages.append(make(css.Message));
};
