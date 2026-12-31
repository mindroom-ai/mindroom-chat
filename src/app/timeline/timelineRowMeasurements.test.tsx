// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixEvent } from 'matrix-js-sdk';
import type { Virtualizer } from '@tanstack/react-virtual';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_TURN_FOLD_VIEW, viewThreadTurnFolds, type ThreadTurnFold } from './threadTurnFolds';
import { useTimelineRowMeasurementResets } from './timelineRowMeasurements';
import { threadTimelineRowSizing } from './roomTimelineRows';

// The row that draws a turn's break measured 600 px with its long reply; folded off screen, it
// must take its estimate again rather than keep that height.

const events = ['$q', '$a1', '$a2', '$a3'].map((id) => ({ getId: () => id }) as MatrixEvent);
const fold: ThreadTurnFold = { hiddenIds: ['$a1', '$a2'], count: 2 };
const estimate = (index: number) => (index === 1 ? 42 : 30);
const EMPTY_IDS: ReadonlySet<string> = new Set();

const setup = (mountedKeys: string[], detachedKeys: string[] = []) => {
  const virtualizer = {
    elementsCache: new Map<string, { isConnected: boolean }>([
      ...mountedKeys.map((key): [string, { isConnected: boolean }] => [key, { isConnected: true }]),
      ...detachedKeys.map((key): [string, { isConnected: boolean }] => [
        key,
        { isConnected: false },
      ]),
    ]),
    resizeItem: vi.fn(),
  } as unknown as Virtualizer<HTMLDivElement, Element>;
  function Probe({
    open,
    hiddenIds = EMPTY_IDS,
  }: {
    open?: boolean;
    hiddenIds?: ReadonlySet<string>;
  }) {
    const view =
      open === undefined ? EMPTY_TURN_FOLD_VIEW : viewThreadTurnFolds([fold], () => open);
    useTimelineRowMeasurementResets({
      virtualizer,
      events,
      estimate: (index) => (hiddenIds.has(events[index]?.getId() ?? '') ? 0 : estimate(index)),
      hiddenIds,
      turnBreaks: view.breaks,
    });
    return null;
  }
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<Probe />);
  });
  const render = (open?: boolean, hiddenIds: ReadonlySet<string> = EMPTY_IDS) =>
    act(() => renderer.update(<Probe open={open} hiddenIds={hiddenIds} />));
  return { resizeItem: vi.mocked(virtualizer.resizeItem), render };
};

describe('useTimelineRowMeasurementResets', () => {
  it('gives an unmounted break row its estimate whenever its turn folds, opens or unfolds', () => {
    const { resizeItem, render } = setup([]);
    render(false);
    expect(resizeItem.mock.calls).toEqual([[1, 42]]);
    render(false);
    expect(resizeItem).toHaveBeenCalledTimes(1);
    render(true);
    expect(resizeItem.mock.calls.at(-1)).toEqual([1, 42]);
    render(undefined);
    expect(resizeItem).toHaveBeenCalledTimes(3);
  });

  it('leaves a mounted break row to measure itself', () => {
    const { resizeItem, render } = setup(['$a1']);
    render(false);
    render(true);
    expect(resizeItem).not.toHaveBeenCalled();
  });

  it('resizes a break row unmounted in the commit its turn folds, still in the cache detached', () => {
    const { resizeItem, render } = setup([], ['$a1']);
    render(false);
    expect(resizeItem.mock.calls).toEqual([[1, 42]]);
  });

  it('keeps the Load Older height when its inline thread root is hidden', () => {
    const threadEvents = [new MatrixEvent({ event_id: '$root', type: 'm.room.message' })];
    const hiddenIds = new Set(['$root']);
    const options = {
      replyPolicy: {},
      threadEvents,
      hiddenIds,
      coarsePointer: true,
      compactLayout: false,
    };
    const { estimateSize } = threadTimelineRowSizing({ ...options, threadLoadOlderAt: 0 });
    const standalone = threadTimelineRowSizing({ ...options, threadLoadOlderAt: -1 });
    const loadOlderHeight = standalone.estimateSize(0);
    const resizeItem = vi.fn();
    function Probe() {
      useTimelineRowMeasurementResets({
        virtualizer: { elementsCache: new Map(), resizeItem },
        events: threadEvents,
        estimate: estimateSize,
        hiddenIds,
      });
      return null;
    }
    act(() => {
      create(<Probe />);
    });

    expect(estimateSize(0)).toBe(loadOlderHeight);
    expect(resizeItem).toHaveBeenCalledExactlyOnceWith(0, loadOlderHeight);
  });

  it('resizes hidden rows to 0 and restores their estimate when revealed', () => {
    const { resizeItem, render } = setup(['$a2']);
    render(undefined, new Set(['$a2']));
    expect(resizeItem.mock.calls).toEqual([[2, 0]]);
    render(undefined, EMPTY_IDS);
    expect(resizeItem.mock.calls).toEqual([
      [2, 0],
      [2, 30],
    ]);
  });
});
