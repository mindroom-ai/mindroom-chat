import { useCallback, useContext, useLayoutEffect, useReducer, useRef, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { overviewCardReturnAt } from '../../routes/historyStack';
import { joinPathComponent } from '../../routes/pathUtils';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { LONGEST_PLAY_MS } from '../../ui/listMotion';
import type { PrepareResolveWrite } from '../tags/useMutateThreadTags';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import { compactViewOf, findCompactCard, isVisibleCompactCard } from './compactCardKeys';
import { captureResolveDeparture } from './resolveReturnGeometry';
import {
  isResolveReturnOrigin,
  observeResolveWrite,
  rememberResolveReturn,
  resolveReturnFrame,
  threadForResolveReturn,
  type ReturnFrame,
} from './resolveReturnVisit';

const matchesClampedOffset = (before: number, after: number, range: number) => {
  const limit = Math.max(0, range);
  // Extents round to CSS pixels; offsets can be fractional, or negative on an RTL board.
  return (
    before === after || (Math.abs(before) > limit && Math.abs(after - Math.sign(before) * limit) < 1)
  );
};

// Child layout effects have restored these positions. Direct resolves can still shrink the scroll
// range after we start watching, so accept the browser's clamp, not movement within that range.
const watchScrollMovement = (host: HTMLElement, stop: () => void, allowClamp: boolean) => {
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
      allowClamp &&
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
  card: HTMLElement | string | undefined,
  stillResolved: () => boolean
) => ReturnType<PrepareResolveWrite>;

type DirectFrame = ReturnFrame & { press: (() => void) | undefined };

export function useResolveReturn(
  host: RefObject<HTMLElement | null>,
  enabled: boolean,
  scope: string | undefined,
  passive: boolean,
  pressRef: RefObject<(() => void) | undefined>,
  getRoom: (roomId: string) => Room | undefined,
  // Undefined until the list has projected the resolve; false if the card stays.
  projectedDeparture: (id: string) => boolean | undefined
) {
  const route = useContext(UNSAFE_LocationContext);
  const paused = usePanePaused() || passive;
  const latest = useLatestRef(projectedDeparture);
  const activeRef = useRef<{
    refresh: () => void;
    acceptAnchorScroll: (view: HTMLElement, previousTop: number) => void;
  }>(undefined);
  const acceptAnchorScroll = useCallback(
    (view: HTMLElement, previousTop: number) =>
      activeRef.current?.acceptAnchorScroll(view, previousTop),
    []
  );
  // The pending-tag store can commit at a higher priority than a trackpad callback's update.
  const directRef = useRef<DirectFrame>(undefined);
  const [, refreshDirect] = useReducer((revision: number) => revision + 1, 0);
  const forgetDirect = useCallback((frame: ReturnFrame) => {
    if (directRef.current !== frame) return;
    directRef.current = undefined;
    refreshDirect();
  }, []);
  const direct = directRef.current;
  const candidate = direct ?? resolveReturnFrame();
  const ownsMotion =
    enabled &&
    !!route &&
    !!candidate?.write &&
    (scope === undefined || candidate.scope === scope) &&
    (isResolveReturnOrigin(candidate, route.location, route.navigationType) ||
      (paused && !!threadForResolveReturn(candidate, route.location)));

  useLayoutEffect(() => {
    const frame = direct ?? resolveReturnFrame();
    if (!enabled || !frame?.write || !route) return undefined;
    const forget = () => {
      if (direct) forgetDirect(direct);
      else if (resolveReturnFrame() === frame) rememberResolveReturn(undefined);
    };
    const { write } = frame;
    const { location, navigationType } = route;
    const arrived = isResolveReturnOrigin(frame, location, navigationType);
    if (direct && (!arrived || paused || frame.scope !== scope)) {
      forget();
      return undefined;
    }
    if (scope === undefined) return undefined;
    const thread = !frame.arrivalKey && threadForResolveReturn(frame, location);
    // Show beside exposed the real list without returning to its route. A changed layout or
    // filter on arrival likewise cannot use the old geometry, even if changed back later.
    if ((thread && !thread.returnToOrigin && !paused) || (arrived && frame.scope !== scope)) {
      forget();
      return undefined;
    }
    if (frame.scope !== scope || (!arrived && !(paused && thread))) return undefined;
    const returningFocus =
      arrived && !paused && overviewCardReturnAt(frame.room.client, location)?.id === frame.id;
    let presentation: ReturnType<typeof frame.show>;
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
      const pressed = arrived && !paused && !!press && press !== direct?.press;
      if (presentation?.holdPress(pressed, played) || played || !list) return;
      // Wait for a later press, not the touch or click that requested this fold.
      if (direct && !presentation && pressed) return;
      const left = latest.current(frame.id);
      if (left === false) return stop();
      if (left === undefined) return;
      const pendingWrite = arrived && !paused && !write.written;
      if (!presentation) {
        presentation = frame.show(list, stop, returningFocus, pendingWrite);
        if (presentation === null && arrived && !paused) return stop();
        if (presentation?.holdPress(pressed, false)) return;
      }
      if (presentation && arrived && !paused && write.written) {
        played = true;
        if (!direct) forget();
        presentation.play();
      }
    };
    const view = arrived && !paused ? host.current : null;
    const scrollWatch = view && watchScrollMovement(view, stop, !!direct);
    const active = {
      refresh,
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
    // Activity disconnects layout effects but retains refs. Only the Back frame can survive it.
    return direct ? stop : dispose;
  }, [direct, enabled, forgetDirect, host, latest, paused, pressRef, route, scope]);

  // React commits the optimistic membership change before we need to paint the held frame.
  useLayoutEffect(() => activeRef.current?.refresh());

  const capture = (card: HTMLElement | undefined, direct = false) => {
    const root = card?.dataset.threadRootId;
    const roomId = card?.closest<HTMLElement>('[data-room-id][data-scroll-anchor]')?.dataset.roomId;
    const room = roomId && getRoom(roomId);
    const list = host.current;
    const view = compactViewOf(card);
    const row = card?.closest<HTMLElement>('[data-motion-row]');
    const id = row?.dataset.motionRow;
    if (
      !route ||
      scope === undefined ||
      paused ||
      document.visibilityState === 'hidden' ||
      !root ||
      !room ||
      !row ||
      !id ||
      !list ||
      !view ||
      card?.querySelector('[data-compact-card-resolved-badge]') ||
      !isVisibleCompactCard(card, view, direct ? row : undefined)
    )
      return;
    return {
      path: joinPathComponent(route.location),
      openingKey: route.location.key,
      scope,
      room,
      root,
      id,
      show: captureResolveDeparture(list, row, view, direct),
    } satisfies ReturnFrame;
  };
  const captureRef = useLatestRef(capture);
  const prepare = useCallback<PrepareCardResolve>(
    (card, stillResolved) => {
      const captured = captureRef.current(
        typeof card === 'string' ? findCompactCard(host.current, card) : card,
        true
      );
      if (!captured) return undefined;
      const frame: DirectFrame = { ...captured, arrivalKey: captured.openingKey, press: pressRef.current };
      rememberResolveReturn(undefined);
      directRef.current = frame;
      refreshDirect();
      return observeResolveWrite(frame, stillResolved, () => forgetDirect(frame));
    },
    [captureRef, forgetDirect, host, pressRef]
  );
  const remember = (card?: HTMLElement) => {
    const frame = capture(card);
    if (frame) rememberResolveReturn(frame);
  };
  return {
    ownsMotion,
    remember: enabled ? remember : undefined,
    prepare: enabled ? prepare : undefined,
    directId: ownsMotion ? direct?.id : undefined,
    originPressed: !!direct?.press && direct.press === pressRef.current,
    acceptAnchorScroll,
  };
}
