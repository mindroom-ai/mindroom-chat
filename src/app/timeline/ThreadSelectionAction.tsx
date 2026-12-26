import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Icon, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { ThreadForkRef } from '../event-store/threads/threadFork';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { hasOpenOverlay } from '../lib/openOverlay';
import { ForkIcon } from '../messages/ForkIcon';
import { Chip } from '../ui/glass/GlassPrimitives';
import { ROOM_AREA_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import { isFindBlock } from './find/timelineFindText';
import * as css from './ThreadSelectionAction.css';

const MESSAGE_TEXT = '[data-find-searchable="body"], [data-find-searchable="caption"]';
const ROW = '[data-selection-thread]';
const EXCLUDED =
  '[inert], [hidden], [aria-hidden="true"], [data-slate-editor], [data-find-ignore], button, [data-mx-spoiler][aria-pressed="true"]';
const CLOSED_DETAILS = 'details:not([open])';
const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);
const firstSummary = (details: Element) => details.querySelector(':scope > summary');

function isExcluded(element: Element | null): boolean {
  if (!element) return false;
  if (element.closest(EXCLUDED)) return true;
  for (
    let details = element.parentElement?.closest(CLOSED_DETAILS);
    details;
    details = details.parentElement?.closest(CLOSED_DETAILS)
  ) {
    if (!firstSummary(details)?.contains(element)) return true;
  }
  return false;
}

function quoteText(fragment: DocumentFragment): string {
  let text = '';
  const lineBreak = () => {
    if (text && !text.endsWith('\n')) text += '\n';
  };
  const read = (parent: ParentNode) => {
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent ?? '';
      } else if (node instanceof Element) {
        const tag = node.localName;
        const previous = node.previousElementSibling?.localName;
        if (tag === 'br') {
          text += '\n';
          continue;
        }
        const cell = tag === 'td' || tag === 'th';
        if (cell && (previous === 'td' || previous === 'th')) text += ' | ';
        // The phone's table reader uses a definition list of label and value pairs.
        if (tag === 'dd' && previous === 'dt') text += ': ';
        const block = !cell && isFindBlock(tag);
        if (block) lineBreak();
        read(node);
        if (block) lineBreak();
      }
    }
  };
  read(fragment);
  return text.trim();
}

/** Read selected message text in render order, regardless of drag direction. */
export function readThreadSelection(scroller: HTMLElement, roomId: string) {
  const selection = scroller.ownerDocument.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  const { startContainer, endContainer, startOffset, endOffset } = range;
  const start = elementOf(startContainer);
  const end = elementOf(endContainer);
  if (
    !scroller.contains(start) ||
    !scroller.contains(end) ||
    !start?.closest(MESSAGE_TEXT) ||
    isExcluded(start) ||
    isExcluded(end)
  )
    return undefined;
  // A triple click can end just beyond the text at the start of the next block.
  const endsIn = end?.closest(MESSAGE_TEXT);
  if (!endsIn && endOffset !== 0) return undefined;

  let owner: string | undefined;
  let target: ThreadForkRef | undefined;
  const fragments: string[] = [];
  for (const body of scroller.querySelectorAll(MESSAGE_TEXT)) {
    if (!range.intersectsNode(body) || isExcluded(body)) continue;
    const part = range.cloneRange();
    part.selectNodeContents(body);
    if (body.contains(startContainer)) part.setStart(startContainer, startOffset);
    if (body.contains(endContainer)) part.setEnd(endContainer, endOffset);
    const fragment = part.cloneContents();
    // Only the first direct summary renders when a disclosure is closed.
    for (const details of fragment.querySelectorAll(CLOSED_DETAILS)) {
      const summary = firstSummary(details);
      details.replaceChildren(...(summary ? [summary] : []));
    }
    fragment.querySelectorAll(EXCLUDED).forEach((element) => element.remove());
    const text = quoteText(fragment);
    if (!text) continue;
    const row = body.closest<HTMLElement>(ROW);
    const {
      selectionEvent: eventId,
      selectionThread: threadId,
      selectionRoom,
    } = row?.dataset ?? {};
    if (
      selectionRoom !== roomId ||
      !isConfirmedMatrixEventId(threadId) ||
      (owner && owner !== threadId)
    )
      return undefined;
    owner = threadId;
    if (isConfirmedMatrixEventId(eventId)) target = { threadId, eventId };
    fragments.push(text);
  }
  return target ? { target, text: fragments.join('\n\n'), range } : undefined;
}

function floatingStyle(
  range: Range,
  scroller: HTMLElement,
  area: HTMLElement
): CSSProperties | undefined {
  const visible = scroller.getBoundingClientRect();
  const line = Array.from(range.getClientRects()).find(
    (rect) => rect.bottom > visible.top && rect.top < visible.bottom && rect.width > 0
  );
  if (!line) return undefined;
  const bounds = area.getBoundingClientRect();
  // The holder spans the pane; constrain the translated center without estimating text width.
  const center = (line.left + line.right) / 2 - bounds.left;
  const width = Math.min(bounds.width, 220);
  const left = Math.max(0, Math.min(bounds.width - width, center - width / 2));
  const rtl = area.ownerDocument.defaultView?.getComputedStyle(area).direction === 'rtl';
  const inline = { insetInlineStart: rtl ? bounds.width - width - left : left, inlineSize: width };
  return line.top - visible.top > 50
    ? { ...inline, insetBlockEnd: bounds.bottom - line.top + 6 }
    : { ...inline, insetBlockStart: line.bottom - bounds.top + 6 };
}

export function ThreadSelectionAction({
  scroller,
  roomId,
  phone,
  onAsk,
}: {
  scroller: HTMLElement;
  roomId: string;
  phone: boolean;
  onAsk: (target: ThreadForkRef, selectedText: string) => void;
}) {
  const { t } = useTranslation();
  const [action, setAction] = useState<{ position?: CSSProperties }>();
  const button = useRef<HTMLButtonElement>(null);
  const area = scroller.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`);
  useEffect(() => {
    if (!area) return undefined;
    const doc = scroller.ownerDocument;
    const win = doc.defaultView;
    let touch = phone;
    let mouseDrag = false;
    let pressing = false;
    let frame = 0;
    const refresh = () => {
      if (pressing) return;
      const selected = !mouseDrag && !hasOpenOverlay() && readThreadSelection(scroller, roomId);
      const position =
        selected && !touch ? floatingStyle(selected.range, scroller, area) : undefined;
      setAction(selected && (touch || position) ? { position } : undefined);
    };
    const schedule = () => {
      if (!win || frame) return;
      frame = win.requestAnimationFrame(() => {
        frame = 0;
        refresh();
      });
    };
    const begin = (event: PointerEvent) => {
      pressing = event.target instanceof Node && !!button.current?.contains(event.target);
      if (pressing) return;
      if (event.target instanceof Node && scroller.contains(event.target)) {
        touch = phone || event.pointerType !== 'mouse';
        mouseDrag = event.pointerType === 'mouse' && event.button === 0;
      }
      schedule();
    };
    const end = () => {
      mouseDrag = false;
      pressing = false;
      schedule();
    };
    doc.addEventListener('selectionchange', schedule);
    doc.addEventListener('pointerdown', begin, true);
    doc.addEventListener('pointerup', end, true);
    doc.addEventListener('pointercancel', end, true);
    // A replaced body or a changing event marker can invalidate the range without user input.
    const edits = new MutationObserver(schedule);
    edits.observe(scroller, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'data-selection-event',
        'inert',
        'hidden',
        'aria-hidden',
        'open',
        'aria-pressed',
      ],
    });
    scroller.addEventListener('scroll', schedule, { passive: true });
    win?.addEventListener('resize', schedule);
    schedule();
    return () => {
      win?.cancelAnimationFrame(frame);
      doc.removeEventListener('selectionchange', schedule);
      doc.removeEventListener('pointerdown', begin, true);
      doc.removeEventListener('pointerup', end, true);
      doc.removeEventListener('pointercancel', end, true);
      edits.disconnect();
      scroller.removeEventListener('scroll', schedule);
      win?.removeEventListener('resize', schedule);
    };
  }, [area, phone, roomId, scroller]);

  if (!area || !action) return null;
  // Mount beside the rows so Tab reaches the action before the composer takes the selection.
  return (
    <div
      className={action.position ? css.Anchor : `${css.Anchor} ${css.Docked}`}
      style={action.position}
    >
      <Chip
        ref={button}
        className={css.Action}
        radii="Pill"
        variant="Surface"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          const selected = !hasOpenOverlay() && readThreadSelection(scroller, roomId);
          if (!selected) {
            setAction(undefined);
            return;
          }
          onAsk(selected.target, selected.text);
          const selection = scroller.ownerDocument.getSelection();
          if (selection?.anchorNode && scroller.contains(selection.anchorNode))
            selection.removeAllRanges();
          setAction(undefined);
        }}
      >
        <Icon src={ForkIcon} size="100" aria-hidden="true" />
        <Text size="B300">{t('thread.askOnTheSide')}</Text>
      </Chip>
    </div>
  );
}
