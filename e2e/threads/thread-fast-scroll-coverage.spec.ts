import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};
test.use(PHONE);

const ROOM = '!sample-field-notes:localhost';
const USER = '@sample_reader:localhost';
// A joined, same-homeserver mindroom_ identity is trusted by useThreadTurnFolds.
const AGENT = '@mindroom_sample_scout:localhost';
const ROOT = '$sample_root';
const TAIL = 'End of the sample field notebook.';
const TURNS = 24;
const FLIGHT_PX = 20_000;
const SPEED_PX_PER_MS = 6.5;
const MAX_BLANK_PX = 24;
const MIN_COVERAGE = 0.99;

const FIELD_NOTE =
  'The gravel path bends around a shallow pool. Several reeds lean toward the boardwalk. ' +
  'The next marker stands beside a low stone wall. The blue flag is easy to see from the gate.';

const htmlNote = (body: string, formatted_body: string) => ({
  body,
  format: 'org.matrix.custom.html',
  formatted_body,
});

function variety(turn: number, note: number) {
  const title = `Field note ${turn + 1}.${note + 1}`;
  switch (note) {
    case 0:
      return { body: `${title}: the gate is open.` };
    case 1:
      return { body: `${title}\n\n${`${FIELD_NOTE} `.repeat(2).trim()}` };
    case 2: {
      const paragraphs = Array.from({ length: 5 + (turn % 3) }, () => FIELD_NOTE);
      return htmlNote(
        [title, ...paragraphs].join('\n\n'),
        `<p>${title}</p>${paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join('')}`
      );
    }
    case 3: {
      const items = Array.from(
        { length: 5 + (turn % 4) },
        (_, i) => `Marker ${i + 1}: a painted stake stands beside the edge of the boardwalk.`
      );
      return htmlNote(
        `${title}\n${items.map((item) => `- ${item}`).join('\n')}`,
        `<p>${title}</p><ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`
      );
    }
    case 4: {
      const lines = Array.from(
        { length: turn % 4 < 2 ? 23 : 8 },
        (_, i) => `marker_${i + 1} = "sample-stake"`
      ).join('\n');
      return htmlNote(`${title}\n\n${lines}`, `<p>${title}</p><pre><code>${lines}</code></pre>`);
    }
    case 5: {
      const labels = Array.from(
        { length: turn % 8 === 3 ? 52 : 4 + (turn % 7) },
        (_, i) => `Stake ${i + 1}`
      );
      return htmlNote(
        `${title}\n${labels.join('\n')}`,
        `<p>${title}</p><table><thead><tr><th>Marker</th><th>Sample condition</th></tr></thead><tbody>${labels
          .map((label) => `<tr><td>${label}</td><td>Clear at noon</td></tr>`)
          .join('')}</tbody></table>`
      );
    }
    default:
      return { body: `${title}: please summarize the markers on this leg.` };
  }
}

function threadFixture() {
  const events: MatrixEventJson[] = [];
  const rowlessIds: string[] = [];
  let previous = ROOT;
  const add = (
    event_id: string,
    sender: string,
    content: MatrixEventJson['content'],
    type = 'm.room.message'
  ) => {
    events.push({
      event_id,
      sender,
      type,
      content,
      room_id: ROOM,
      origin_server_ts: Date.UTC(2026, 5, 1, 12) + events.length * 1_000,
    });
  };
  const note = (id: string, sender: string, content: MatrixEventJson['content']) => {
    add(id, sender, {
      msgtype: 'm.text',
      ...content,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: ROOT,
        is_falling_back: true,
        'm.in_reply_to': { event_id: previous },
      },
    });
    previous = id;
  };
  add(ROOT, USER, { msgtype: 'm.text', body: 'Sample field notebook' });
  for (let turn = 0; turn < TURNS; turn += 1) {
    // Pair the rich rows with a reader's prompt: trusted agent rows are not cropped to
    // the outer long-message fold. Never put three replies before the next prompt here.
    for (const i of [0, 1, 2, 3, 4, 5, 6]) {
      const richAgentReply = i === 2 || i === 5 || i === (turn % 2 ? 4 : 3);
      note(`$sample_note_${turn}_${i}`, richAgentReply ? AGENT : USER, variety(turn, i));
    }
    for (let step = 0; step < 3 + (turn % 4); step += 1) {
      note(`$sample_work_${turn}_${step}`, AGENT, { body: `Checking sample marker ${step + 1}.` });
    }
    const answerId = `$sample_answer_${turn}`;
    note(answerId, AGENT, { body: 'The markers on this leg are in the notebook.' });
    // Consecutive replacements are an already completed streaming chain. Reactions annotate
    // the original message, not its latest replacement.
    const edits = 8 + (turn % 13);
    for (let revision = 1; revision <= edits; revision += 1) {
      const editId = `$sample_edit_${turn}_${revision}`;
      const body = `Notebook summary: ${FIELD_NOTE} Sample revision ${revision}.`;
      rowlessIds.push(editId);
      add(editId, AGENT, {
        msgtype: 'm.text',
        body: `* ${body}`,
        'm.new_content': { msgtype: 'm.text', body },
        'm.relates_to': { rel_type: 'm.replace', event_id: answerId },
      });
      if (revision % 5 === 0) {
        const reactionId = `$sample_reaction_${turn}_${revision}`;
        rowlessIds.push(reactionId);
        add(
          reactionId,
          USER,
          {
            'm.relates_to': {
              rel_type: 'm.annotation',
              event_id: answerId,
              key: ['✓', '○', '△', '☆'][revision / 5 - 1],
            },
          },
          'm.reaction'
        );
      }
    }
  }
  note('$sample_tail', USER, { body: TAIL });
  return { events, rowlessIds };
}

type Ride = 'A' | 'B' | 'C' | 'D';
type Source = 'frame' | 'pre' | 'post' | 'gap-release' | 'row-report';
type Bounds = { top: number; bottom: number; left: number; right: number };
type Geometry = { raw: Bounds; band: Bounds; jump: Bounds | null };
type Point = Geometry & {
  phase: string;
  atMs: number;
  distancePx: number;
  scrollTop: number;
};
type Sample = {
  source: Source;
  phase: string;
  atMs: number;
  frameDeltaMs: number | null;
  deliveryGap: { px: number; ms: number } | null;
  eventId: number | null;
  nativeEvent: boolean | null;
  suppressed: boolean;
  dispatchMs: number | null;
  coveredPx: number;
  visibleHeight: number;
  viewTop: number;
  viewBottom: number;
  coveredRatio: number;
  topBlankPx: number;
  bottomBlankPx: number;
  maxGapPx: number;
  totalBlankPx: number;
  scrollTop: number;
  virtualizerScrollOffset: number | null;
  scrollLagPx: number;
  holdOffset: number;
  rangeStart: number | null;
  rangeEnd: number | null;
  windowItemCount: number;
  mountedDomCount: number;
  committedItemCount: number;
  rowReportHeld: boolean;
};

type Item = { key: unknown; index: number; size: number };
type Virtualizer = {
  scrollElement: HTMLElement | null;
  scrollOffset: number | null;
  _holdOffset?: number;
  range: { startIndex: number; endIndex: number } | null;
  getVirtualItems: () => Item[];
  measurementsCache: Item[];
  itemSizeCache: Map<unknown, number>;
};
type List = {
  virtualizer: Virtualizer;
  ledger: { rowReportHoldActive?: () => boolean };
  heldLayout: { virtualItems: Item[] };
};
type Fiber = { memoizedProps?: { list?: List }; return: Fiber | null; alternate: Fiber | null };
type ProbeWindow = Window & {
  fastScrollPoint?: () => Point;
  captureFastScroll: (label: string, point: Point) => Promise<void>;
};

// This function runs as one page.evaluate so the ride is timed in the browser, not over CDP.
async function recordRide(input: {
  ride: Ride;
  rowlessIds: string[];
  flightPx: number;
  speed: number;
  blankPx: number;
}) {
  const { ride } = input;
  const probe = window as unknown as ProbeWindow;
  const rows = document.querySelector<HTMLElement>('[data-timeline-rows][data-thread-count]');
  const key = rows && Object.keys(rows).find((name) => name.startsWith('__reactFiber$'));
  let fiber = key ? (rows as unknown as Record<string, Fiber>)[key] : null;
  while (fiber && !fiber.memoizedProps?.list?.virtualizer) fiber = fiber.return;
  const v = fiber?.memoizedProps?.list?.virtualizer;
  const scroller = v?.scrollElement;
  if (!rows || !v || !scroller || !fiber) throw new Error('Thread virtualizer not mounted');
  const viewportFiber = fiber;
  // DOM host fiber can point to either side of React's double buffer. Read the committed side.
  const list = () => {
    let root = viewportFiber;
    while (root.return) root = root.return;
    const current = (root as Fiber & { stateNode?: { current: Fiber } }).stateNode?.current;
    return (current === root ? viewportFiber : viewportFiber.alternate)?.memoizedProps?.list;
  };

  const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
  const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
  const maxTop = () => scroller.scrollHeight - scroller.clientHeight;
  const composer = document.querySelector('[data-composer-expanded]');
  const header = scroller.querySelector('[data-thread-header]');
  const rect = ({ top, bottom, left, right }: DOMRect): Bounds => ({ top, bottom, left, right });
  const cssPx = (value: string) => Number.parseFloat(value) || 0;
  const geometry = (): Geometry => {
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
      raw,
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
  const startGeometry = geometry();
  const startedAtBottom = Math.abs(startScrollTop - maxTop()) <= 1;
  const startAt = performance.now();
  let phase = { A: 'flick', B: 'busy', C: 'smooth-first', D: 'approach' }[ride];
  let phaseTop = startScrollTop;
  let minTop = startScrollTop;
  let gap: { top: number; atMs: number } | null = null;
  let eventId = 0;
  let raf: number;
  let lastFrame: number | undefined;
  let resizeReports = 0;
  let heldResizeReports = 0;
  let heldScrollSteps = 0;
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
  const samples: Sample[] = [];
  const busyBursts: number[] = [];
  const captureRequests: Promise<void>[] = [];
  const screenshotsRequested = new Set<string>();
  const messageHeights = new Map<string, number>();
  const turns = new Set<number>();
  const rowless = new Set(input.rowlessIds);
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
  const point = (): Point => ({
    ...geometry(),
    atMs: performance.now() - startAt,
    scrollTop: scroller.scrollTop,
    distancePx: phaseTop - scroller.scrollTop,
    phase,
  });
  probe.fastScrollPoint = point;
  const capture = (label: string) => {
    if (screenshotsRequested.has(label)) return undefined;
    screenshotsRequested.add(label);
    const request = probe.captureFastScroll(label, point());
    captureRequests.push(request);
    return request;
  };
  const sample = (
    source: Source,
    {
      frameDeltaMs = null,
      event = null,
      suppressed = false,
      dispatchMs = null,
    }: {
      frameDeltaMs?: number | null;
      event?: Event | null;
      suppressed?: boolean;
      dispatchMs?: number | null;
    } = {}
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
    const record: Sample = {
      source,
      phase,
      atMs,
      frameDeltaMs,
      deliveryGap: gap && { px: gap.top - scrollTop, ms: atMs - gap.atMs },
      eventId: event ? eventId : null,
      nativeEvent: event?.isTrusted ?? null,
      suppressed,
      dispatchMs,
      coveredPx,
      visibleHeight,
      viewTop: top,
      viewBottom: bottom,
      coveredRatio: coveredPx / visibleHeight,
      topBlankPx: (intervals[0]?.[0] ?? bottom) - top,
      bottomBlankPx: bottom - end,
      maxGapPx: Math.max(maxGapPx, bottom - end),
      totalBlankPx: visibleHeight - coveredPx,
      scrollTop,
      virtualizerScrollOffset: v.scrollOffset,
      scrollLagPx: (v.scrollOffset ?? 0) - scrollTop,
      holdOffset: v._holdOffset ?? 0,
      rangeStart: v.range?.startIndex ?? null,
      rangeEnd: v.range?.endIndex ?? null,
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
    eventId += 1;
    sample('pre', { event, suppressed: gap !== null });
    handlerStart = performance.now();
    // This target-capture listener runs before the virtualizer's non-capture listener,
    // even though that listener was installed earlier. Used only for the controlled gap.
    if (gap) event.stopImmediatePropagation();
  };
  const post = (event: Event) => {
    if (event.target !== scroller) return;
    const record = sample('post', { event, dispatchMs: performance.now() - handlerStart });
    if (record.maxGapPx > input.blankPx && record.rowReportHeld) void capture(`${phase}-held-hole`);
  };
  const frame = (timestamp: number) => {
    const record = sample('frame', {
      frameDeltaMs: lastFrame === undefined ? null : timestamp - lastFrame,
    });
    lastFrame = timestamp;
    const distance = phaseTop - record.scrollTop;
    if (phase === 'smooth-first' && distance >= 120 && distance < input.flightPx - 500) {
      void capture('smooth-cold');
    }
    if (phase === 'smooth-warm') {
      const warmPass = warmSmoothTravelPx.length;
      const trigger = warmPass === 0 ? 250 : 4_000;
      if (distance >= trigger && distance < input.flightPx - 500) {
        void capture(`smooth-warm-${warmPass + 1}`);
      }
    }
    if (!gap && record.maxGapPx > input.blankPx && distance > 0) {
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
    let driven = 0;
    for (let i = 0; driven < distance && i < 260; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const now = await nextFrame();
      const step = Math.min(distance - driven, input.speed * Math.min(140, now - last));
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
    if (atRelease.maxGapPx > input.blankPx) {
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
    // with another native command only after 140 ms stationary, and report the two phases apart.
    while (performance.now() - started < (resumeCold ? 14_000 : 3_000)) {
      // eslint-disable-next-line no-await-in-loop
      await nextFrame();
      const now = performance.now();
      const top = scroller.scrollTop;
      if (Math.abs(lastTop - top) >= 1) {
        lastTop = top;
        lastMove = now;
      }
      if (Math.abs(top - target) <= 2) break;
      if (now - lastMove < 140) continue;
      if (!resumeCold) break;
      if (phase === 'smooth-first') {
        smoothFirstTravelPx = origin - top;
        phase = 'smooth-resume';
      }
      startNative();
      lastMove = now;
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
              scroller.scrollTop -= step;
              dispatch();
              heldScrollSteps += 1;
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
    if (ride === 'A') await flick(input.flightPx, false);
    if (ride === 'B') {
      await flick(10_000, true);
      await wait(220);
      await deliveryGap('gap-900', 180, 5);
      await deliveryGap('gap-1800', 360, 5);
      await deliveryGap('gap-threshold', 225, 16, true);
    }
    if (ride === 'C') {
      coldSmoothTravelPx = await smooth(input.flightPx, true);
      // Warm controls reuse the same corridor. Give each PNG its own native pass so the second
      // screenshot is not queued behind the first during WebKit's very short animation.
      for (let pass = 0; pass < 2; pass += 1) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(captureRequests);
        changePhase('warm-reset');
        scroller.scrollTop = maxTop();
        // eslint-disable-next-line no-await-in-loop
        await wait(300);
        changePhase('smooth-warm');
        // eslint-disable-next-line no-await-in-loop
        const travel = await smooth(input.flightPx);
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(captureRequests);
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
  await Promise.all(captureRequests);
  delete probe.fastScrollPoint;
  const settledScrollHeight = scroller.scrollHeight;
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
  const measurements = v.measurementsCache;
  let rowlessRun = 0;
  let maxRowlessRun = 0;
  let measuredRowlessEvents = 0;
  for (const { key: itemKey, size } of measurements) {
    if (typeof itemKey === 'string' && rowless.has(itemKey) && size === 0) {
      measuredRowlessEvents += 1;
      maxRowlessRun = Math.max(maxRowlessRun, ++rowlessRun);
    } else rowlessRun = 0;
  }
  return {
    samples,
    busyBursts,
    startedAtBottom,
    startGeometry,
    travelPx: startScrollTop - minTop,
    resizeReports,
    heldResizeReports,
    heldScrollSteps,
    coldApproachItems,
    smoothFirstTravelPx,
    coldSmoothTravelPx,
    warmSmoothTravelPx,
    smoothAttempts,
    appScrollWrites,
    fixture: {
      startScrollHeight: startHeight,
      settledScrollHeight,
      finalScrollHeight: scroller.scrollHeight,
      threadEventCount: Number(rows.dataset.threadCount),
      syntheticRowlessEvents: rowless.size,
      virtualRowlessEvents: measuredRowlessEvents,
      maxVirtualRowlessRun: maxRowlessRun,
      observedMessageRows: heights.length,
      observedCollapsedTurns: turns.size,
      minMessageHeightPx: heights.length ? Math.min(...heights) : null,
      maxMessageHeightPx: heights.length ? Math.max(...heights) : null,
    },
  };
}

const round = (value: number) => Number(value.toFixed(3));

function summarize(samples: Sample[]) {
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

type Shot = { label: string; requested: Point; before: Point; after: Point; png: Buffer };

// Decode Playwright's real painted PNG on a canvas without a test dependency or screenshot-time
// style changes. Ignore the Jump to Latest pill (and a few pixels of shadow), the viewport's
// outer scrollbar gutters and all non-message chrome. A blank scanline has no RGB contrast.
async function inspectPng(page: Page, shot: Shot) {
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

async function checkRide(page: Page, browser: string, ride: Ride, info: TestInfo) {
  const { events, rowlessIds } = threadFixture();
  const mock = await startMockMatrixServer(events, {
    roomId: ROOM,
    roomName: 'Sample Field Notes',
    userId: USER,
    otherUserId: AGENT,
    otherDisplayName: 'Sample Scout',
    handleRequest: (_req, res, url, cors) => {
      // Simulate the server's recursive relations page; the untyped root lookup includes the
      // edits and reactions on replies, not just direct m.thread relations.
      if (!decodeURIComponent(url.pathname).endsWith(`/relations/${ROOT}`)) return false;
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chunk: events.slice(1).reverse(), recursion_depth: 2 }));
      return true;
    },
  });
  try {
    const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
    await page.addLocatorHandler(setup, () =>
      setup.getByRole('button', { name: 'Not now' }).click()
    );
    await page.addLocatorHandler(page.locator('[data-tour-offer-action="dismiss"]'), (button) =>
      button.click()
    );
    const sessionId = `${mock.baseUrl}|${USER}`;
    const session = {
      sessionId,
      baseUrl: mock.baseUrl,
      userId: USER,
      deviceId: 'E2EDEVICE',
      accessToken: 'fake-sample-token',
      lastUsedAt: Date.now(),
    };
    await page.addInitScript(
      (store) => localStorage.setItem('mindroom_multi_account_store', store),
      JSON.stringify({ version: 1, activeSessionId: sessionId, sessions: [session] })
    );
    await page.goto(`/home/${encodeURIComponent(ROOM)}?threadId=${encodeURIComponent(ROOT)}`);
    await expect(page.getByText(TAIL, { exact: true }).first()).toBeVisible({ timeout: 30_000 });

    const shots: Shot[] = [];
    const captureErrors: { label: string; message: string }[] = [];
    let shotQueue = Promise.resolve();
    const getPoint = () =>
      page.evaluate(() => {
        const point = (window as unknown as ProbeWindow).fastScrollPoint;
        if (!point) throw new Error('Probe is not recording');
        return point();
      });
    await page.exposeBinding('captureFastScroll', (_source, label: string, requested: Point) => {
      // Do not wait for the PNG on the page's rAF/RO path. The bracketing readings tell us
      // whether a screenshot actually landed in the requested phase (not just queued there).
      shotQueue = shotQueue.then(async () => {
        try {
          const before = await getPoint();
          const png = await page.screenshot({
            path: info.outputPath(`${label}.png`),
            scale: 'css',
            timeout: 5_000,
          });
          shots.push({ label, requested, before, after: await getPoint(), png });
        } catch (error) {
          captureErrors.push({
            label,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
      return shotQueue;
    });
    const { samples, busyBursts, smoothAttempts, appScrollWrites, ...result } = await page.evaluate(
      recordRide,
      {
        ride,
        rowlessIds,
        flightPx: FLIGHT_PX,
        speed: SPEED_PX_PER_MS,
        blankPx: MAX_BLANK_PX,
      }
    );
    const screenshots = await Promise.all(shots.map((shot) => inspectPng(page, shot)));
    const phases = [...new Set(samples.map((sample) => sample.phase))];
    const phaseStats = Object.fromEntries(
      phases.map((phase) => [phase, summarize(samples.filter((sample) => sample.phase === phase))])
    );
    const gapFrames = Object.fromEntries(
      phases
        .filter((p) => p.startsWith('gap-'))
        .map((p) => [
          p,
          samples.flatMap((s) =>
            s.phase !== p || !s.deliveryGap || s.source !== 'frame'
              ? []
              : [
                  {
                    px: round(s.deliveryGap.px),
                    ms: round(s.deliveryGap.ms),
                    ratio: round(s.coveredRatio),
                    blankPx: round(s.maxGapPx),
                  },
                ]
          ),
        ])
    );
    const summary = {
      browser,
      ride,
      ...result,
      nativeSmooth:
        ride === 'C'
          ? {
              coldAttempts: smoothAttempts.filter((attempt) => attempt.phase !== 'smooth-warm')
                .length,
              appScrollWrites: appScrollWrites.length,
              firstAppWrite: appScrollWrites[0],
            }
          : undefined,
      busyBursts: {
        n: busyBursts.length,
        maxMs: busyBursts.length ? round(Math.max(...busyBursts)) : null,
      },
      phases: phaseStats,
      gapFrames,
      screenshots,
      captureErrors,
    };
    console.log('[fast-scroll-probe]', JSON.stringify(summary));
    await info.attach('fast-scroll-telemetry', {
      body: JSON.stringify({ summary, samples, busyBursts, smoothAttempts, appScrollWrites }),
      contentType: 'application/json',
    });

    // Soft assertions keep all phases, including screenshots and the RO experiment, visible
    // in a failing baseline run. Pre-listener events are diagnostic, not painted frames.
    expect.soft(result.startedAtBottom).toBe(true);
    expect.soft(result.fixture.startScrollHeight).toBeGreaterThanOrEqual(25_000);
    expect.soft(result.fixture.virtualRowlessEvents).toBeGreaterThanOrEqual(200);
    if (ride === 'A') {
      expect.soft(result.fixture.observedCollapsedTurns).toBeGreaterThanOrEqual(10);
      expect.soft(result.fixture.observedMessageRows).toBeGreaterThanOrEqual(160);
      expect.soft(result.fixture.maxMessageHeightPx).toBeGreaterThanOrEqual(1_800);
    }
    if (ride === 'A' || ride === 'C') expect.soft(result.travelPx).toBeGreaterThanOrEqual(18_000);
    if (ride === 'B') {
      expect.soft(busyBursts.length).toBeGreaterThan(0);
      expect.soft(gapFrames['gap-900']?.at(-1)?.px).toBeGreaterThanOrEqual(650);
      expect.soft(gapFrames['gap-1800']?.at(-1)?.px).toBeGreaterThanOrEqual(1_600);
    }
    if (ride === 'C') {
      expect
        .soft(result.smoothFirstTravelPx, 'first native smooth command must not be cancelled')
        .toBeGreaterThanOrEqual(18_000);
      expect.soft(result.coldSmoothTravelPx).toBeGreaterThanOrEqual(18_000);
      expect.soft(Math.min(...result.warmSmoothTravelPx)).toBeGreaterThanOrEqual(18_000);
      const midFlick = screenshots.filter(
        (shot) =>
          shot.samePhase &&
          shot.movedDuringCapture &&
          shot.beforeDistancePx > 0 &&
          shot.beforeDistancePx < FLIGHT_PX - 2
      );
      expect
        .soft(midFlick.length, 'PNGs captured while the native smooth scroll was in flight')
        .toBeGreaterThanOrEqual(2);
    }
    if (ride === 'D') {
      expect.soft(result.coldApproachItems).toBeGreaterThan(0);
      expect
        .soft(result.heldScrollSteps, 'upward scroll steps during the real RO hold')
        .toBeGreaterThan(0);
    }
    expect.soft(captureErrors).toEqual([]);
    expect
      .soft(
        screenshots.filter((shot) => shot.blank),
        'blank painted viewport PNGs'
      )
      .toEqual([]);
    for (const phase of phases) {
      // The screenshot dwell and between-pass reset are not real upward scroll steps.
      if (phase.startsWith('paint-') || phase === 'warm-reset') continue;
      const scored = samples.filter(
        (s) =>
          s.phase === phase &&
          (s.source === 'frame' ||
            s.source === 'post' ||
            s.source === 'gap-release' ||
            (s.source === 'row-report' && s.rowReportHeld))
      );
      expect.soft(scored.length, phase).toBeGreaterThan(0);
      expect
        .soft(Math.min(...scored.map((s) => s.coveredRatio)), `${phase}: min DOM coverage`)
        .toBeGreaterThanOrEqual(MIN_COVERAGE);
      expect
        .soft(
          scored.filter((s) => s.source === 'frame' && s.coveredPx === 0),
          `${phase}: zero-coverage rAFs`
        )
        .toHaveLength(0);
      expect
        .soft(Math.max(...scored.map((s) => s.maxGapPx)), `${phase}: worst blank band`)
        .toBeLessThanOrEqual(MAX_BLANK_PX);
    }
  } finally {
    await mock.close();
  }
}

const cases = {
  A: 'unthrottled upward flick',
  B: 'busy main thread and controlled scroll-delivery gaps',
  C: 'native smooth upward scroll and painted PNGs',
  D: 'upward scroll during ResizeObserver row-report hold',
} as const;

for (const ride of ['A', 'B', 'C', 'D'] as const) {
  test(`phone thread coverage ${ride}: ${cases[ride]} in Chromium`, ({ page }, info) =>
    checkRide(page, 'Chromium', ride, info));
  if (WEBKIT_EXECUTABLE) {
    test(`phone thread coverage ${ride}: ${cases[ride]} in WebKit`, ({ baseURL }, info) =>
      onWebKitPage({ ...PHONE, baseURL }, (page) => checkRide(page, 'WebKit', ride, info)));
  }
}
