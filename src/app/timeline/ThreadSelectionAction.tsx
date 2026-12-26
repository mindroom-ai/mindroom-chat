import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Icon, Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import type { ThreadForkRef } from '../event-store/threads/threadFork';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { hasOpenOverlay } from '../lib/openOverlay';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { getEditedEvent } from '../matrix/room';
import { ForkIcon } from '../messages/ForkIcon';
import { Chip } from '../ui/glass/GlassPrimitives';
import { floatingChipSurface } from '../ui/glass/Surface.css';
import { ROOM_AREA_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import { isFindBlock } from './find/timelineFindText';
import * as css from './ThreadSelectionAction.css';

const MESSAGE_TEXT = '[data-find-searchable="body"], [data-find-searchable="caption"]';
const ROW = '[data-selection-thread]';
const EXCLUDED =
  '[inert], [hidden], [aria-hidden="true"], [data-slate-editor], [data-find-ignore], button, [data-mx-spoiler][aria-pressed="true"]';
const CLOSED_DETAILS = 'details:not([open])';
const elementOf = (node: Node | null) =>
  node instanceof Element ? node : node && node.parentElement;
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

function quoteText(parent: ParentNode, pre = false): string {
  let text = '';
  for (const node of parent.childNodes) {
    if (!(node instanceof Element)) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const value = node.textContent ?? '';
      if (pre || !/^\s*\n\s*$/.test(value)) text += value;
      else if (
        text &&
        !/\s$/.test(text) &&
        !isFindBlock(elementOf(node.nextSibling)?.localName ?? '')
      )
        text += ' ';
      continue;
    }
    const tag = node.localName;
    const previous = node.previousElementSibling?.localName;
    const inner = quoteText(node, pre || tag === 'pre');
    if (tag === 'br') text += '\n';
    else if (tag === 'td' || tag === 'th') {
      text += (previous === 'td' || previous === 'th' ? ' | ' : '') + inner.trim();
    } else if (tag === 'dd' && previous === 'dt') text += `: ${inner}`;
    else if (isFindBlock(tag) && inner) {
      if (text && !text.endsWith('\n')) text += '\n';
      text += inner.endsWith('\n') ? inner : `${inner}\n`;
    } else text += inner;
  }
  return text;
}

/** Read selected message text in render order, regardless of drag direction. */
export function readThreadSelection(
  scroller: HTMLElement,
  roomId: string,
  selection = scroller.ownerDocument.getSelection()
) {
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
  const sources = new Set<string>();
  for (const body of scroller.querySelectorAll(MESSAGE_TEXT)) {
    const row = body.closest<HTMLElement>(ROW);
    if (!row || !range.intersectsNode(body) || isExcluded(body)) continue;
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
    const text = quoteText(fragment).trim();
    if (!text) continue;
    const { selectionEvent: eventId, selectionThread: threadId, selectionRoom } = row.dataset;
    if (
      selectionRoom !== roomId ||
      !isConfirmedMatrixEventId(threadId) ||
      (owner && owner !== threadId)
    )
      return undefined;
    owner = threadId;
    if (isConfirmedMatrixEventId(eventId)) {
      target = { threadId, eventId };
      sources.add(eventId);
    }
    fragments.push(text);
  }
  return target ? { target, text: fragments.join('\n\n'), sources, range, selection } : undefined;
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

type AskSelection = {
  target: ThreadForkRef;
  text: string;
  sources: Set<string>;
  selection: Selection;
  position?: CSSProperties;
};

export function ThreadSelectionAction({
  scroller,
  room,
  phone,
  onAsk,
}: {
  scroller: HTMLElement;
  room: Room;
  phone: boolean;
  onAsk: (target: ThreadForkRef, selectedText: string) => void;
}) {
  const { t } = useTranslation();
  const [action, setAction] = useState<AskSelection>();
  const button = useRef<HTMLButtonElement>(null);
  const area = scroller.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`);
  useEffect(() => {
    const doc = scroller.ownerDocument;
    const win = doc.defaultView;
    if (!area || !win) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const capture = { capture: true, signal };
    let previous: Range | undefined;
    let touch = phone;
    let dragging = false;
    let keyboardMove = false;
    let frame = 0;
    const dismiss = () => {
      keyboardMove = false;
      win.cancelAnimationFrame(frame);
      frame = 0;
      setAction(undefined);
    };
    const settle = () => {
      frame = 0;
      const selection = doc.getSelection();
      // DOM edits adjust the same Range; only input dismisses it or a new Range replaces it.
      if (keyboardMove && selection?.isCollapsed) dismiss();
      keyboardMove = false;
      if (dragging || selection?.isCollapsed !== false || selection.getRangeAt(0) === previous)
        return;
      const picked = !hasOpenOverlay() && readThreadSelection(scroller, room.roomId, selection);
      if (!picked) {
        dismiss();
        return;
      }
      const { range, ...quote } = picked;
      previous = range;
      for (const id of Array.from(quote.sources)) {
        const event = room.findEventById(id);
        const edit =
          event &&
          getEditedEvent(
            id,
            event,
            event.getThread()?.timelineSet ?? room.getUnfilteredTimelineSet()
          );
        const editId = edit?.getId();
        if (editId) quote.sources.add(editId);
      }
      setAction({ ...quote, position: touch ? undefined : floatingStyle(range, scroller, area) });
    };
    const schedule = () => {
      if (!frame) frame = win.requestAnimationFrame(settle);
    };
    const begin = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || button.current?.contains(event.target)) return;
      dismiss();
      if (!scroller.contains(event.target)) return;
      touch = phone || event.pointerType !== 'mouse';
      dragging = !touch && event.button === 0;
    };
    const release = () => {
      if (dragging) schedule();
      dragging = false;
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
      else if (previous && /^(Arrow(Left|Right|Up|Down)|Home|End)$/.test(event.key)) {
        keyboardMove = doc.getSelection()?.isCollapsed === false;
        if (keyboardMove) schedule();
      }
    };
    doc.addEventListener('selectionchange', schedule, { signal });
    doc.addEventListener('pointerdown', begin, capture);
    for (const type of ['pointerup', 'pointercancel']) doc.addEventListener(type, release, capture);
    doc.addEventListener('keydown', keyDown, capture);

    // After scrolling or changing the rendered rows, dock rather than float over another row.
    const dock = () =>
      setAction((current) => (current?.position ? { ...current, position: undefined } : current));
    const edits = new MutationObserver(dock);
    edits.observe(scroller, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['hidden', 'open'],
    });
    scroller.addEventListener('scroll', dock, { signal, passive: true });
    win.addEventListener('resize', dock, { signal });
    return () => {
      win.cancelAnimationFrame(frame);
      controller.abort();
      edits.disconnect();
    };
  }, [area, phone, room, scroller]);

  if (!area || !action) return null;
  // Mount beside the rows so Tab reaches the action before the composer takes the selection.
  return (
    <div
      className={action.position ? css.Anchor : `${css.Anchor} ${css.Docked}`}
      style={action.position}
    >
      <Chip
        ref={button}
        className={`${css.Action} ${floatingChipSurface()}`}
        radii="Pill"
        outlined
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setAction(undefined);
          action.selection.removeAllRanges();
          if (!Array.from(action.sources).some((id) => isKnownRedactedEventId(room, id)))
            onAsk(action.target, action.text);
        }}
      >
        <Icon src={ForkIcon} size="100" aria-hidden="true" />
        <Text size="B300">{t('thread.askOnTheSide')}</Text>
      </Chip>
    </div>
  );
}
