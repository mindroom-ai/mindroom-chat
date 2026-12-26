import { useEffect, useRef, useState } from 'react';
import { Icon, Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import type { ThreadForkRef } from '../event-store/threads/threadFork';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { hasOpenOverlay } from '../lib/openOverlay';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { ForkIcon } from '../messages/ForkIcon';
import { Chip } from '../ui/glass/GlassPrimitives';
import { floatingChipSurface } from '../ui/glass/Surface.css';
import { ROOM_AREA_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import { isFindBlock } from './find/timelineFindText';
import * as css from './ThreadSelectionAction.css';

const MESSAGE_TEXT = '[data-find-searchable="body"], [data-find-searchable="caption"]';
const ROW = '[data-selection-thread]';
const EXCLUDED_ENDPOINT =
  '[inert], [hidden], [aria-hidden="true"], button, [data-mx-spoiler][aria-pressed="true"]';
const FIND_IGNORED = '[data-find-ignore]';
const EXCLUDED = `${EXCLUDED_ENDPOINT}, ${FIND_IGNORED}`;
const CLOSED_DETAILS = 'details:not([open])';
const elementOf = (node: Node | null) =>
  node instanceof Element ? node : node && node.parentElement;
const firstSummary = (details: Element) => details.querySelector(':scope > summary');

function isExcluded(element: Element | null, selector = EXCLUDED): boolean {
  if (!element) return false;
  if (element.closest(selector)) return true;
  for (
    let details = element.parentElement?.closest(CLOSED_DETAILS);
    details;
    details = details.parentElement?.closest(CLOSED_DETAILS)
  ) {
    if (!firstSummary(details)?.contains(element)) return true;
  }
  return false;
}

function quoteText(parent: ParentNode, preserveNewlines = false): string {
  let text = '';
  for (const node of parent.childNodes) {
    if (!(node instanceof Element)) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const value = node.textContent ?? '';
      if (preserveNewlines || !/^\s*\n\s*$/.test(value)) text += value;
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
    const inner = quoteText(node, preserveNewlines || tag === 'pre');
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
  const startElement = elementOf(startContainer);
  const endElement = elementOf(endContainer);
  // KaTeX's visible glyphs are aria-hidden, but the formula itself can be quoted.
  const startMath = startElement?.closest('.katex');
  const endMath = endElement?.closest('.katex');
  const start = startMath ?? startElement;
  const end = endMath ?? endElement;
  const endsIn = end?.closest(MESSAGE_TEXT);
  if (
    !scroller.contains(start) ||
    !scroller.contains(end) ||
    !start?.closest(MESSAGE_TEXT) ||
    isExcluded(start, EXCLUDED_ENDPOINT) ||
    isExcluded(end, endsIn ? EXCLUDED_ENDPOINT : EXCLUDED) ||
    // A range entirely inside a label clones its contents without the ignored wrapper.
    elementOf(range.commonAncestorContainer)?.closest(FIND_IGNORED)
  )
    return undefined;
  // A triple click can end just beyond the text at the start of the next block.
  if (!endsIn && endOffset !== 0) return undefined;
  const pre = start.closest('pre');
  const inCode = pre !== null && pre === end?.closest('pre');

  let owner: string | undefined;
  let target: ThreadForkRef | undefined;
  const fragments: string[] = [];
  const sources = new Set<string>();
  for (const body of scroller.querySelectorAll<HTMLElement>(MESSAGE_TEXT)) {
    const row = body.closest<HTMLElement>(ROW);
    if (!row || !range.intersectsNode(body) || isExcluded(body)) continue;
    const part = range.cloneRange();
    part.selectNodeContents(body);
    if (startMath && body.contains(startMath)) part.setStartBefore(startMath);
    else if (body.contains(startContainer)) part.setStart(startContainer, startOffset);
    if (endMath && body.contains(endMath)) part.setEndAfter(endMath);
    else if (body.contains(endContainer)) part.setEnd(endContainer, endOffset);
    const fragment = part.cloneContents();
    // Only the first direct summary renders when a disclosure is closed.
    for (const details of fragment.querySelectorAll(CLOSED_DETAILS)) {
      const summary = firstSummary(details);
      details.replaceChildren(...(summary ? [summary] : []));
    }
    fragment.querySelectorAll(EXCLUDED).forEach((element) => element.remove());
    for (const math of fragment.querySelectorAll('.katex')) {
      const latex = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
      if (!latex) continue;
      const replacement = body.ownerDocument.createElement(
        math.closest('.katex-display') ? 'div' : 'span'
      );
      // Quote lines compose as inline Markdown, so display math also uses inline delimiters.
      replacement.textContent = /[\r\n]/.test(latex) ? latex : `$${latex}$`;
      math.replaceWith(replacement);
    }
    const quote = quoteText(fragment, inCode || body.style.whiteSpace === 'pre-wrap');
    const text = inCode ? quote.trimEnd() : quote.trim();
    if (!text) continue;
    const {
      selectionEvent: eventId,
      selectionEdit,
      selectionThread: threadId,
      selectionRoom,
    } = row.dataset;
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
    if (selectionEdit) sources.add(selectionEdit);
    fragments.push(text);
  }
  return target ? { target, text: fragments.join('\n\n'), sources, range, selection } : undefined;
}

type AskSelection = {
  target: ThreadForkRef;
  text: string;
  sources: Set<string>;
  selection: Selection;
};

export function ThreadSelectionAction({
  scroller,
  room,
  onAsk,
}: {
  scroller: HTMLElement;
  room: Room;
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
      setAction(quote);
    };
    const schedule = () => {
      if (!frame) frame = win.requestAnimationFrame(settle);
    };
    const begin = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || button.current?.contains(event.target)) return;
      dismiss();
      if (!scroller.contains(event.target)) return;
      dragging = event.pointerType === 'mouse' && event.button === 0;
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
    // Older WebKit reuses the Range for a new drag. iOS touch selection does not fire selectstart.
    const startSelection = () => {
      previous = undefined;
    };
    doc.addEventListener('selectionchange', schedule, { signal });
    doc.addEventListener('selectstart', startSelection, capture);
    doc.addEventListener('pointerdown', begin, capture);
    for (const type of ['pointerup', 'pointercancel']) doc.addEventListener(type, release, capture);
    doc.addEventListener('keydown', keyDown, capture);

    return () => {
      win.cancelAnimationFrame(frame);
      controller.abort();
    };
  }, [area, room, scroller]);

  if (!area || !action) return null;
  // Mount beside the rows so Tab reaches the action before the composer takes the selection.
  return (
    <div className={css.Docked}>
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
