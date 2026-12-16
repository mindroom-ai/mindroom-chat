import {
  useCallback,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import type { Room } from 'matrix-js-sdk';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { overviewCardReturnAt } from '../../routes/historyStack';
import { joinPathComponent } from '../../routes/pathUtils';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { LONGEST_PLAY_MS } from '../../ui/listMotion';
import type { PrepareResolveWrite } from '../tags/useMutateThreadTags';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import {
  compactViewOf,
  findCompactCard,
  isCompactCardInViewport,
  isVisibleCompactCard,
} from './compactCardKeys';
import { captureResolveDeparture } from './resolveReturnGeometry';
import type { CompactBlockGroup } from './compactBlockGroups';
import type { CompactThreadSection } from './compactThreadSections';
import { SOURCE } from './resolveReturn.css';
import {
  isResolveReturnOrigin,
  observeResolveWrite,
  rememberResolveReturn,
  resolveReturnFrame,
  threadForResolveReturn,
  useArmedResolveReturn,
  type ReturnFrame,
} from './resolveReturnVisit';

const matchesClampedOffset = (before: number, after: number, range: number) => {
  const limit = Math.max(0, range);
  // Extents round to CSS pixels; offsets can be fractional, or negative on an RTL board.
  return (
    before === after ||
    (Math.abs(before) > limit && Math.abs(after - Math.sign(before) * limit) < 1)
  );
};

const stagedRowIn = (view: HTMLElement, id: string) =>
  [...view.querySelectorAll<HTMLElement>('[data-motion-row]')].find(
    (row) => row.dataset.motionRow === id
  );

const canShowDeparture = (list: HTMLElement) =>
  document.visibilityState !== 'hidden' && !list.contains(document.activeElement);

// Child layout effects have restored these positions. Direct resolves can still shrink the scroll
// range after we start watching, so accept the browser's clamp, not movement within that range.
const watchScrollMovement = (host: HTMLElement, stop: () => void) => {
  const viewports = host.querySelectorAll<HTMLElement>(
    '[data-compact-room-view], [data-space-threads-list], [data-compact-columns-board], [data-compact-column-body]'
  );
  const offsets = new Map(
    [host, ...viewports].map((view) => [view, { left: view.scrollLeft, top: view.scrollTop }])
  );
  const onScroll = ({ target }: Event) => {
    if (!(target instanceof HTMLElement)) return;
    const offset = offsets.get(target);
    if (!offset) return;
    const { scrollLeft: left, scrollTop: top } = target;
    if (left === offset.left && top === offset.top) return;
    if (
      matchesClampedOffset(offset.left, left, target.scrollWidth - target.clientWidth) &&
      matchesClampedOffset(offset.top, top, target.scrollHeight - target.clientHeight)
    ) {
      offsets.set(target, { left, top });
    } else stop();
  };
  host.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return {
    dispose: () => host.removeEventListener('scroll', onScroll, true),
    acceptAnchorScroll: (view: HTMLElement, previousTop: number) => {
      const offset = offsets.get(view);
      // Accept only the list's own write, not a reader scroll the browser has yet to report.
      if (offset?.top === previousTop) offset.top = view.scrollTop;
    },
  };
};

export type PrepareCardResolve = (
  source: HTMLElement | string | (() => HTMLElement | undefined)
) => PrepareResolveWrite;

type Captured = ReturnType<typeof captureResolveDeparture>;
type DirectFrame = ReturnFrame & {
  layout: string;
  show: Captured;
  press: (() => void) | undefined;
};

export type ResolveDepartureLayout = {
  id: string;
  itemIds: readonly string[];
  sections?: readonly CompactThreadSection[];
  needsYouActivityTs?: ReadonlyMap<string, number>;
};

const sameDisplay = (before: readonly CompactBlockGroup[], after: readonly CompactBlockGroup[]) =>
  before === after ||
  (before.length === after.length &&
    before.every(({ key, rootIds }, i) => {
      const next = after[i]!;
      return (
        key === next.key &&
        (rootIds === next.rootIds ||
          (rootIds.length === next.rootIds.length &&
            rootIds.every((id, j) => id === next.rootIds[j])))
      );
    }));

export function useResolveReturn(
  host: RefObject<HTMLElement | null>,
  enabled: boolean,
  scope: string,
  layout: string | undefined,
  passive: boolean,
  pressRef: RefObject<(() => void) | undefined>,
  getRoom: (roomId: string) => Room | undefined,
  // Undefined until the list has projected the resolve; false if the card stays.
  projectedDeparture: (id: string) => boolean | undefined,
  beforeResolve: ResolveDepartureLayout | undefined,
  addressOwnsPlacement: boolean,
  yieldToFocus: (frame: ReturnFrame, keyboardBack: boolean) => boolean
) {
  const route = useContext(UNSAFE_LocationContext);
  const paused = usePanePaused() || passive;
  const latest = useLatestRef(projectedDeparture);
  const activeRef = useRef<{
    checkLayout: (groups: readonly CompactBlockGroup[]) => void;
    acceptAnchorScroll: (view: HTMLElement, previousTop: number) => void;
  }>(undefined);
  const acceptAnchorScroll = useCallback(
    (view: HTMLElement, previousTop: number) =>
      activeRef.current?.acceptAnchorScroll(view, previousTop),
    []
  );
  // The pending-tag store can commit at a higher priority than a trackpad callback's update.
  const directRef = useRef<DirectFrame>(undefined);
  const [, render] = useReducer((revision: number) => revision + 1, 0);
  const forgetDirect = useCallback((frame: ReturnFrame) => {
    if (directRef.current !== frame) return;
    directRef.current = undefined;
    render();
  }, []);
  const direct = directRef.current;
  const armed = useArmedResolveReturn(enabled ? scope : undefined);
  const arrivedBack =
    !!armed && !!route && isResolveReturnOrigin(armed, route.location, route.navigationType);
  const returning =
    armed && (arrivedBack || paused) && getRoom(armed.room.roomId) === armed.room
      ? armed
      : undefined;
  const back = !addressOwnsPlacement && returning?.write?.stillResolved() ? returning : undefined;
  const preparedRef = useRef<{ frame: ReturnFrame; peek: boolean; show?: Captured }>(undefined);
  const forgetBack = useCallback((frame: ReturnFrame) => {
    if (preparedRef.current?.frame === frame) preparedRef.current = undefined;
    if (resolveReturnFrame() !== frame) return;
    rememberResolveReturn(undefined);
    render();
  }, []);
  const prepared =
    preparedRef.current?.frame === back && preparedRef.current?.peek === paused
      ? preparedRef.current
      : undefined;
  const keyboardBack = Boolean(
    arrivedBack &&
    back &&
    route &&
    overviewCardReturnAt(back.room.client, route.location)?.id === back.id
  );
  const backDeparture = back && projectedDeparture(back.id);
  const stage =
    !direct &&
    layout !== undefined &&
    backDeparture &&
    back &&
    !back.clearsSnooze &&
    !prepared &&
    beforeResolve?.id === back.id &&
    !yieldToFocus(back, keyboardBack)
      ? beforeResolve
      : undefined;

  const settle = (frame: ReturnFrame, show?: Captured) => {
    preparedRef.current = { frame, peek: paused, show };
    render();
  };
  const showInViewport =
    stage && back
      ? (view: HTMLElement, row = stagedRowIn(view, stage.id)) => {
          // The viewport is a direct child; the shell's ref may not be attached yet.
          const list = view.parentElement;
          if (!list?.getBoundingClientRect().width) return undefined;
          if (
            !row ||
            !canShowDeparture(list) ||
            resolveReturnFrame() !== back ||
            !back.write?.stillResolved() ||
            !isCompactCardInViewport(row, view)
          ) {
            settle(back);
            return undefined;
          }
          // The phone underlay uses the live card, not a copy of the opening card.
          row.setAttribute(SOURCE, '');
          if (paused) return () => row.removeAttribute(SOURCE);
          const show = captureResolveDeparture(list, row, view);
          row.removeAttribute(SOURCE);
          settle(back, show);
          return undefined;
        }
      : undefined;

  useLayoutEffect(() => {
    if (!armed || !route) return undefined;
    if (returning && !back) {
      // A focused address owns placement; Undo/Reopen can also invalidate the receipt.
      forgetBack(armed);
      return undefined;
    }
    if (!paused && !arrivedBack && !threadForResolveReturn(armed, route.location)?.returnToOrigin) {
      // Show beside exposed the real list without returning to its route.
      forgetBack(armed);
      return undefined;
    }
    if (!back || layout === undefined || backDeparture === undefined) return undefined;
    if (prepared) {
      // Keep pixel placement through the layout commit that removes the staged card.
      if (!paused && !prepared.show) forgetBack(back);
      return undefined;
    }
    const list = host.current;
    if (!list?.getBoundingClientRect().width) return undefined;
    if (!showInViewport) {
      settle(back);
      return undefined;
    }
    // List and Grouped report their own placement, including child-only virtualizer commits.
    const view = compactViewOf(list.querySelector('[data-compact-columns-board]'));
    if (!view) return undefined;
    if (!canShowDeparture(list)) {
      settle(back);
      return undefined;
    }
    const row = stagedRowIn(view, back.id);
    if (row) return showInViewport(view, row);
    // The column virtualizers mount their window after the first layout effect.
    let cleanup: (() => void) | undefined;
    const raf = requestAnimationFrame(() => {
      flushSync(() => {
        cleanup = showInViewport(view);
      });
    });
    return () => {
      cancelAnimationFrame(raf);
      cleanup?.();
    };
  });

  useLayoutEffect(() => {
    const frame = direct ?? back;
    const show = direct?.show ?? prepared?.show;
    if (!frame?.write || !show || !route || (!direct && resolveReturnFrame() !== frame))
      return undefined;
    const forget = () => (direct ? forgetDirect(direct) : forgetBack(frame));
    const { write } = frame;
    const { location, navigationType } = route;
    if (
      !enabled ||
      !isResolveReturnOrigin(frame, location, navigationType) ||
      paused ||
      frame.scope !== scope ||
      (direct && direct.layout !== layout)
    ) {
      forget();
      return undefined;
    }
    let presentation: ReturnType<Captured>;
    let displayed: readonly CompactBlockGroup[] | undefined;
    let played = false;
    const stop = () => {
      dispose();
      forget();
    };
    const refresh = () => {
      if (
        document.visibilityState === 'hidden' ||
        (!played && (direct ? directRef.current : resolveReturnFrame()) !== frame)
      )
        return stop();
      if (!write.stillResolved()) {
        if (presentation || write.written) stop();
        return;
      }
      const list = host.current;
      const press = pressRef.current;
      const pressed = !!press && press !== direct?.press;
      if (presentation?.holdPress(pressed) || played || !list) return;
      // Wait for a later press, not the touch or click that requested this fold.
      if (direct && !presentation && pressed) return;
      const left = latest.current(frame.id);
      if (left === false) return stop();
      if (left === undefined) return;
      const pendingWrite = !write.written;
      if (!presentation) {
        if (!direct) {
          if (list.contains(document.activeElement)) return stop();
          // Cross-room focus only takes a visible card. Test the real destination, not the
          // logical membership or the staged row in its outgoing section.
          if (overviewCardReturnAt(frame.room.client, location)?.id === frame.id) {
            const card = findCompactCard(list, frame.id);
            const view = compactViewOf(card);
            if (view?.hasAttribute('data-space-threads-list') && isVisibleCompactCard(card, view))
              return stop();
          }
        }
        presentation = show(list, stop, pendingWrite);
        if (presentation === null) return stop();
        if (presentation?.holdPress(pressed)) return;
      }
      if (presentation && write.written) {
        played = true;
        presentation.play();
      }
    };
    const view = host.current;
    const scrollWatch = view && watchScrollMovement(view, stop);
    const active = {
      checkLayout: (groups: readonly CompactBlockGroup[]) => {
        // Offsets belong to one settled display, not to cards that have since moved elsewhere.
        if (presentation && displayed && !sameDisplay(displayed, groups)) return stop();
        displayed = groups;
        refresh();
      },
      acceptAnchorScroll: (view: HTMLElement, previousTop: number) => {
        if (direct && !presentation) scrollWatch?.acceptAnchorScroll(view, previousTop);
      },
    };
    const projectionDeadline = direct
      ? window.setTimeout(() => {
          if (!presentation) stop();
        }, LONGEST_PLAY_MS)
      : undefined;
    frame.refresh = refresh;
    activeRef.current = active;
    const unsubscribe = subscribePendingThreadTags((changedRoom, rootId) => {
      if (changedRoom === frame.room && rootId === frame.root) refresh();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stop();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const dispose = () => {
      if (activeRef.current !== active) return;
      activeRef.current = undefined;
      if (frame.refresh === refresh) frame.refresh = undefined;
      unsubscribe();
      window.clearTimeout(projectionDeadline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      scrollWatch?.dispose();
      presentation?.finish();
    };
    return stop;
  }, [
    back,
    direct,
    enabled,
    forgetBack,
    forgetDirect,
    host,
    latest,
    layout,
    paused,
    prepared?.show,
    pressRef,
    route,
    scope,
  ]);

  const identify = (card: HTMLElement | undefined) => {
    const root = card?.dataset.threadRootId;
    const roomId = card?.closest<HTMLElement>('[data-room-id][data-scroll-anchor]')?.dataset.roomId;
    const room = roomId && getRoom(roomId);
    const id = card?.closest<HTMLElement>('[data-motion-row]')?.dataset.motionRow;
    if (
      !route ||
      paused ||
      !root ||
      !room ||
      !id ||
      card.querySelector('[data-compact-card-resolved-badge]')
    )
      return;
    return {
      path: joinPathComponent(route.location),
      openingKey: route.location.key,
      scope,
      room,
      root,
      id,
    } satisfies ReturnFrame;
  };
  const captureRef = useLatestRef((card: HTMLElement | undefined) => {
    const identity = identify(card);
    const list = host.current;
    const view = compactViewOf(card);
    const row = card?.closest<HTMLElement>('[data-motion-row]');
    if (
      !identity ||
      !list ||
      !view ||
      !row ||
      layout === undefined ||
      document.visibilityState === 'hidden' ||
      !isVisibleCompactCard(card, view, row)
    )
      return;
    return { ...identity, layout, show: captureResolveDeparture(list, row, view) };
  });
  const prepare = useCallback<PrepareCardResolve>(
    (source) => (stillResolved) => {
      const card = typeof source === 'function' ? source() : source;
      const captured = captureRef.current(
        typeof card === 'string' ? findCompactCard(host.current, card) : card
      );
      if (!captured) return undefined;
      const frame: DirectFrame = {
        ...captured,
        arrivalKey: captured.openingKey,
        press: pressRef.current,
      };
      rememberResolveReturn(undefined);
      directRef.current = frame;
      render();
      return observeResolveWrite(frame, stillResolved, () => forgetDirect(frame));
    },
    [captureRef, forgetDirect, host, pressRef]
  );
  const remember = (card?: HTMLElement) => {
    const frame = identify(card);
    if (frame) rememberResolveReturn(frame);
  };
  return {
    ownsMotion: enabled && !!(direct || back),
    remember: enabled ? remember : undefined,
    prepare: enabled ? prepare : undefined,
    directId: enabled ? direct?.id : undefined,
    originPressed: !!direct?.press && direct.press === pressRef.current,
    acceptAnchorScroll,
    checkLayout: (groups: readonly CompactBlockGroup[]) => activeRef.current?.checkLayout(groups),
    restoreOffset: !!back,
    stage,
    showInViewport,
  };
}
