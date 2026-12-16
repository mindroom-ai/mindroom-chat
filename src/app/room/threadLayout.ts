import { type CSSProperties, type RefObject, useLayoutEffect, useState } from 'react';
import { useAtom } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../lib/state/atomWithLocalStorage';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { CONVERSATION_MIN_WIDTH } from '../ui/panels/ResizablePanel';
import { usePanelRowElement, usePanelRowWidth } from '../members/PanelRow';

/**
 * How the thread column shows on a room page wide enough for two columns: beside the room's
 * messages, or filling the page. The last choice holds on this device, for every account; until
 * one is made, threads fill the page.
 */
export type ThreadLayout = 'beside' | 'full';

/** The thread column's width, on this device. */
export const THREAD_COLUMN_WIDTH_KEY = 'mindroom.threadColumn.width';

export const COLUMN_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  minWidth: 0,
};

const LAYOUT_KEY = 'mindroom.threadColumn.layout';

/** The second thread's column width until it is resized (its panel and its drop zone). */
export const SECOND_THREAD_DEFAULT_WIDTH = 480;

/** The stored layout as storage has it now. */
const storedThreadLayout = (): ThreadLayout =>
  getLocalStorageItem<unknown>(LAYOUT_KEY, undefined) === 'beside' ? 'beside' : 'full';

export const threadLayoutAtom = atomWithLocalStorage<ThreadLayout>(
  LAYOUT_KEY,
  storedThreadLayout,
  setLocalStorageItem
);

/** The room's messages and the thread beside them each keep a conversation's least width. */
const BESIDE_MIN_WIDTH = 2 * CONVERSATION_MIN_WIDTH;

/**
 * The layout threads show in on the room page `pageRef` holds: `roomy` while the page has room for
 * a thread beside the messages (never on phones), the stored `layout`, and `setLayout`, which
 * stores a choice. Before the page has a layout the room's row answers; a row with none either (a
 * test renderer's) counts as roomy.
 */
export const useThreadLayout = (pageRef: RefObject<HTMLElement | null>) => {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [layout, setLayout] = useAtom(threadLayoutAtom);
  // Whether the page is wide enough, not its width: a page that resizes as a panel moves renders
  // again only when that changes. Before the page has a layout, the room's row answers.
  const rowWidth = usePanelRowWidth();
  const [wide, setWide] = useState(() => {
    const width = rowWidth();
    return width === 0 || width >= BESIDE_MIN_WIDTH;
  });
  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page) return undefined;
    // No width (behind a side panel that fills the room) keeps the last answer.
    const measure = () => {
      if (page.clientWidth > 0) setWide(page.clientWidth >= BESIDE_MIN_WIDTH);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    return () => observer.disconnect();
  }, [pageRef]);
  const roomy = !phone && wide;
  return { roomy, layout, setLayout };
};

const secondThreadFits = (row: HTMLElement): boolean | undefined => {
  const width = row.clientWidth;
  if (!width) return undefined;
  const style = getComputedStyle(row);
  const gap = style.getPropertyValue('--mr-panel-row-end-gap').trim();
  const unit = gap.endsWith('rem')
    ? parseFloat(getComputedStyle(row.ownerDocument.documentElement).fontSize)
    : 1;
  const padding = (parseFloat(gap) || 0) * (unit || 1);
  return width >= BESIDE_MIN_WIDTH + padding + (parseFloat(style.columnGap) || 0);
};

/** The end panel, whether open yet or not, must leave two readable conversations in the row. */
export const useSecondThreadFits = (): boolean => {
  const getRow = usePanelRowElement();
  const [fits, setFits] = useState(() => {
    const row = getRow();
    return row ? (secondThreadFits(row) ?? true) : true;
  });
  useLayoutEffect(() => {
    const row = getRow();
    if (!row) return undefined;
    const measure = () => {
      // Zero has no layout (e.g. a test renderer or parked layer). It is not a resize.
      const next = secondThreadFits(row);
      if (next !== undefined) setFits(next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(row, { box: 'border-box' });
    return () => observer.disconnect();
  }, [getRow]);
  return fits;
};
