import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { getPendingEdits } from '../../matrix/room';
import { useFindTarget } from '../../shortcuts/findTarget';
import { isComposingKey } from '../../shortcuts/shortcuts';
import type { TimelineFindBarProps } from './TimelineFindBar';
import {
  buildTimelineFindIndex,
  resolveActiveMatchIndex,
  type TimelineFindEntry,
  type TimelineFindOccurrence,
} from './timelineFindIndex';
import {
  clearPaneFindHighlights,
  collectPaneFindRanges,
  scrollActiveRangeIntoView,
  setPaneFindHighlights,
} from './timelineFindHighlights';

import type { FindRevealRequest } from './timelineFindReveal';

type Older = {
  load: () => Promise<void | boolean>;
  hasMore: boolean;
  pending?: boolean;
  auto?: boolean;
  cursor?: string | null;
  count?: number;
};
type Options = {
  scopeKey: string;
  findEnabled?: boolean;
  priority?: number;
  paneRef?: RefObject<HTMLElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
  makeEntries: () => TimelineFindEntry[];
  events: readonly MatrixEvent[];
  timelineSetFor: (event: MatrixEvent) => TimelineFindEntry['timelineSet'];
  mx: MatrixClient;
  encrypted: boolean;
  onDecrypted?: () => void;
  onSearchActivity?: (searching: boolean) => void;
  scrollToEvent: (eventId: string) => boolean;
  onRevealEvent?: (eventId: string) => void;
  older?: Older;
};

const visibleIds = (root: HTMLElement | null) => {
  const viewport = root?.getBoundingClientRect();
  const ids = new Set<string>();
  if (viewport && viewport.height > 0) {
    root?.querySelectorAll<HTMLElement>('[data-message-id]').forEach((row) => {
      const rect = row.getBoundingClientRect();
      if (row.dataset.messageId && rect.bottom > viewport.top && rect.top < viewport.bottom)
        ids.add(row.dataset.messageId);
    });
  }
  return ids;
};

let lastOpenedPane: string | undefined;

export function useTimelineFind(options: Options) {
  const {
    scopeKey,
    findEnabled = true,
    priority,
    paneRef,
    scrollRef,
    makeEntries,
    events,
    mx,
    encrypted,
    older,
  } = options;
  const current = useRef(options);
  current.current = options;
  const paneId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [openedScope, setOpenedScope] = useState<string>();
  const open = findEnabled && openedScope === scopeKey;
  const [query, setQuery] = useState('');
  const searching = open && !!query.trim();
  useLayoutEffect(() => {
    current.current.onSearchActivity?.(searching);
  }, [searching]);
  const [selected, setSelected] = useState<TimelineFindOccurrence>();
  const [visible, setVisible] = useState<ReadonlySet<string>>();
  const [revealRequest, setRevealRequest] = useState<FindRevealRequest>();
  const nonce = useRef(0);
  const [settledNonce, setSettledNonce] = useState(0);
  const [stopped, setStopped] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loading = useRef(false);
  const generation = useRef(0);
  const checkpoints = useRef(new Set<string>());
  const [plaintextRevision, repaint] = useState(0);
  const occurrences = useMemo(() => {
    void plaintextRevision;
    return searching ? buildTimelineFindIndex(makeEntries(), query) : [];
  }, [makeEntries, plaintextRevision, query, searching]);
  const activeIndex = resolveActiveMatchIndex(occurrences, selected, visible);
  const active = occurrences[activeIndex];
  const settled = !revealRequest || revealRequest.nonce === settledNonce;
  const searchingOlder = searching && !!older?.auto && older.hasMore && !stopped;

  const close = () => {
    generation.current += 1;
    checkpoints.current.clear();
    setOpenedScope(undefined);
    setRevealRequest(undefined);
    setSelected(undefined);
    if (lastOpenedPane === paneId) lastOpenedPane = undefined;
    const focus = previousFocus.current;
    if (focus?.isConnected) focus.focus({ preventScroll: true });
    else scrollRef.current?.focus({ preventScroll: true });
    previousFocus.current = null;
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  useLayoutEffect(() => {
    generation.current += 1;
    checkpoints.current.clear();
    setOpenedScope(undefined);
    setQuery('');
    setSelected(undefined);
    setRevealRequest(undefined);
    setStopped(false);
    previousFocus.current = null;
  }, [scopeKey, findEnabled]);

  const jump = useCallback((match: TimelineFindOccurrence) => {
    setSelected(match);
    nonce.current += 1;
    setRevealRequest({ eventId: match.eventId, nonce: nonce.current });
    current.current.onRevealEvent?.(match.eventId);
  }, []);
  // Only a new search or navigation requests a jump. Re-indexing preserves the occurrence,
  // including its field ordinal, without pulling the reader back to it on every prepend.
  useLayoutEffect(() => {
    if (active && !selected) jump(active);
    else if (
      active &&
      selected &&
      (active.eventId !== selected.eventId ||
        active.field !== selected.field ||
        active.occurrenceInField !== selected.occurrenceInField)
    )
      setSelected(active);
  }, [active, jump, selected]);

  const navigate = (delta: number) => {
    if (!open) return false;
    const match = occurrences[(activeIndex + delta + occurrences.length) % occurrences.length];
    if (match) jump(match);
    return true;
  };
  useFindTarget({
    containerRef: paneRef ?? containerRef,
    enabled: findEnabled,
    priority,
    handlers: {
      open: () => {
        lastOpenedPane = paneId;
        if (open) {
          inputRef.current?.focus();
          inputRef.current?.select();
          if (active) jump(active);
        } else {
          const origin = document.activeElement;
          previousFocus.current =
            origin instanceof HTMLElement && (paneRef ?? containerRef).current?.contains(origin)
              ? origin
              : null;
          setVisible(visibleIds(scrollRef.current));
          setStopped(false);
          setOpenedScope(scopeKey);
        }
        return true;
      },
      next: () => navigate(1),
      previous: () => navigate(-1),
      isOpen: () => open,
    },
  });
  useLayoutEffect(() => {
    if (!open) return undefined;
    inputRef.current?.focus();
    inputRef.current?.select();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-search-bar]')) return;
      const ownsFocus =
        target instanceof Node && (paneRef ?? containerRef).current?.contains(target);
      if (
        !ownsFocus &&
        !(lastOpenedPane === paneId && (target === document.body || target === window))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (lastOpenedPane === paneId) lastOpenedPane = undefined;
    };
  }, [open, paneId, paneRef]);

  const activeRef = useRef(active);
  activeRef.current = active;
  const scheduleReconcile = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!searching || !root) return undefined;
    let frame = 0;
    let follow = revealRequest && !settled;
    let frames = 0;
    let stableFrames = 0;
    let previousTop: number | undefined;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(reconcile);
    };
    const reconcile = () => {
      frame = 0;
      const { all, activeRange } = collectPaneFindRanges(root, query, activeRef.current);
      setPaneFindHighlights(paneId, all, activeRange);
      if (!follow || !revealRequest) return;
      frames += 1;
      // Let the virtualizer and far-row jump finish aligning the row before moving to a line.
      const top = activeRange?.getClientRects?.()[0]?.top;
      stableFrames =
        top !== undefined && previousTop !== undefined && Math.abs(top - previousTop) < 1
          ? stableFrames + 1
          : 0;
      previousTop = top;
      if (stableFrames >= 5 || frames >= 60) {
        const barRect = inputRef.current?.closest('[role="search"]')?.getBoundingClientRect();
        const viewportTop = root.getBoundingClientRect().top;
        scrollActiveRangeIntoView(
          activeRange,
          root,
          barRect ? Math.max(12, barRect.bottom - viewportTop + 12) : undefined
        );
        follow = false;
        setSettledNonce(revealRequest.nonce);
      } else schedule();
    };
    if (follow && revealRequest) current.current.scrollToEvent(revealRequest.eventId);
    const observer = new MutationObserver(schedule);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['open', 'data-expanded', 'style'],
    });
    root.addEventListener('scroll', schedule, { passive: true });
    scheduleReconcile.current = schedule;
    schedule();
    return () => {
      scheduleReconcile.current = undefined;
      observer.disconnect();
      root.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
      clearPaneFindHighlights(paneId);
      root
        .querySelectorAll('[data-find-active-row]')
        .forEach((row) => row.removeAttribute('data-find-active-row'));
    };
  }, [paneId, query, revealRequest, scrollRef, searching, settled]);
  useLayoutEffect(() => {
    scheduleReconcile.current?.();
  });

  const loadOlder = async (auto = false) => {
    const before = current.current.older;
    if (!before?.hasMore || before.pending || loading.current) return;
    const lease = generation.current;
    if (auto) {
      const checkpoint = JSON.stringify([before.cursor, before.count]);
      if (checkpoints.current.has(checkpoint)) {
        setStopped(true);
        return;
      }
      checkpoints.current.add(checkpoint);
    }
    loading.current = true;
    setLoadingOlder(true);
    try {
      const ok = (await before.load()) !== false;
      if (auto) {
        // Read the cursor and row count after the shared paginator's commit has rendered.
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const after = current.current.older;
        if (
          lease === generation.current &&
          (!ok || (after?.cursor === before.cursor && after?.count === before.count))
        ) {
          setStopped(true);
        }
      }
    } catch {
      if (auto && lease === generation.current) setStopped(true);
    } finally {
      loading.current = false;
      setLoadingOlder(false);
    }
  };
  const loadRef = useRef(loadOlder);
  loadRef.current = loadOlder;
  useEffect(() => {
    if (!searchingOlder || !settled || older?.pending || loadingOlder) return undefined;
    const timer = window.setTimeout(() => void loadRef.current(true), 80);
    return () => window.clearTimeout(timer);
  }, [
    loadingOlder,
    older?.cursor,
    older?.count,
    older?.pending,
    query,
    scopeKey,
    searchingOlder,
    settled,
  ]);

  useEffect(() => {
    if (!searching || !encrypted) return undefined;
    const candidates = new Set<MatrixEvent>();
    events.forEach((event) => {
      candidates.add(event);
      getPendingEdits(event.getId() ?? '', event, current.current.timelineSetFor(event)).forEach(
        (edit) => candidates.add(edit)
      );
    });
    const pending = [...candidates].filter(
      (event) => event.shouldAttemptDecryption() || event.isBeingDecrypted()
    );
    let index = 0;
    let cancelled = false;
    let timer = 0;
    const batch = () => {
      if (cancelled) return;
      const page = pending.slice(index, index + 12);
      index += page.length;
      void Promise.allSettled(page.map(async (event) => mx.decryptEventIfNeeded(event))).then(
        () => {
          if (cancelled) return;
          if (page.some((event) => event.getClearContent())) {
            current.current.onDecrypted?.();
            repaint((n) => n + 1);
          }
          if (index < pending.length) timer = window.setTimeout(batch, 0);
        }
      );
    };
    if (pending.length) timer = window.setTimeout(batch, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [encrypted, events, mx, scopeKey, searching]);

  const bar: TimelineFindBarProps = {
    inputRef,
    query,
    activeIndex,
    matchCount: occurrences.length,
    hasMoreOlder: older?.hasMore,
    searchingOlder,
    loadingOlder: loadingOlder || older?.pending,
    onLoadOlder: older ? () => void loadOlder() : undefined,
    onQueryChange: (value) => {
      generation.current += 1;
      checkpoints.current.clear();
      setVisible(visibleIds(scrollRef.current));
      setSelected(undefined);
      setRevealRequest(undefined);
      setStopped(false);
      setQuery(value);
    },
    onNext: () => navigate(1),
    onPrevious: () => navigate(-1),
    onClose: close,
  };
  return { open, containerRef, revealRequest: open ? revealRequest : undefined, bar };
}
