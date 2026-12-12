import type * as Coverage from './fastScrollCoverageMetrics';

// This function runs as one page.evaluate so the ride is timed in the browser, not over CDP.
export async function recordRide(input: Coverage.RideInput) {
  const { ride, rowlessIds, flightPx, speed, blankPx } = input;
  const probe = window as unknown as Coverage.ProbeWindow;
  const rows = document.querySelector<HTMLElement>('[data-timeline-rows][data-thread-count]');
  const key = rows && Object.keys(rows).find((name) => name.startsWith('__reactFiber$'));
  let fiber = key ? (rows as unknown as Record<string, Coverage.Fiber>)[key] : null;
  while (fiber && !fiber.memoizedProps?.list?.virtualizer) fiber = fiber.return;
  const v = fiber?.memoizedProps?.list?.virtualizer;
  const scroller = v?.scrollElement;
  if (!rows || !v || !scroller || !fiber) throw new Error('Thread virtualizer not mounted');
  const viewportFiber = fiber;
  // DOM host fiber can point to either side of React's double buffer. Read the committed side.
  const list = () => {
    let root = viewportFiber;
    while (root.return) root = root.return;
    const current = (root as Coverage.Fiber & { stateNode?: { current: Coverage.Fiber } }).stateNode
      ?.current;
    return (current === root ? viewportFiber : viewportFiber.alternate)?.memoizedProps?.list;
  };

  const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
  const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
  const readHold = () => v._holdOffset ?? 0;
  const waitForSettledReset = async () => {
    const deadline = performance.now() + 2_000;
    let quietFrames = 0;
    while (performance.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await nextFrame();
      const synced = Math.abs((v.scrollOffset ?? -1) - scroller.scrollTop) < 1;
      quietFrames = synced && !v.isScrolling && readHold() === 0 ? quietFrames + 1 : 0;
      if (quietFrames >= 2) return;
    }
    throw new Error('Warm reset did not settle within 2 seconds');
  };
  const maxTop = () => scroller.scrollHeight - scroller.clientHeight;
  const composer = document.querySelector('[data-composer-expanded]');
  const header = scroller.querySelector('[data-thread-header]');
  const rect = ({ top, bottom, left, right }: DOMRect) => ({ top, bottom, left, right });
  const cssPx = (value: string) => Number.parseFloat(value) || 0;
  const geometry = () => {
    const raw = rect(scroller.getBoundingClientRect());
    const css = getComputedStyle(scroller);
    const composerRect = composer?.getBoundingClientRect();
    const headerRect = header?.getBoundingClientRect();
    const insetBottom = cssPx(css.scrollPaddingBottom);
    // Remove the intentional tail gutter only within its own distance of the live end.
    // Never derive the band from mounted rows (that would hide the holes we want to count).
    const tailGutter = Math.max(
      0,
      cssPx(getComputedStyle(rows.parentElement ?? rows).paddingBottom) - insetBottom
    );
    const tailVisible = Math.max(0, tailGutter - (maxTop() - scroller.scrollTop));
    const usableBottom = Math.min(raw.bottom - insetBottom, window.innerHeight);
    const jump = scroller.parentElement?.querySelector('[data-jump-to-latest] button');
    return {
      band: {
        ...raw,
        top: Math.max(0, raw.top + cssPx(css.scrollPaddingTop), headerRect?.bottom ?? 0),
        bottom:
          Math.min(
            usableBottom,
            composerRect && composerRect.top > raw.top ? composerRect.top : usableBottom
          ) - tailVisible,
      },
      jump: jump ? rect(jump.getBoundingClientRect()) : null,
    };
  };

  // Allow opening scroll pinning and font layout to settle without warming older rows.
  await document.fonts.ready;
  scroller.scrollTop = maxTop();
  await wait(420);
  const startScrollTop = scroller.scrollTop;
  const startHeight = scroller.scrollHeight;
  const startedAtBottom = Math.abs(startScrollTop - maxTop()) <= 1;
  const startAt = performance.now();
  let phase = { A: 'flick', B: 'busy', C: 'smooth-first', D: 'approach' }[ride];
  let phaseTop = startScrollTop;
  let minTop = startScrollTop;
  let gap: { top: number; atMs: number } | null = null;
  let raf: number;
  let lastFrame: number | undefined;
  let resizeReports = 0;
  let heldResizeReports = 0;
  let heldScrollSteps = 0;
  let maxHeldScrollStepPx = 0;
  let heldColdAdmissions = 0;
  let coldApproachItems = 0;
  let smoothFirstTravelPx = 0;
  let coldSmoothTravelPx = 0;
  const warmSmoothTravelPx: number[] = [];
  const smoothAttempts: { phase: string; atMs: number; from: number; target: number }[] = [];
  const appScrollWrites: { atMs: number; from: number; to: number | null; behavior: string }[] = [];
  const nativeScrollTo = scroller.scrollTo.bind(scroller);
  if (ride === 'C') {
    scroller.scrollTo = (x?: number | ScrollToOptions, y?: number) => {
      appScrollWrites.push({
        atMs: performance.now() - startAt,
        from: scroller.scrollTop,
        to: typeof x === 'number' ? (y ?? null) : (x?.top ?? null),
        behavior: typeof x === 'number' ? 'numeric' : (x?.behavior ?? 'auto'),
      });
      if (typeof x === 'number') nativeScrollTo(x, y ?? 0);
      else nativeScrollTo(x);
    };
  }
  const samples: Coverage.Sample[] = [];
  const busyBursts: number[] = [];
  const captureRequests = new Map<string, Promise<void>>();
  const messageHeights = new Map<string, number>();
  const turns = new Set<number>();
  const rowless = new Set(rowlessIds);
  let resizeObserver: ResizeObserver | undefined;
  const mountedRows = () => rows.querySelectorAll<HTMLElement>(':scope > [data-index]');
  const census = () => {
    for (const tile of mountedRows()) {
      const height = tile.getBoundingClientRect().height;
      if (height <= 0) continue;
      const turn = tile.querySelector('[data-turn-break] [aria-expanded="false"]');
      if (turn) turns.add(Number(tile.dataset.index));
      const message = tile.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId;
      if (message) messageHeights.set(message, height);
    }
  };
  const point = (): Coverage.Point => ({
    ...geometry(),
    atMs: performance.now() - startAt,
    scrollTop: scroller.scrollTop,
    distancePx: phaseTop - scroller.scrollTop,
    phase,
  });
  probe.fastScrollPoint = point;
  const capture = (label: string) => {
    if (captureRequests.has(label)) return undefined;
    const request = probe.captureFastScroll(label, point());
    captureRequests.set(label, request);
    return request;
  };
  const sample = (
    source: Coverage.Sample['source'],
    {
      frameDeltaMs = null,
      event = null,
      suppressed = false,
      dispatchMs = null,
    }: Coverage.SampleOptions = {}
  ) => {
    const atMs = performance.now() - startAt;
    const { band } = geometry();
    const { top, bottom } = band;
    const scrollTop = scroller.scrollTop;
    minTop = Math.min(minTop, scrollTop);
    const tiles = mountedRows();
    const intervals: [number, number][] = [];
    for (const tile of tiles) {
      const bounds = tile.getBoundingClientRect();
      if (bounds.height > 0 && bounds.top < bottom && bounds.bottom > top) {
        intervals.push([Math.max(top, bounds.top), Math.min(bottom, bounds.bottom)]);
      }
    }
    intervals.sort(([a], [b]) => a - b);
    let coveredPx = 0;
    let maxGapPx = 0;
    let end = top;
    for (const [lo, hi] of intervals) {
      maxGapPx = Math.max(maxGapPx, lo - end);
      coveredPx += Math.max(0, hi - Math.max(lo, end));
      end = Math.max(end, hi);
    }
    const visibleHeight = bottom - top;
    if (visibleHeight <= 0) throw new Error('Thread has no readable message viewport');
    const current = list();
    const record: Coverage.Sample = {
      source,
      phase,
      atMs,
      frameDeltaMs,
      deliveryGap: gap && { px: gap.top - scrollTop, ms: atMs - gap.atMs },
      nativeEvent: event?.isTrusted ?? null,
      suppressed,
      dispatchMs,
      coveredPx,
      coveredRatio: coveredPx / visibleHeight,
      maxGapPx: Math.max(maxGapPx, bottom - end),
      scrollTop,
      scrollLagPx: (v.scrollOffset ?? 0) - scrollTop,
      holdOffset: readHold(),
      windowItemCount: v.getVirtualItems().length,
      mountedDomCount: tiles.length,
      committedItemCount: current?.heldLayout.virtualItems.length ?? -1,
      rowReportHeld: current?.ledger.rowReportHoldActive?.() ?? false,
    };
    samples.push(record);
    return record;
  };

  let handlerStart = 0;
  const pre = (event: Event) => {
    if (event.target !== scroller) return;
    sample('pre', { event, suppressed: gap !== null });
    handlerStart = performance.now();
    // This target-capture listener runs before the virtualizer's non-capture listener,
    // even though that listener was installed earlier. Used only for the controlled gap.
    if (gap) event.stopImmediatePropagation();
  };
  const post = (event: Event) => {
    if (event.target !== scroller) return;
    const record = sample('post', { event, dispatchMs: performance.now() - handlerStart });
    if (record.maxGapPx > blankPx && record.rowReportHeld) void capture(`${phase}-held-hole`);
  };
  const frame = (timestamp: number) => {
    const record = sample('frame', {
      frameDeltaMs: lastFrame === undefined ? null : timestamp - lastFrame,
    });
    lastFrame = timestamp;
    const distance = phaseTop - record.scrollTop;
    if (phase === 'smooth-first' && distance >= 120 && distance < flightPx - 500) {
      void capture('smooth-cold');
    }
    if (phase === 'smooth-warm') {
      const warmPass = warmSmoothTravelPx.length;
      const trigger = warmPass === 0 ? 250 : 4_000;
      if (distance >= trigger && distance < flightPx - 500) {
        void capture(`smooth-warm-${warmPass + 1}`);
      }
    }
    if (!gap && record.maxGapPx > blankPx && distance > 0) {
      void capture(`${phase}-frame-hole`);
      if (record.coveredPx === 0) void capture(`${phase}-frame-empty`);
    }
    raf = requestAnimationFrame(frame);
  };
  const touch = (type: 'touchstart' | 'touchend') =>
    scroller.dispatchEvent(new Event(type, { bubbles: true }));
  const dispatch = () => scroller.dispatchEvent(new Event('scroll'));
  const changePhase = (name: string) => {
    phase = name;
    phaseTop = scroller.scrollTop;
  };

  // Assign native scrollTop, letting the engine deliver its normal scroll events. During a
  // busy burst, the next step catches up to the wall clock (not a simulated compositor).
  const flick = async (distance: number, busy: boolean) => {
    let last = await nextFrame();
    const deadline = last + 15_000;
    let driven = 0;
    for (let i = 0; driven < distance && last < deadline; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const now = await nextFrame();
      const step = Math.min(distance - driven, speed * Math.min(140, now - last));
      last = now;
      scroller.scrollTop -= step;
      driven += step;
      if (busy && i % 7 === 3) {
        const before = performance.now();
        const until = before + [95, 115, 130][busyBursts.length % 3]!;
        while (performance.now() < until) {
          /* Intentionally occupy the main thread. */
        }
        busyBursts.push(performance.now() - before);
      }
    }
    await nextFrame();
  };

  const deliveryGap = async (name: string, stepPx: number, steps: number, stopAtEmpty = false) => {
    changePhase(name);
    gap = { top: scroller.scrollTop, atMs: performance.now() - startAt };
    for (let i = 1; i <= steps; i += 1) {
      scroller.scrollTop = phaseTop - i * stepPx;
      // Wait for a rAF and the browser's suppressed native delivery at each actual offset.
      // eslint-disable-next-line no-await-in-loop
      await nextFrame();
      if (stopAtEmpty && samples.at(-1)?.coveredPx === 0) break;
    }
    const atRelease = sample('gap-release');
    if (atRelease.maxGapPx > blankPx) {
      // Dwell only after the last moving-frame sample, in a separate phase. This makes the
      // PNG a paint check at that exact offset instead of a race against the release handler.
      phase = `paint-${name}`;
      await capture(phase);
      phase = name;
    }
    gap = null;
    dispatch();
    await wait(280);
  };

  const smooth = async (distance: number, resumeCold = false) => {
    const origin = scroller.scrollTop;
    const target = Math.max(0, origin - distance);
    const started = performance.now();
    let lastMove = started;
    let lastTop = origin;
    let stationaryFrames = 0;
    const startNative = () => {
      smoothAttempts.push({
        phase,
        atMs: performance.now() - startAt,
        from: scroller.scrollTop,
        target,
      });
      nativeScrollTo({ top: target, behavior: 'smooth' });
    };
    startNative();
    // Observe the original command on cold rows. Any corrective scroll can cancel it; resume
    // only after sustained stillness so one slow screenshot frame does not look like cancellation.
    while (performance.now() - started < (resumeCold ? 14_000 : 3_000)) {
      // eslint-disable-next-line no-await-in-loop
      await nextFrame();
      const now = performance.now();
      const top = scroller.scrollTop;
      if (Math.abs(lastTop - top) >= 1) {
        lastTop = top;
        lastMove = now;
        stationaryFrames = 0;
      } else stationaryFrames += 1;
      if (Math.abs(top - target) <= 2) break;
      if (now - lastMove < 200 || stationaryFrames < 3) continue;
      if (!resumeCold) break;
      if (phase === 'smooth-first') {
        smoothFirstTravelPx = origin - top;
        phase = 'smooth-resume';
      }
      startNative();
      lastMove = now;
      stationaryFrames = 0;
    }
    if (phase === 'smooth-first') smoothFirstTravelPx = origin - scroller.scrollTop;
    return origin - scroller.scrollTop;
  };

  const resizeDuringFlick = async (stepPx: number) => {
    await flick(350, false);
    const viewTop = geometry().band.top;
    const tile = [...mountedRows()]
      .map((row) => ({ row, bounds: row.getBoundingClientRect() }))
      .filter(
        ({ row, bounds }) =>
          bounds.bottom < viewTop + 200 &&
          bounds.height > 0 &&
          !!row.querySelector('[data-find-searchable="body"]')
      )
      .sort(
        (a, b) => Math.abs(a.bounds.bottom - viewTop) - Math.abs(b.bounds.bottom - viewTop)
      )[0]?.row;
    const body = tile?.querySelector('[data-find-searchable="body"]');
    if (!tile || !body) return;
    const addition = document.createElement('p');
    addition.textContent = 'A sample marker stands by the boardwalk. '.repeat(12);
    await new Promise<void>((resolve) => {
      const timeout = window.setTimeout(() => {
        resizeObserver?.disconnect();
        resolve();
      }, 500);
      resizeObserver = new ResizeObserver(() => {
        resizeObserver?.disconnect();
        clearTimeout(timeout);
        resizeReports += 1;
        // Native RO measures the tile first. Observe after its microtask commit, but before
        // the ledger's release timer. No hold flags, measurements or virtualizer methods are written.
        queueMicrotask(() => {
          const before = sample('row-report');
          if (before.rowReportHeld) {
            heldResizeReports += 1;
            for (const step of [110, stepPx]) {
              if (!list()?.ledger.rowReportHoldActive?.()) break;
              const cacheSizeBefore = v.itemSizeCache.size;
              const beforeTop = scroller.scrollTop;
              scroller.scrollTop -= step;
              const actualStep = Math.max(0, beforeTop - scroller.scrollTop);
              dispatch();
              heldScrollSteps += 1;
              maxHeldScrollStepPx = Math.max(maxHeldScrollStepPx, actualStep);
              heldColdAdmissions += v.itemSizeCache.size - cacheSizeBefore;
              sample('row-report');
            }
          }
          resolve();
        });
      });
      resizeObserver.observe(tile, { box: 'border-box' });
      body.append(addition);
    });
    await wait(45);
  };

  scroller.addEventListener('scroll', pre, { capture: true });
  scroller.addEventListener('scroll', post);
  raf = requestAnimationFrame(frame);
  try {
    if (ride !== 'C') touch('touchstart');
    if (ride === 'A') await flick(flightPx, false);
    if (ride === 'B') {
      await flick(10_000, true);
      await wait(220);
      await deliveryGap('gap-900', 180, 5);
      await deliveryGap('gap-1800', 360, 5);
      await deliveryGap('gap-threshold', 225, 16, true);
    }
    if (ride === 'C') {
      coldSmoothTravelPx = await smooth(flightPx, true);
      // Warm controls reuse the same corridor. Give each PNG its own native pass so the second
      // screenshot is not queued behind the first during WebKit's very short animation.
      for (let pass = 0; pass < 2; pass += 1) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(captureRequests.values());
        changePhase('warm-reset');
        scroller.scrollTop = maxTop();
        // eslint-disable-next-line no-await-in-loop
        await waitForSettledReset();
        changePhase('smooth-warm');
        // eslint-disable-next-line no-await-in-loop
        const travel = await smooth(flightPx);
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(captureRequests.values());
        warmSmoothTravelPx.push(travel);
      }
    }
    if (ride === 'D') {
      const before = v.itemSizeCache.size;
      await smooth(4_200);
      coldApproachItems = v.itemSizeCache.size - before;
      changePhase('resize');
      const heldSteps = [110, 650, 2_000, 2_500];
      for (let i = 0; i < 12 && heldResizeReports < heldSteps.length; i += 1) {
        const step = heldSteps[heldResizeReports]!;
        // eslint-disable-next-line no-await-in-loop
        await resizeDuringFlick(step);
      }
    }
    if (ride !== 'C') touch('touchend');
    changePhase('settle');
    await wait(400);
  } finally {
    cancelAnimationFrame(raf);
    scroller.removeEventListener('scroll', pre, true);
    scroller.removeEventListener('scroll', post);
    resizeObserver?.disconnect();
    if (ride === 'C') Reflect.deleteProperty(scroller, 'scrollTo');
  }
  await Promise.all(captureRequests.values());
  delete probe.fastScrollPoint;
  census();
  // Cold ride first. Afterwards, census the whole measured fixture in A without sampling this
  // diagnostic traversal as part of the regression. Overlapping windows cover all tile indices.
  if (ride === 'A') {
    for (let i = 0; i < 240 && scroller.scrollTop > 0; i += 1) {
      scroller.scrollTop -= 500;
      dispatch();
      // eslint-disable-next-line no-await-in-loop
      await nextFrame();
      census();
    }
    scroller.scrollTop = maxTop();
    dispatch();
    for (let i = 0; i < 240 && scroller.scrollTop > 0; i += 1) {
      census();
      scroller.scrollTop -= 500;
      dispatch();
      // eslint-disable-next-line no-await-in-loop
      await nextFrame();
    }
    census();
  }
  const heights = [...messageHeights.values()];
  let virtualRowlessEvents = 0;
  for (const { key: itemKey, size } of v.measurementsCache) {
    if (size === 0 && typeof itemKey === 'string' && rowless.has(itemKey)) virtualRowlessEvents++;
  }
  return {
    samples,
    busyBursts,
    startedAtBottom,
    travelPx: startScrollTop - minTop,
    resizeReports,
    heldResizeReports,
    heldScrollSteps,
    maxHeldScrollStepPx,
    heldColdAdmissions,
    coldApproachItems,
    smoothFirstTravelPx,
    coldSmoothTravelPx,
    warmSmoothTravelPx,
    smoothAttempts,
    appScrollWrites,
    fixture: {
      startScrollHeight: startHeight,
      virtualRowlessEvents,
      observedMessageRows: heights.length,
      observedCollapsedTurns: turns.size,
      maxMessageHeightPx: heights.length ? Math.max(...heights) : null,
    },
  };
}
