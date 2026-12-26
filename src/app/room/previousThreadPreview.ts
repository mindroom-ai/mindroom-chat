import type { TFunction } from 'i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { resolveThreadPrimaryPresentation } from '../event-store/threads/threadPresentation';
import { MessageOptionsButton } from '../messages/styles.css';
import type { PreviousThreadFrame } from '../routes/roomNavigateState';
import * as bannerCss from '../threads/ThreadContextBanner.css';
import { getThreadRootTitle } from '../threads/ThreadRootTitle';
import { ownDirectionBlock, revealDirectionControls } from '../ui/directional';
import { Footer, FooterOnPhone } from '../ui/styles/RoomOverlay.css';
import * as css from './previousThreadPreview.css';
import { RoomArea } from './RoomView.css';

// Copy the room name and its layout ancestors, not the controls or plugin rows.
const cloneRoomName = (node: Element, heading: Element, name: string): HTMLElement => {
  const copy = node.cloneNode(false) as HTMLElement;
  if (node === heading) copy.textContent = name;
  const child = [...node.children].find((entry) => entry.contains(heading));
  if (child) copy.append(cloneRoomName(child, heading, name));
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
  const summary = presentation?.summaryText;
  const rootTitle = room && presentation && getThreadRootTitle(room, presentation, t);
  backdrop.setAttribute('data-thread-swipe-preview', '');
  backdrop.inert = true;
  backdrop.classList.add(css.Preview, RoomArea);
  const make = (className: string, parent = backdrop) =>
    parent.appendChild(Object.assign(backdrop.ownerDocument.createElement('div'), { className }));
  const markPart = (node: HTMLElement, part: string) => {
    for (const el of [node, ...node.querySelectorAll('*')]) {
      for (const name of el.getAttributeNames()) {
        if (/^(id$|title$|data-(?!(directional|own-direction)$))/.test(name))
          el.removeAttribute(name);
      }
    }
    node.setAttribute('data-preview-part', part);
    return node;
  };
  const shell = outgoing?.querySelector('[data-room-header]');
  const heading = shell?.querySelector('h1');
  if (room && shell && heading) {
    const header = cloneRoomName(shell, heading, revealDirectionControls(room.name));
    header.style.position = 'static';
    backdrop.append(markPart(header, 'room'));
  }

  const liveBanner = outgoing?.querySelector('[data-thread-context-banner]');
  const liveRow = liveBanner?.firstElementChild;
  const collapsed = liveBanner?.classList.contains(bannerCss.Collapsed);
  const bar = make(collapsed ? `${bannerCss.Banner} ${bannerCss.Collapsed}` : bannerCss.Banner);
  const row = make(
    collapsed ? (liveRow?.className ?? '') : `${bannerCss.TitleRow} ${bannerCss.PhoneTitleRow}`,
    bar
  );
  const back = liveRow?.firstElementChild;
  if (back?.getAttribute('aria-label') === t('thread.back')) row.append(back.cloneNode(true));
  if (collapsed) {
    const details = liveRow?.lastElementChild;
    if (details?.getAttribute('aria-label') === t('thread.showDetails'))
      row.append(details.cloneNode(true));
  } else {
    if (liveRow?.classList.contains(bannerCss.NarrowPhoneTitleRow))
      row.classList.add(bannerCss.NarrowPhoneTitleRow);
    const actions = make(bannerCss.RowActions, row);
    actions.style.display = 'flex';
    make(MessageOptionsButton, actions);
    make(`${MessageOptionsButton} ${bannerCss.CompactHidden}`, actions);
    const column = make(bannerCss.TitleColumn, row);
    make(bannerCss.EyebrowRow, column);
    const titleClass = summary ? bannerCss.PhoneTitle : bannerCss.PhoneRootTitle;
    const label = make(`${css.Title} ${titleClass}`, make(bannerCss.SubtitleRow, column));
    label.textContent = revealDirectionControls(
      summary || rootTitle || t('mindroomUi.recent-threads.summary.thread')
    );
    for (const [key, value] of Object.entries(ownDirectionBlock)) label.setAttribute(key, value);
  }
  markPart(bar, 'thread');

  const messages = make(css.Messages);
  for (let group = 0; group < 18; group += 1) {
    const message = make(css.Message, messages);
    for (const width of group % 2 ? [100, 22, 86, 61] : [100, 28, 94, 84, 48]) {
      const mark = make(css.Mark, message);
      if (width === 100) mark.setAttribute('data-preview-part', 'avatar');
      mark.style.inlineSize = `${width}%`;
    }
  }
  const editor = outgoing?.querySelector('[data-room-footer] [data-editor-layout]')?.parentElement;
  if (editor) {
    const footer = make(`${Footer} ${FooterOnPhone}`);
    footer.style.position = 'static';
    const composer = editor.cloneNode(false) as HTMLElement;
    composer.classList.add(css.Composer);
    footer.append(markPart(composer, 'composer'));
  }
};
