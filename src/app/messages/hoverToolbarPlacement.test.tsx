// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimelineDisclosure } from '../timeline/TimelineDisclosure';
import { STICKY_ACTIVITY_HEADER_ATTRIBUTE } from '../ui/disclosureReveal';
import { THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import {
  INLINE_CANVAS_ATTRIBUTE,
  isKeyboardFocus,
  toolbarOffset,
  useToolbarClearance,
} from './hoverToolbarPlacement';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('isKeyboardFocus', () => {
  it('counts focus the browser shows as keyboard focus', () => {
    expect(isKeyboardFocus({ matches: () => true } as unknown as Element)).toBe(true);
  });

  it('ignores the focus a click leaves on the row', () => {
    expect(isKeyboardFocus({ matches: () => false } as unknown as Element)).toBe(false);
    expect(isKeyboardFocus(null)).toBe(false);
  });

  it('counts the focus where the engine does not know the selector', () => {
    const element = {
      matches: () => {
        throw new SyntaxError('unknown pseudo-class');
      },
    };
    expect(isKeyboardFocus(element as unknown as Element)).toBe(true);
  });
});

type Rect = { top: number; bottom: number; left: number; right: number };
const rectOf = ({ top, bottom, left, right }: Rect) =>
  ({
    top,
    bottom,
    left,
    right,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
  }) as DOMRect;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
// jsdom's own, taken before any spy: a second spy on a spied method is the same spy in Vitest 4,
// so reading it inside renderRow could call itself.
const computed = window.getComputedStyle.bind(window);

const unmountRow = () => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
};

afterEach(() => {
  unmountRow();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * A scroller whose visible rows start at y=100 (its scroll padding) and a row at `rowTop` whose
 * toolbar normally sits 30 px above it at the right edge. With `senderRight`, the row has a sender
 * line from 4 to 26 px into it,
 * from x=60 to `senderRight`. With `codeActionsAt`, the row holds a code block whose buttons
 * span 24 px from that far into it, from x=900 to 980; `actionsAttribute` marks them as another
 * kind of content's buttons instead, such as a file card's.
 */
const renderRow = (
  rowTop: number,
  senderRight?: number,
  codeActionsAt?: number,
  actionsAttribute = 'data-code-block-actions',
  options: {
    actionsValue?: string;
    rowHeight?: number;
    senderBottom?: number;
    stopAt?: number;
    toolbar?: [number, number];
    card?: Rect;
    cardBelow?: boolean;
    workingToggle?: Rect;
    folded?: boolean;
    reactionHeight?: number;
    readingAside?: boolean;
    readingBodyTop?: number;
    isThreadRoot?: boolean;
    threadHeaderBottomGap?: number;
    collapsedLinkTop?: number;
    onClearance?: (clearance: ReturnType<typeof useToolbarClearance>) => void;
  } = {}
) => {
  const {
    actionsValue = '',
    rowHeight = 80,
    senderBottom = 26,
    stopAt,
    toolbar: [offset, height] = [-30, 36],
    card,
    cardBelow,
    workingToggle,
    folded,
    reactionHeight,
    readingAside,
    readingBodyTop,
    isThreadRoot,
    threadHeaderBottomGap,
    collapsedLinkTop,
    onClearance,
  } = options;
  const rowRect = { top: rowTop, bottom: rowTop + rowHeight, left: 0, right: 1000 };
  unmountRow();
  const seen: Array<number | undefined> = [];
  function Row() {
    const rowRef = useRef<HTMLDivElement>(null);
    const toolbarRef = useRef<HTMLDivElement>(null);
    const clearance = useToolbarClearance(rowRef, toolbarRef, true, false, isThreadRoot);
    seen.push(clearance?.shift === undefined ? undefined : offset + clearance.shift);
    onClearance?.(clearance);
    const canvas = card && <div {...{ [INLINE_CANVAS_ATTRIBUTE]: '' }} data-testid="canvas" />;
    const message = (
      <div ref={rowRef} data-testid="row" data-message-id="message">
        <div ref={toolbarRef} data-testid="rail">
          <div data-testid="toolbar" style={{ insetBlockStart: clearance?.shift }}>
            {reactionHeight !== undefined && (
              <button
                type="button"
                onClick={() => {
                  rowRect.bottom += reactionHeight;
                }}
              >
                👍
              </button>
            )}
          </div>
        </div>
        {senderRight !== undefined && <div data-message-sender-line="" data-testid="sender" />}
        {stopAt !== undefined && (
          <button type="button" data-testid="stop">
            Stop reply
          </button>
        )}
        {codeActionsAt !== undefined && (
          <div {...{ [actionsAttribute]: actionsValue }} data-testid="code" />
        )}
        {(readingAside || readingBodyTop !== undefined) && (
          <div data-reading-body="" data-testid="body" />
        )}
      </div>
    );
    const liveReply = workingToggle && (
      <div data-collapsed-turn="">
        <TimelineDisclosure kind="live" label="Working" open={!folded} onToggle={() => {}} />
        <div hidden={folded}>{!folded && message}</div>
      </div>
    );
    return (
      <div
        data-testid="scroller"
        style={{ overflowY: 'auto', scrollPaddingTop: '100px' }}
        {...{ [THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE]: threadHeaderBottomGap }}
      >
        {!cardBelow && canvas}
        {readingAside ? (
          <div data-timeline-rows="">
            {collapsedLinkTop !== undefined && (
              <div data-index="0" data-testid="previous">
                <div data-expanded="false" data-testid="clip">
                  <a href="#proof" data-testid="link">
                    Proof
                  </a>
                </div>
              </div>
            )}
            <div data-index="1" data-testid="tile">
              {message}
              <aside>
                <button type="button" data-testid="approval">
                  Approval history
                </button>
              </aside>
            </div>
          </div>
        ) : (
          <>
            {liveReply}
            {(!liveReply || folded) && message}
          </>
        )}
        {cardBelow && canvas}
      </div>
    );
  }
  const codeTop = rowTop + (codeActionsAt ?? 0);
  const stopTop = rowTop + (stopAt ?? 0);
  const rects: Record<string, Rect> = {
    scroller: { top: 0, bottom: 800, left: 0, right: 1000 },
    row: rowRect,
    body: { ...rowRect, top: rowTop + (readingBodyTop ?? 0) },
    tile: { ...rowRect, bottom: rowRect.bottom + 40 },
    approval: { ...rowRect, top: rowRect.bottom + 4, bottom: rowRect.bottom + 40 },
    previous: { ...rowRect, top: rowTop - 50, bottom: rowTop },
    clip: { ...rowRect, top: rowTop - 45, bottom: rowTop - 1 },
    link: { ...rowRect, top: collapsedLinkTop ?? 0, bottom: rowRect.bottom + 40 },
    sender: { top: rowTop + 4, bottom: rowTop + senderBottom, left: 60, right: senderRight ?? 0 },
    stop: { top: stopTop, bottom: stopTop + 28, left: 875, right: 957 },
    code: { top: codeTop, bottom: codeTop + 24, left: 900, right: 980 },
    ...(card && { canvas: card }),
  };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(
    this: HTMLElement
  ) {
    if (workingToggle && this.hasAttribute('data-message-disclosure-toggle')) {
      return rectOf(workingToggle);
    }
    if (this.dataset.testid === 'rail' || this.dataset.testid === 'toolbar') {
      const top = rowTop + offset + (Number.parseFloat(this.style.insetBlockStart) || 0);
      return rectOf({ top, bottom: top + height, left: 850, right: 1000 });
    }
    return rectOf(rects[this.dataset.testid ?? ''] ?? { top: 0, bottom: 0, left: 0, right: 0 });
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const style = computed(element);
    if ((element as HTMLElement).dataset?.testid !== 'scroller') return style;
    return { ...style, overflowY: 'auto', scrollPaddingTop: '100px' };
  });
  host = document.createElement('div');
  document.body.append(host);
  act(() => {
    root = createRoot(host!);
    root.render(<Row />);
  });
  return seen.at(-1);
};

describe('useToolbarClearance', () => {
  const stickyInsetUnderHeader = (
    senderRight?: number,
    codeActionsAt?: number,
    actionsAttribute?: string
  ) => {
    let stickyInset: number | undefined;
    renderRow(108, senderRight, codeActionsAt, actionsAttribute, {
      onClearance: (clearance) => {
        stickyInset = clearance?.stickyInset;
      },
    });
    return stickyInset;
  };

  it('renders one row at a time', () => {
    renderRow(400);
    renderRow(108);
    expect(document.querySelectorAll('[data-testid="row"]')).toHaveLength(1);
    expect(document.body.childElementCount).toBe(1);
  });

  it('keeps the usual place above a row with room above it', () => {
    expect(renderRow(400)).toBeUndefined();
  });

  it('clears the approval history button outside the hovered message but in its tile', () => {
    expect(
      renderRow(108, undefined, undefined, undefined, {
        rowHeight: 30,
        toolbar: [-30, 32],
        readingAside: true,
      })
    ).toBe(-2);
  });

  it.each([
    ['fully', 107, -2],
    ['partially', 104, -1],
  ] as const)(
    'uses only the visible area of a %s clipped link',
    (_kind, collapsedLinkTop, offset) => {
      expect(
        renderRow(108, undefined, undefined, undefined, {
          rowHeight: 30,
          toolbar: [-30, 32],
          readingAside: true,
          collapsedLinkTop,
        })
      ).toBe(offset);
    }
  );

  it('moves the toolbar below the sender line when the header covers its resting position', () => {
    // The sender line ends at 134, plus an 8 px gap; the row starts at 108.
    expect(renderRow(108, 1000)).toBe(34);
    // A sender line that ends before the toolbar's span starts, as in Compact, is no reason.
    expect(stickyInsetUnderHeader(800)).toBe(106);
  });

  it('does not request body padding when moving a reading toolbar', () => {
    const onClearance = vi.fn();
    // Below the sender, a pill at 34 would overlap the body starting at 30.
    renderRow(108, 1000, undefined, undefined, { readingBodyTop: 30, onClearance });
    // The pill moves to the row end without requesting any inset for the body.
    expect(onClearance).toHaveBeenLastCalledWith({ shift: 110, placement: undefined });
  });

  it('stays over the sender line where the buttons of a code block are further down', () => {
    // Below the sender line (34) it would cover the code block's buttons at 46 to 70, so it stays
    // clear of the header, over the sender line.
    expect(stickyInsetUnderHeader(1000, 46)).toBe(106);
    // Buttons right under the sender line, with no room below them in the 80 px row, do not push
    // it up under the header either.
    expect(stickyInsetUnderHeader(1000, 30)).toBe(106);
    // Buttons further down leave it below the sender line.
    expect(renderRow(108, 1000, 80)).toBe(34);
  });

  it('moves below the buttons of a code block at the top of a row without a sender line', () => {
    // Just below the header (-2) it would cover the buttons at 4 to 28; it goes 8 px below them.
    expect(renderRow(108, undefined, 4)).toBe(36);
    // Buttons it is clear of leave it below the header.
    expect(stickyInsetUnderHeader(undefined, 48)).toBe(106);
    // When the resting toolbar edge overlaps code block buttons at the top of the row, it moves
    // below them instead of covering them, and stays in place when clear.
    expect(renderRow(400, undefined, 4)).toBe(36);
    expect(renderRow(400, undefined, 48)).toBeUndefined();
  });

  it('stays over the sender line where the buttons of a file card are under it', () => {
    // A file card right under the sender line has its View and Download buttons at its end.
    expect(stickyInsetUnderHeader(1000, 46, 'data-file-actions')).toBe(106);
  });

  it.each([
    ['file actions', 'data-file-actions', ''],
    ['code block actions', 'data-code-block-actions', ''],
    ['a failed diagram disclosure', 'data-code-block-actions', 'disclosure'],
  ])('leaves %s clear when the header leaves no room to move the toolbar', (_name, attr, value) => {
    const onClearance = vi.fn();
    renderRow(94, undefined, 12, attr, {
      actionsValue: value,
      rowHeight: 62,
      toolbar: [-14, 32],
      onClearance,
    });
    expect(onClearance).toHaveBeenLastCalledWith({ stickyInset: 106, placement: 'obstructed' });
  });

  it('keeps a travelling toolbar off an inline Canvas in its own reply', () => {
    expect(renderRow(108, undefined, 4, INLINE_CANVAS_ATTRIBUTE)).toBe(36);
    const onClearance = vi.fn();
    renderRow(94, undefined, 12, INLINE_CANVAS_ATTRIBUTE, {
      rowHeight: 62,
      toolbar: [-14, 32],
      onClearance,
    });
    expect(onClearance).toHaveBeenLastCalledWith({ stickyInset: 106, placement: 'obstructed' });
  });

  it('rechecks clearance on changes to row, toolbar or sender line size', () => {
    const observed: Element[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(element: Element) {
          observed.push(element);
        }

        disconnect() {}
      }
    );
    renderRow(108, 1000);
    expect(observed.map((element) => (element as HTMLElement).dataset.testid)).toEqual([
      'row',
      'toolbar',
      'scroller',
      'sender',
    ]);
  });

  it('lets the pill stick below the header, including with controls elsewhere in the row', () => {
    const onClearance = vi.fn();
    expect(renderRow(90, undefined, 80, undefined, { onClearance })).toBeUndefined();
    expect(onClearance).toHaveBeenLastCalledWith({ stickyInset: 106, placement: undefined });
  });

  it('travels from the painted banner edge for a thread root, but not a reply', () => {
    const onClearance = vi.fn();
    const place = (rowTop: number, isThreadRoot: boolean, toolTop?: number) =>
      renderRow(rowTop, 800, toolTop, STICKY_ACTIVITY_HEADER_ATTRIBUTE, {
        rowHeight: 120,
        toolbar: [-10, 32],
        isThreadRoot,
        threadHeaderBottomGap: 32,
        onClearance,
      });
    // The root starts traveling at y=74 (painted edge at 68 plus 6 px), not 106.
    expect(place(60, true)).toBeUndefined();
    expect(onClearance).toHaveBeenLastCalledWith({ stickyInset: 74, placement: undefined });
    expect(place(60, false)).toBeUndefined();
    expect(onClearance).toHaveBeenLastCalledWith({ stickyInset: 106, placement: undefined });
    // It still moves 8 px past a sticky tool header in its path.
    expect(place(60, true, 48)).toBe(80);
    // A pinned header at y=72..96 stays clear as the row's remaining space shrinks.
    expect(place(20, true, 52)).toBe(84); // Toolbar at y=104, with the full 8 px gap.
    expect(place(16, true, 56)).toBe(84); // Toolbar at y=100, with only 4 px to spare.
    // An expanded header further down the root does not change its resting position.
    expect(place(108, true, 48)).toBeUndefined();
  });

  it('keeps the toolbar below a wide thread root sender line across a small scroll', () => {
    const place = (rowTop: number) =>
      renderRow(rowTop, 1000, undefined, undefined, {
        rowHeight: 60,
        toolbar: [-10, 32],
        isThreadRoot: true,
        threadHeaderBottomGap: 32,
      });
    expect(place(108)).toBe(34);
    expect(place(105)).toBe(34);
  });

  const card = { top: 158, bottom: 388, left: 650, right: 980 };
  const nearCanvas = (top: number, options: Parameters<typeof renderRow>[4], sender?: number) =>
    renderRow(400, sender, undefined, undefined, { ...options, toolbar: [top, 32] });

  // Modern follow-ups rest at -14 px; Bubble and Compact rest at -26 px.
  it.each([-14, -26])('clears a preceding canvas from a resting offset of %i px', (top) => {
    expect(nearCanvas(top, { card })).toBe(-4);
  });

  it('refuses to float a short narrow headered row above its sender line onto the canvas', () => {
    expect(nearCanvas(-10, { rowHeight: 60 }, 1000)).toBe(-32);
    expect(nearCanvas(-10, { rowHeight: 60, card }, 1000)).toBe(34);
  });

  it('keeps Working and the sender clear of the toolbar on a short live reply', () => {
    const toggle = { top: 359, bottom: 395, left: 760, right: 995 };
    const place = (workingToggle: Rect) =>
      renderRow(400, 1000, undefined, undefined, {
        rowHeight: 70,
        toolbar: [-32, 32],
        workingToggle,
      });

    expect(place(toggle)).toBe(34);
    expect(place({ ...toggle, right: 800 })).toBeUndefined();
  });

  it.each([
    { rowHeight: 58, senderRight: 800, stopAt: 28, offset: 0, placement: 'obstructed' },
    { rowHeight: 80, senderRight: 1000, stopAt: 40, offset: 32, placement: 'obstructed' },
    { rowHeight: 102, senderRight: 1000, stopAt: 72, offset: 32, placement: undefined },
    { rowHeight: 58, senderRight: 1000, stopAt: undefined, offset: 32, placement: 'obstructed' },
  ])('checks $offset px toolbar clearance on a $rowHeight px live reply', (fixture) => {
    const { rowHeight, senderRight, stopAt, offset, placement } = fixture;
    const onClearance = vi.fn();
    renderRow(400, senderRight, undefined, undefined, {
      rowHeight,
      senderBottom: 24,
      stopAt,
      toolbar: [-26, 32],
      workingToggle: { top: 356, bottom: 392, left: 760, right: 995 },
      onClearance,
    });
    expect(onClearance).toHaveBeenLastCalledWith({ shift: offset + 26, placement });
  });

  it.each([false, true])('guards sibling displacement from Working (canvas=%s)', (withCanvas) => {
    const onClearance = vi.fn();
    const place = (workingToggle?: Rect) =>
      renderRow(400, 800, undefined, undefined, {
        rowHeight: 58,
        stopAt: 28,
        toolbar: [-26, 32],
        card: withCanvas ? { ...card, bottom: 392 } : undefined,
        folded: true,
        workingToggle,
        onClearance,
      });
    expect(place()).toBe(withCanvas ? 0 : undefined);

    place({ top: 356, bottom: 392, left: 760, right: 995 });
    expect(onClearance).toHaveBeenLastCalledWith({
      shift: 26,
      placement: withCanvas ? undefined : 'obstructed',
    });
  });

  it('keeps a quick reaction in place when its first chip grows a short headered row', () => {
    let resize: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(schedule: () => void) {
          resize = schedule;
        }

        observe() {}

        disconnect() {}
      }
    );
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback)
    );
    const cardAbove = { ...card, bottom: 340 };
    expect(nearCanvas(-10, { rowHeight: 60, reactionHeight: 32, card: cardAbove }, 1000)).toBe(-32);
    const row = document.querySelector<HTMLElement>('[data-testid="row"]')!;
    const toolbar = row.querySelector<HTMLElement>('[data-testid="toolbar"]')!;
    expect(toolbar.style.insetBlockStart).toBe('-22px');
    act(() => {
      toolbar.querySelector('button')!.click();
      resize?.();
      frames.shift()?.(0);
    });
    expect(row.getBoundingClientRect().height).toBe(92);
    expect(toolbar.style.insetBlockStart).toBe('-22px');

    // An expanded canvas in the preceding row now blocks the above-sender position.
    cardAbove.bottom = 388;
    act(() => {
      // A scroll inside the row (such as a wide table) does not bubble to the timeline.
      row.dispatchEvent(new Event('scroll'));
      frames.shift()?.(0);
    });
    expect(toolbar.style.insetBlockStart).toBe('44px');
  });

  it('ignores cards that do not reach the toolbar or belong to a later row', () => {
    expect(nearCanvas(-14, { card: { ...card, right: 800 } })).toBeUndefined();
    expect(nearCanvas(-14, { card: { ...card, bottom: 360 } })).toBeUndefined();
    expect(
      nearCanvas(-14, { rowHeight: 16, cardBelow: true, card: { ...card, top: 416, bottom: 500 } })
    ).toBeUndefined();
  });
});

describe('toolbarOffset', () => {
  it('goes below two button groups only to a spot clear of both', () => {
    const groups = [
      { top: 4, bottom: 28 },
      { top: 64, bottom: 88 },
    ];
    // Below the first group (36) it would cover the second, and below the second (96) it would
    // reach past the 120 px row: it stays.
    expect(toolbarOffset(-36, 0, 120, 42, [], undefined, groups)).toBe(0);
    // In a taller row it goes below both.
    expect(toolbarOffset(-36, 0, 400, 42, [], undefined, groups)).toBe(96);
  });

  it('goes to the nearest clear spot below the buttons, never up', () => {
    // Below the first group (36) is clear of the second, at 100.
    const apart = [
      { top: 4, bottom: 28 },
      { top: 100, bottom: 124 },
    ];
    expect(toolbarOffset(-36, 0, 400, 42, [], undefined, apart)).toBe(36);
    // Below a group above the toolbar (-68) would be back under the header.
    const above = [
      { top: -100, bottom: -76 },
      { top: 20, bottom: 44 },
    ];
    expect(toolbarOffset(-36, 0, 400, 42, [], undefined, above)).toBe(52);
  });

  it('stays below what floats over the timeline in a row too short to go below the buttons', () => {
    // A file card's buttons from 18 to 50 px in a 68 px row without a sender line.
    expect(toolbarOffset(-36, 10, 68, 42, [], undefined, [{ top: 18, bottom: 50 }])).toBe(10);
  });

  // A 42 px toolbar that usually sits 36 px above a 60 px row.
  const place = (covered: number, folds: Parameters<typeof toolbarOffset>[4] = []) =>
    toolbarOffset(-36, covered, 60, 42, folds);

  it('keeps the usual place when nothing is in the way', () => {
    expect(place(-200)).toBeUndefined();
    // A fold button far above the toolbar is no reason to move.
    expect(place(-200, [{ top: -120, bottom: -88, ownRow: false }])).toBeUndefined();
  });

  it('moves below the Show less button of the long message above, 8 px clear of it', () => {
    expect(place(-200, [{ top: -46, bottom: -14, ownRow: false }])).toBe(-6);
  });

  it('moves above the fold button of its own row when that row is scrolled under the header', () => {
    // The header ends 40 px into the row, which pins the toolbar 4 px above the row's bottom,
    // onto the row's own button; it goes up, 8 px clear of that button, instead.
    expect(place(40)).toBe(14);
    expect(place(40, [{ top: 20, bottom: 52, ownRow: true }])).toBe(-30);
  });

  describe('with the sender line of its row from 4 to 26 px', () => {
    const sender = { top: 4, bottom: 26 };
    const placeWithSender = (
      covered: number,
      folds: Parameters<typeof toolbarOffset>[4] = [],
      rowHeight = 90
    ) => toolbarOffset(-36, covered, rowHeight, 42, folds, sender);

    it('keeps the usual place, which ends just inside the row', () => {
      expect(placeWithSender(-200)).toBeUndefined();
    });

    it('moves below the sender line when the fold button of the message above pushes it down', () => {
      // Under Show less it would cover the end of the sender line, with the time and the reply
      // details button; it goes 8 px below the line instead.
      expect(placeWithSender(-200, [{ top: -46, bottom: -14, ownRow: false }])).toBe(34);
    });

    it('moves below the sender line when what floats over the timeline pushes it down', () => {
      expect(placeWithSender(10)).toBe(34);
    });

    it('ignores a sender line hidden under the header', () => {
      expect(placeWithSender(40, [], 60)).toBe(14);
    });

    it('moves below the buttons right under the sender line where it would cover them', () => {
      // Over the sender line it would reach the buttons at 30 to 54; it goes 8 px below them.
      expect(toolbarOffset(-36, 0, 400, 42, [], sender, [{ top: 30, bottom: 54 }])).toBe(62);
    });

    it('stays over the sender line where there is no room below the buttons under it', () => {
      // A file card's View and Download buttons from 42 to 74 px in a 92 px row: below them the
      // 42 px toolbar would reach into the next row.
      expect(toolbarOffset(-36, 0, 92, 42, [], sender, [{ top: 42, bottom: 74 }])).toBe(0);
    });

    // The fold button of the long message above, and the row's own Show less, which sticks to
    // the bottom of the view, here 60 px into the row.
    const foldAboveAndOwn = [
      { top: -46, bottom: -14, ownRow: false },
      { top: 60, bottom: 92, ownRow: true },
    ];

    it('stays under the fold button above when below the buttons is its own Show less', () => {
      const actions = [{ top: 30, bottom: 54 }];
      expect(toolbarOffset(-36, -200, 400, 42, foldAboveAndOwn, sender, actions)).toBe(-6);
    });

    it('stays under the fold button above when its own Show less is below the sender line', () => {
      // Below the sender line it would cover its own Show less.
      expect(toolbarOffset(-36, -200, 400, 42, foldAboveAndOwn, sender)).toBe(-6);
    });
  });
});

describe('headered and collapsed compact toolbar placement', () => {
  it('stays docked at -10 px when the header is visible below the sticky banner', () => {
    expect(toolbarOffset(-10, -16, 120, 32, [])).toBeUndefined();
    expect(toolbarOffset(-10, -10, 120, 32, [])).toBeUndefined();
  });

  it('travels smoothly below the sticky banner on tall scrolled replies and stops 4 px before the bottom', () => {
    expect(toolbarOffset(-10, -9, 400, 32, [])).toBe(-9);
    expect(toolbarOffset(-10, 48, 400, 32, [])).toBe(48);
    expect(toolbarOffset(-10, 390, 400, 32, [])).toBe(364);
  });

  it('keeps clear of a tight sender line on tall and short narrow Modern headered rows', () => {
    const sender = { top: 4, bottom: 26 };
    // Narrow viewport / long username with room below: moves 8 px below the sender line.
    expect(toolbarOffset(-10, -10, 120, 32, [], sender)).toBe(34);
    // Short 1-line narrow row with room above: floats cleanly above the row edge at -height.
    expect(toolbarOffset(-10, -100, 60, 32, [], sender)).toBe(-32);
    // Short 1-line narrow row with a fold button above blocking -height: moves below senderLine.
    expect(
      toolbarOffset(-10, -100, 60, 32, [{ top: -46, bottom: -14, ownRow: false }], sender)
    ).toBe(34);
    // Short 1-line narrow row right under the sticky header blocking -height: moves below senderLine.
    expect(toolbarOffset(-10, -10, 60, 32, [], sender)).toBe(34);
  });

  it('keeps clear of the taller sender line on coarse-pointer Modern headered rows', () => {
    const sender = { top: 4, bottom: 48 };
    expect(toolbarOffset(2, -10, 120, 38, [])).toBeUndefined();
    expect(toolbarOffset(2, -10, 120, 38, [], sender)).toBe(56);
    expect(toolbarOffset(1, -100, 120, 20, [], { top: 2, bottom: 46 })).toBe(54);
  });

  it('lets Bubble and Compact pills graze the sender line only at rest', () => {
    const sender = { top: 4, bottom: 26 };
    expect(toolbarOffset(-26, -100, 120, 32, [], sender)).toBeUndefined();
    // Now it reaches 8 px into the row, still above the sender line's midpoint.
    expect(toolbarOffset(-26, -24, 120, 32, [], sender)).toBe(34);
  });

  const codeActions = [{ top: 9, bottom: 33 }];
  const placeWithCode = (rowHeight: number, covered = -54, currentOffset?: number) =>
    toolbarOffset(-14, covered, rowHeight, 32, [], undefined, codeActions, currentOffset);

  it('clears code block actions on a collapsed follow-up row (usual = -14) even mid-thread', () => {
    // Below when it fits, above when below would overflow.
    expect(placeWithCode(400)).toBe(41);
    expect(placeWithCode(68)).toBe(-31);
  });

  it('keeps the open toolbar above code actions when a reaction chip grows a collapsed row', () => {
    const above = placeWithCode(68);
    expect(placeWithCode(100)).toBe(41);
    expect(placeWithCode(100, -54, above)).toBe(-31);
  });

  it('moves the open toolbar below code actions if the sticky header blocks the spot above', () => {
    const above = placeWithCode(68);
    expect(placeWithCode(100, -28, above)).toBe(41);
  });
});
