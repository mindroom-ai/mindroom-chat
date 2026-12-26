import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Icon, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { ThreadForkRef } from '../event-store/threads/threadFork';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { hasOpenOverlay } from '../lib/openOverlay';
import { ForkIcon } from '../messages/ForkIcon';
import { Chip } from '../ui/glass/GlassPrimitives';
import { ROOM_AREA_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import * as css from './ThreadSelectionAction.css';

const BODY = '[data-find-searchable="body"]';
const ROW = '[data-selection-thread]';
const EXCLUDED = '[inert], [aria-hidden="true"], [data-slate-editor], [data-find-ignore], button';
const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);

/** Read selected body text only. DOM order is the thread's render order, regardless of drag direction. */
export function readThreadSelection(scroller: HTMLElement, roomId: string) {
  const selection = scroller.ownerDocument.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  const { startContainer, endContainer, startOffset, endOffset } = range;
  const start = elementOf(startContainer);
  const end = elementOf(endContainer);
  const startsIn = start?.closest(BODY);
  if (
    !scroller.contains(start) ||
    !scroller.contains(end) ||
    !startsIn ||
    start?.closest(EXCLUDED) ||
    end?.closest(EXCLUDED)
  )
    return undefined;
  // A triple click can end just beyond a body at the start of the next block.
  const endsIn = end?.closest(BODY);
  if (!endsIn && endOffset !== 0) return undefined;

  let owner: string | undefined;
  let target: ThreadForkRef | undefined;
  const fragments: string[] = [];
  for (const body of scroller.querySelectorAll(BODY)) {
    if (!range.intersectsNode(body) || body.closest(EXCLUDED)) continue;
    const part = range.cloneRange();
    part.selectNodeContents(body);
    if (body.contains(startContainer)) part.setStart(startContainer, startOffset);
    if (body.contains(endContainer)) part.setEnd(endContainer, endOffset);
    const fragment = part.cloneContents();
    fragment.querySelectorAll(EXCLUDED).forEach((element) => element.remove());
    const text = fragment.textContent?.trim();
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
    // Selection.toString preserves rendered line breaks, unlike Range.toString or textContent.
    // For a subset of a multi-message selection, keep line breaks from the body markup.
    fragment.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    fragment.querySelectorAll('p, li, pre, blockquote').forEach((block) => block.append('\n'));
    fragments.push(fragment.textContent?.trim() ?? text);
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
      attributeFilter: ['data-selection-event', 'inert', 'aria-hidden'],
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
  return createPortal(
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
    </div>,
    area
  );
}
