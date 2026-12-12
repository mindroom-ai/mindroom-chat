import type { Page } from '@playwright/test';

export type Ride = 'A' | 'B' | 'C' | 'D';
export type RideInput = {
  ride: Ride;
  rowlessIds: string[];
  flightPx: number;
  speed: number;
  blankPx: number;
};
export type SampleOptions = {
  frameDeltaMs?: number | null;
  event?: Event | null;
  suppressed?: boolean;
  dispatchMs?: number | null;
};

type Source = 'frame' | 'pre' | 'post' | 'gap-release' | 'row-report';
type Bounds = { top: number; bottom: number; left: number; right: number };
type Geometry = { band: Bounds; jump: Bounds | null };
export type Point = Geometry & {
  phase: string;
  atMs: number;
  distancePx: number;
  scrollTop: number;
};
export type Sample = {
  source: Source;
  phase: string;
  atMs: number;
  frameDeltaMs: number | null;
  deliveryGap: { px: number; ms: number } | null;
  nativeEvent: boolean | null;
  suppressed: boolean;
  dispatchMs: number | null;
  coveredPx: number;
  coveredRatio: number;
  maxGapPx: number;
  scrollTop: number;
  scrollLagPx: number;
  holdOffset: number;
  windowItemCount: number;
  mountedDomCount: number;
  committedItemCount: number;
  rowReportHeld: boolean;
};

type Item = { key: unknown; size: number };
type Virtualizer = {
  scrollElement: HTMLElement | null;
  scrollOffset: number | null;
  isScrolling: boolean;
  _holdOffset?: number;
  getVirtualItems: () => Item[];
  measurementsCache: Item[];
  itemSizeCache: Map<unknown, number>;
};
type List = {
  virtualizer: Virtualizer;
  ledger: { rowReportHoldActive?: () => boolean };
  heldLayout: { virtualItems: Item[] };
};
export type Fiber = {
  memoizedProps?: { list?: List };
  return: Fiber | null;
  alternate: Fiber | null;
};
export type ProbeWindow = Window & {
  fastScrollPoint?: () => Point;
  captureFastScroll: (label: string, point: Point) => Promise<void>;
};

export const readFastScrollPoint = (page: Page) =>
  page.evaluate(() => {
    const point = (window as unknown as ProbeWindow).fastScrollPoint;
    if (!point) throw new Error('Probe is not recording');
    return point();
  });

export const round = (value: number) => Number(value.toFixed(3));

export function summarize(samples: Sample[]) {
  const frames = samples.filter((s) => s.source === 'frame');
  const pre = samples.filter((s) => s.source === 'pre');
  const post = samples.filter((s) => s.source === 'post');
  const held = samples.filter((s) => s.rowReportHeld);
  const dispatch = post.flatMap((s) => s.dispatchMs ?? []);
  const intervals = frames.flatMap((s) => s.frameDeltaMs ?? []);
  const mean = (values: number[]) =>
    values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null;
  const max = (values: number[]) => (values.length ? round(Math.max(...values)) : null);
  const coverage = (group: Sample[]) => ({
    n: group.length,
    minRatio: group.length ? round(Math.min(...group.map((s) => s.coveredRatio))) : null,
    worstBlankPx: max(group.map((s) => s.maxGapPx)),
    empty: group.filter((s) => s.coveredPx === 0).length,
    maxLagPx: max(group.map((s) => s.scrollLagPx)),
    maxAbsResidualLagPx: max(group.map((s) => Math.abs(s.scrollLagPx - s.holdOffset))),
  });
  return {
    frame: coverage(frames),
    pre: coverage(pre),
    post: coverage(post),
    held: coverage(held),
    maxHoldPx: max(samples.map((s) => s.holdOffset)),
    minHoldPx: samples.length ? round(Math.min(...samples.map((s) => s.holdOffset))) : null,
    scrollDispatchMs: { avg: mean(dispatch), max: max(dispatch) },
    frameDeltaMs: { avg: mean(intervals), max: max(intervals) },
    suppressedNativeEvents: pre.filter((s) => s.suppressed && s.nativeEvent).length,
    domUnderWindow: samples.some((s) => s.mountedDomCount < s.windowItemCount),
    heldWindowShortfall: held.some(
      (s) => s.committedItemCount >= 0 && s.committedItemCount < s.windowItemCount
    ),
  };
}

export type Shot = { label: string; requested: Point; before: Point; after: Point; png: Buffer };

// Decode Playwright's real painted PNG on a canvas without a test dependency or screenshot-time
// style changes. Ignore the Jump to Latest pill (and a few pixels of shadow), the viewport's
// outer scrollbar gutters and all non-message chrome. A blank scanline has no RGB contrast.
export async function inspectPng(page: Page, shot: Shot) {
  const { label, requested, before, after, png } = shot;
  const paint = await page.evaluate(
    async ({ encoded, before, after }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${encoded}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Cannot decode probe screenshot');
      ctx.drawImage(image, 0, 0);
      // scale:'css' makes image coordinates match CSS pixels, even with DPR > 1.
      const left = Math.max(0, Math.ceil(Math.max(before.band.left, after.band.left) + 13));
      const right = Math.min(
        image.width,
        Math.floor(Math.min(before.band.right, after.band.right) - 13)
      );
      const top = Math.max(0, Math.ceil(Math.max(before.band.top, after.band.top)));
      const bottom = Math.min(
        image.height,
        Math.floor(Math.min(before.band.bottom, after.band.bottom))
      );
      const width = right - left;
      const height = bottom - top;
      if (width <= 0 || height <= 0) throw new Error('Screenshot has no common message viewport');
      const masks = [before.jump, after.jump];
      const { data } = ctx.getImageData(left, top, width, height);
      let blankScanlines = 0;
      let longestBlankRunPx = 0;
      let blankRun = 0;
      for (let y = 0; y < height; y += 1) {
        let contrast = false;
        let anchor = -1;
        for (let x = 0; x < width; x += 1) {
          if (
            masks.some(
              (r) =>
                r &&
                x + left >= r.left - 8 &&
                x + left <= r.right + 8 &&
                y + top >= r.top - 8 &&
                y + top <= r.bottom + 8
            )
          )
            continue;
          const pixel = (y * width + x) * 4;
          if (anchor < 0) anchor = pixel;
          for (let channel = 0; channel < 3; channel += 1) {
            if (Math.abs(data[pixel + channel]! - data[anchor + channel]!) > 8) contrast = true;
          }
          if (contrast) break;
        }
        blankRun = !contrast && anchor >= 0 ? blankRun + 1 : 0;
        blankScanlines += Number(blankRun > 0);
        longestBlankRunPx = Math.max(longestBlankRunPx, blankRun);
      }
      return {
        scannedHeight: height,
        blankScanlines,
        longestBlankRunPx,
        blank: blankScanlines / height >= 0.99,
      };
    },
    { encoded: png.toString('base64'), before, after }
  );
  return {
    label,
    requestedAtMs: round(requested.atMs),
    beforeAtMs: round(before.atMs),
    afterAtMs: round(after.atMs),
    beforeDistancePx: round(before.distancePx),
    afterDistancePx: round(after.distancePx),
    samePhase: requested.phase === before.phase && before.phase === after.phase,
    movedDuringCapture: before.scrollTop !== after.scrollTop,
    ...paint,
  };
}
