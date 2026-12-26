import type { TFunction } from 'i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { config } from 'folds';
import { resolveThreadPrimaryPresentation } from '../event-store/threads/threadPresentation';
import type { PreviousThreadFrame } from '../routes/roomNavigateState';
import * as bannerCss from '../threads/ThreadContextBanner.css';
import { getThreadRootTitle } from '../threads/ThreadRootTitle';
import { revealDirectionControls } from '../ui/directional';
import * as css from './previousThreadPreview.css';

// Keep the title's layout ancestors and the generic back button, not plugin or thread state.
const cloneChrome = (node: Element, label: Element, text: string, back?: Element | null) => {
  const copy = node.cloneNode(node === back) as HTMLElement;
  if (node === label) copy.textContent = text;
  copy.classList.remove(bannerCss.SummaryTextChanged, bannerCss.StackedPhoneTitleRow);
  for (const child of node.children) {
    if (child.contains(label) || child.contains(back ?? null)) {
      copy.append(cloneChrome(child, label, text, back));
    } else if (child.classList.contains(bannerCss.EyebrowRow)) copy.append(child.cloneNode(false));
  }
  return copy;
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
  const rootTitle = room && presentation && getThreadRootTitle(room, presentation, t);
  const title = revealDirectionControls(
    presentation?.summaryText || rootTitle || t('mindroomUi.recent-threads.summary.thread')
  );
  backdrop.setAttribute('data-thread-swipe-preview', '');
  backdrop.inert = true;
  backdrop.classList.add(css.Preview);
  const shell = outgoing?.querySelector('[data-room-header]');
  const heading = shell?.querySelector('h1');
  const banner = outgoing?.querySelector('[data-thread-context-banner]');
  const label = banner?.querySelector(
    '[data-thread-context-summary], [data-thread-context-root-title]'
  );
  const bannerRect = banner?.getBoundingClientRect();
  if (!room || !shell || !heading || !banner || !label || !bannerRect?.height) {
    backdrop.textContent = title;
    backdrop.dir = 'auto';
    return;
  }

  const editor = outgoing?.querySelector('[data-room-footer] [data-editor-layout]')?.parentElement;
  const bounds = backdrop.getBoundingClientRect();
  const headerRect = shell.getBoundingClientRect();
  const editorRect = editor?.getBoundingClientRect();
  const { direction, fontSize } = getComputedStyle(backdrop);
  const place = (copy: HTMLElement, rect: DOMRect, part: 'room' | 'thread' | 'composer') => {
    for (const el of [copy, ...copy.querySelectorAll('*')]) {
      for (const name of el.getAttributeNames()) {
        if (/^(id$|title$|data-(?!directional$))/.test(name)) el.removeAttribute(name);
      }
    }
    copy.setAttribute('data-preview-part', part);
    copy.style.margin = '0';
    copy.style.inlineSize = `${rect.width}px`;
    copy.style.flexShrink = '0';
    copy.style.marginInlineStart = `${direction === 'rtl' ? bounds.right - rect.right : rect.left - bounds.left}px`;
    if (part === 'composer') {
      copy.style.marginBlockEnd = `${Math.max(0, bounds.bottom - rect.bottom)}px`;
      copy.style.blockSize = `min(${rect.height}px, max(48px, 1.625rem + ${config.lineHeight.T400}))`;
    } else copy.style.marginBlockStart = `${Math.max(0, rect.top - bounds.top)}px`;
    backdrop.append(copy);
  };
  place(cloneChrome(shell, heading, revealDirectionControls(room.name)), headerRect, 'room');
  const back = banner.querySelector(`.${bannerCss.TitleRow} > button`);
  const bar = cloneChrome(banner, label, title, back);
  bar.className = bannerCss.Banner;
  place(bar, bannerRect, 'thread');

  const make = (className: string) =>
    Object.assign(backdrop.ownerDocument.createElement('div'), { className });
  const messages = make(css.Messages);
  // A message group is at least about 5.5rem tall. Only render enough to cover the phone.
  const groups = Math.ceil(bounds.height / ((Number.parseFloat(fontSize) || 16) * 5.5));
  for (let group = 0; group < groups; group += 1) {
    const widths = group % 2 ? [100, 22, 86, 61] : [100, 28, 94, 84, 48];
    const message = make(css.Message);
    for (const width of widths) {
      const mark = make(css.Mark);
      if (width === 100) mark.setAttribute('data-preview-part', 'avatar');
      mark.style.inlineSize = `${width}%`;
      message.append(mark);
    }
    messages.append(message);
  }
  backdrop.append(messages);
  if (editor && editorRect?.height)
    place(editor.cloneNode(false) as HTMLElement, editorRect, 'composer');
};
