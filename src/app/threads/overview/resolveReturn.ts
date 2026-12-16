import { useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { overviewCardReturnAt } from '../../routes/historyStack';
import { joinPathComponent } from '../../routes/pathUtils';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import { compactViewOf, isVisibleCompactCard } from './compactCardKeys';
import { captureResolveDeparture } from './resolveReturnGeometry';
import {
  isResolveReturnOrigin,
  rememberResolveReturn,
  resolveReturnFrame,
  threadForResolveReturn,
} from './resolveReturnVisit';

// Child layout effects have restored these positions. The browser can deliver the scroll
// notification later, but only movement away from these offsets invalidates the first frame.
const watchScrollMovement = (host: HTMLElement, stop: () => void) => {
  const viewports = host.querySelectorAll<HTMLElement>(
    '[data-compact-room-view], [data-space-threads-list], [data-compact-columns-board], [data-compact-column-body]'
  );
  const offsets = new Map(
    [host, ...viewports].map((view) => [view, { left: view.scrollLeft, top: view.scrollTop }])
  );
  const onScroll = ({ target }: Event) => {
    if (target instanceof HTMLElement) {
      const offset = offsets.get(target);
      if (offset && (target.scrollLeft !== offset.left || target.scrollTop !== offset.top)) stop();
    }
  };
  host.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return () => host.removeEventListener('scroll', onScroll, true);
};

export function useResolveReturn(
  host: RefObject<HTMLElement | null>,
  scope: string | undefined,
  passive: boolean,
  pointerPressed: boolean,
  // Undefined until the list has projected the resolve; false if the card stays.
  projectedDeparture: (id: string) => boolean | undefined
) {
  const route = useContext(UNSAFE_LocationContext);
  const paused = usePanePaused() || passive;
  const latest = useLatestRef({ projectedDeparture, pointerPressed });
  const refreshRef = useRef<() => void>(undefined);
  const candidate = resolveReturnFrame();
  const returning =
    !!route &&
    !!candidate?.write &&
    (scope === undefined || candidate.scope === scope) &&
    (isResolveReturnOrigin(candidate, route.location, route.navigationType) ||
      (paused && !!threadForResolveReturn(candidate, route.location)));

  useLayoutEffect(() => {
    const frame = resolveReturnFrame();
    if (!frame?.write || !route || scope === undefined) return undefined;
    const { write } = frame;
    const { location, navigationType } = route;
    const arrived = isResolveReturnOrigin(frame, location, navigationType);
    const thread = !frame.arrivalKey && threadForResolveReturn(frame, location);
    // Show beside exposed the real list without returning to its route. A changed layout or
    // filter on arrival likewise cannot use the old geometry, even if changed back later.
    if ((thread && !thread.returnToOrigin && !paused) || (arrived && frame.scope !== scope)) {
      rememberResolveReturn(undefined);
      return undefined;
    }
    if (frame.scope !== scope || (!arrived && !(paused && thread))) return undefined;
    const returningFocus =
      arrived && !paused && overviewCardReturnAt(frame.room.client, location)?.id === frame.id;
    let presentation: ReturnType<typeof frame.show>;
    let played = false;
    const stop = () => {
      dispose();
      if (resolveReturnFrame() === frame) rememberResolveReturn(undefined);
    };
    const refresh = () => {
      if (document.visibilityState === 'hidden' || (!played && resolveReturnFrame() !== frame))
        return stop();
      if (!write.stillResolved()) {
        if (presentation || write.written) stop();
        return;
      }
      const list = host.current;
      const pressed = arrived && !paused && latest.current.pointerPressed;
      if (presentation?.holdPress(pressed, played) || played || !list) return;
      const left = latest.current.projectedDeparture(frame.id);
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
        rememberResolveReturn(undefined);
        presentation.play();
      }
    };
    const view = arrived && !paused ? host.current : null;
    const unwatchScroll = view && watchScrollMovement(view, stop);
    frame.refresh = refreshRef.current = refresh;
    const unsubscribe = subscribePendingThreadTags((changedRoom, rootId) => {
      if (changedRoom === frame.room && rootId === frame.root) refresh();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stop();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const dispose = () => {
      if (refreshRef.current !== refresh) return;
      refreshRef.current = undefined;
      if (frame.refresh === refresh) frame.refresh = undefined;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unwatchScroll?.();
      presentation?.finish();
    };
    return dispose;
  }, [host, latest, paused, route, scope]);

  // React commits the optimistic membership change before we need to paint the held frame.
  useLayoutEffect(() => refreshRef.current?.());

  const remember = (card: HTMLElement | undefined, room: Room | undefined, root: string) => {
    const list = host.current;
    const view = compactViewOf(card);
    const row = card?.closest<HTMLElement>('[data-motion-row]');
    const id = row?.dataset.motionRow;
    if (
      !route ||
      scope === undefined ||
      paused ||
      document.visibilityState === 'hidden' ||
      !row ||
      !id ||
      !room ||
      !list ||
      !view ||
      card?.querySelector('[data-compact-card-resolved-badge]') ||
      !isVisibleCompactCard(card, view)
    )
      return;
    rememberResolveReturn({
      path: joinPathComponent(route.location),
      openingKey: route.location.key,
      scope,
      room,
      root,
      id,
      show: captureResolveDeparture(list, row, view),
    });
  };
  return { returning, remember };
}
