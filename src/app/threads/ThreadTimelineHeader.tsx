import { ReactNode, RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { headerInset } from '../ui/styles/RoomOverlay.css';
import {
  THREAD_HEADER_ATTRIBUTE,
  THREAD_HEADER_BANNER_ATTRIBUTE,
  THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE,
  THREAD_HEADER_BOTTOM_GAP_VAR,
  THREAD_HEADER_HEIGHT,
  THREAD_HEADER_SCROLLER_ATTRIBUTE,
  threadHeaderInsetOwner,
} from '../ui/styles/threadHeaderInset';
import { THREAD_HEADER_BOTTOM_GAP } from '../ui/styles/threadHeaderSpacing';
import * as css from './ThreadTimelineHeader.css';

// Keep this rule dynamic so removing it after the last header unmounts can limit
// WebKit memory growth across visits.
const focusMarginSheets = new WeakMap<Document, { style: HTMLStyleElement; owners: number }>();

/** Keep the banner in the scrollable content so messages can pass behind its glass. */
export function ThreadTimelineHeader({
  children,
  gapAbove = false,
  onResize,
  scrollRef,
}: {
  children: ReactNode;
  /** No room header above it: the banner keeps the gap it has at its start (`css.GapAbove`). */
  gapAbove?: boolean;
  /** Gets each height change, and the offset before it, ahead of the layout that moves the rows. */
  onResize: (deltaPx: number, scrollTop: number) => void;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const headerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return undefined;
    const { ownerDocument } = header;
    let sheet = focusMarginSheets.get(ownerDocument);
    if (!sheet) {
      const style = ownerDocument.createElement('style');
      const headerHeight = `var(${THREAD_HEADER_HEIGHT}, 0px)`;
      // Without :has(), offset the focus reveal box past the padding while the control stays put.
      style.textContent = `[${THREAD_HEADER_ATTRIBUTE}] * {
        scroll-margin-top: calc(-1 * ${headerHeight});
        scroll-margin-bottom: ${headerHeight};
      }`;
      ownerDocument.head.append(style);
      sheet = { style, owners: 0 };
      focusMarginSheets.set(ownerDocument, sheet);
    }
    sheet.owners += 1;
    return () => {
      sheet.owners -= 1;
      if (sheet.owners !== 0) return;
      sheet.style.remove();
      focusMarginSheets.delete(ownerDocument);
    };
  }, []);

  // The scroll container is an ancestor; its ref attaches after child layout effects.
  useEffect(() => {
    const header = headerRef.current;
    const content = contentRef.current;
    const scroll = scrollRef.current;
    if (!header || !content || !scroll) return undefined;
    const insetOwner = threadHeaderInsetOwner(scroll);
    const previousPadding = scroll.style.scrollPaddingTop;
    let height: number | undefined;
    const updatePadding = () => {
      // The banner resizes inside a header that keeps its last height, so the
      // rows move only here, before a layout. Read the offset first: at the
      // bottom, a layout of the shrunk header clamps it.
      const next = content.offsetHeight;
      const banner = content.querySelector<HTMLElement>(`[${THREAD_HEADER_BANNER_ATTRIBUTE}]`);
      const gap = banner
        ? Math.max(
            0,
            Math.round(
              content.getBoundingClientRect().bottom - banner.getBoundingClientRect().bottom
            )
          )
        : 0;
      if (scroll.getAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE) !== String(gap)) {
        scroll.setAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE, String(gap));
        scroll.style.setProperty(THREAD_HEADER_BOTTOM_GAP_VAR, `${gap}px`);
      }
      if (height !== undefined && next === height) return;
      const { scrollTop } = scroll;
      header.style.height = `${next}px`;
      if (height !== undefined) onResize(next - height, scrollTop);
      height = next;
      scroll.style.scrollPaddingTop = `calc(${headerInset} + ${next}px)`;
      insetOwner?.style.setProperty(THREAD_HEADER_HEIGHT, `${next}px`);
    };
    updatePadding();
    scroll.setAttribute(THREAD_HEADER_SCROLLER_ATTRIBUTE, '');
    let frame = 0;
    const observer = new ResizeObserver(() => {
      // The inset resizes the shallower scrollbar track. Write next frame so
      // its observer can run without violating ResizeObserver's depth ordering.
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updatePadding();
      });
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      scroll.style.scrollPaddingTop = previousPadding;
      scroll.removeAttribute(THREAD_HEADER_SCROLLER_ATTRIBUTE);
      scroll.removeAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE);
      scroll.style.removeProperty(THREAD_HEADER_BOTTOM_GAP_VAR);
      insetOwner?.style.removeProperty(THREAD_HEADER_HEIGHT);
    };
  }, [onResize, scrollRef]);

  return (
    <div
      ref={headerRef}
      className={css.Header}
      {...{ [THREAD_HEADER_ATTRIBUTE]: '' }}
      style={{
        position: 'sticky',
        top: headerInset,
        zIndex: 3,
        flexShrink: 0,
        pointerEvents: 'none',
      }}
    >
      <div
        ref={contentRef}
        className={gapAbove ? css.GapAbove : undefined}
        style={{ display: 'flow-root', paddingBottom: THREAD_HEADER_BOTTOM_GAP }}
      >
        {children}
      </div>
    </div>
  );
}
