import { useLayoutEffect, useReducer, useRef, useState, type RefObject } from 'react';
import { Text } from 'folds';
import type { TFunction } from 'i18next';
import type { Room } from 'matrix-js-sdk';
import {
  getThreadPrimarySummaryText,
  type ThreadPresentationSnapshot,
} from '../event-store/threads/threadPresentation';
import { replaceMatrixUserIdsWithDisplayNames } from '../event-store/threads/threadMessagePreview';
import { subscribeAppliedTheme } from '../theme/appliedThemeListeners';
import { ownDirectionBlock, ownDirectionLine } from '../ui/directional';
import * as css from './ThreadContextBanner.css';

const ELLIPSIS = '…';
// Canvas widths can run a pixel under the rendered text; keep the cut clear of the line's own
// ellipsis.
const FIT_SLACK_PX = 2;
const RESIZE_SETTLE_MS = 100;

/**
 * The longest start of `text` that `fits`, cut after a whole word, without the punctuation before
 * the cut, and ended with an ellipsis. Text that fits comes back whole, and so does text whose
 * first word alone is too wide (or that has no spaces, as Chinese and Japanese), for the line's
 * own ellipsis to cut.
 */
export const fitTextAtWord = (text: string, fits: (candidate: string) => boolean): string => {
  if (fits(text)) return text;
  const words = text.split(' ');
  const cutAfter = (count: number): string | undefined => {
    const start = words
      .slice(0, count)
      .join(' ')
      .replace(/[\s\p{P}]+$/u, '');
    return start ? `${start}${ELLIPSIS}` : undefined;
  };
  let best: string | undefined;
  let low = 1;
  let high = words.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = cutAfter(middle);
    if (candidate && fits(candidate)) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best ?? text;
};

let measuringContext: CanvasRenderingContext2D | null | undefined;
const textWidth = (element: HTMLElement): ((candidate: string) => number) | undefined => {
  measuringContext ??= document.createElement('canvas').getContext('2d');
  const context = measuringContext;
  if (!context) return undefined;
  const style = getComputedStyle(element);
  context.font =
    style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return (candidate) => context.measureText(candidate).width;
};

type ResizeTimer = ReturnType<typeof setTimeout>;
const clearResizeTimer = (timer: RefObject<ResizeTimer | undefined>): void => {
  clearTimeout(timer.current);
  timer.current = undefined;
};

/**
 * `text` cut at a word so it fits the element's line. The element renders the whole text first,
 * so its width is the room the line has, then the cut; it is cut again when its row changes
 * width or the app changes or finishes loading its body font. Not `enabled` (the whole title on a phone), it is
 * `text`, whatever an earlier line cut.
 */
const useWordFitText = (
  ref: RefObject<HTMLElement | null>,
  text: string,
  enabled: boolean
): string => {
  const [fitRevision, invalidateFit] = useReducer((count: number) => count + 1, 0);
  const [fit, setFit] = useState<{ text: string; fitRevision: number; shown: string }>();
  const fitted = enabled && fit?.text === text && fit.fitRevision === fitRevision;
  const resizeTimerRef = useRef<ResizeTimer>(undefined);

  useLayoutEffect(() => {
    if (!enabled) {
      setFit(undefined);
      return;
    }
    const element = ref.current;
    if (fitted || !element) return;
    clearResizeTimer(resizeTimerRef);
    // Text the line holds whole stays whole; only an overflowing line is cut.
    const overflows = element.scrollWidth > element.clientWidth;
    const width = overflows ? textWidth(element) : undefined;
    const room = element.clientWidth - FIT_SLACK_PX;
    setFit({
      text,
      fitRevision,
      shown: width ? fitTextAtWord(text, (candidate) => width(candidate) <= room) : text,
    });
  }, [enabled, fitted, ref, fitRevision, text]);

  useLayoutEffect(() => {
    // The row is as wide as the banner; the title's own width follows its text.
    const row = ref.current?.parentElement;
    if (!enabled || !row || typeof ResizeObserver === 'undefined') return undefined;
    let rowWidth = row.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = row.clientWidth;
      if (nextWidth === rowWidth) return;
      rowWidth = nextWidth;
      clearResizeTimer(resizeTimerRef);
      resizeTimerRef.current = setTimeout(() => {
        resizeTimerRef.current = undefined;
        invalidateFit();
      }, RESIZE_SETTLE_MS);
    });
    observer.observe(row);
    return () => {
      observer.disconnect();
      clearResizeTimer(resizeTimerRef);
    };
  }, [enabled, ref]);

  useLayoutEffect(() => {
    const ownerDocument = ref.current?.ownerDocument;
    const style = ownerDocument?.documentElement.style;
    if (!enabled || !style) return undefined;
    const readBodyFont = () => style.getPropertyValue('--font-body');
    let bodyFont = readBodyFont();
    const refit = () => {
      clearResizeTimer(resizeTimerRef);
      invalidateFit();
    };
    const unsubscribe = subscribeAppliedTheme(() => {
      const nextBodyFont = readBodyFont();
      if (nextBodyFont === bodyFont) return;
      bodyFont = nextBodyFont;
      refit();
    });
    const fonts = ownerDocument?.fonts;
    fonts?.addEventListener?.('loadingdone', refit);
    return () => {
      unsubscribe();
      fonts?.removeEventListener?.('loadingdone', refit);
    };
  }, [enabled, ref]);

  return fitted ? fit.shown : text;
};

/**
 * A thread's title when it has no AI summary: the start of its first message, as plain text with
 * mentions read as names. Undefined when the thread has a summary or its first message no text.
 */
export const getThreadRootTitle = (
  room: Room,
  presentation: Pick<
    ThreadPresentationSnapshot,
    'summaryText' | 'rootPreviewText' | 'rootPreviewLocalization'
  >,
  t: TFunction
): string | undefined => {
  if (presentation.summaryText) return undefined;
  const text = getThreadPrimarySummaryText(presentation, t);
  return text ? replaceMatrixUserIdsWithDisplayNames(room, text) : undefined;
};

/**
 * The banner's title from the thread's first message: one word-fitted line on wide banners, or
 * clamped to two lines (one in a short room area) when `whole` is set on compact/phone banners.
 * `hint` follows the whole text in its tooltip.
 */
export function ThreadRootTitle({
  text,
  hint,
  onDoubleClick,
  whole,
}: {
  text: string;
  hint?: string;
  onDoubleClick?: () => void;
  whole?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const shown = useWordFitText(ref, text, !whole);
  return (
    <Text
      ref={ref}
      as="span"
      data-thread-context-root-title="true"
      data-thread-title-edit={onDoubleClick ? '' : undefined}
      className={whole ? css.PhoneRootTitle : css.SummaryText}
      size="T300"
      truncate={!whole}
      title={hint ? `${text}\n${hint}` : text}
      onDoubleClick={onDoubleClick}
      {...(whole ? ownDirectionBlock : ownDirectionLine)}
    >
      {shown}
    </Text>
  );
}
