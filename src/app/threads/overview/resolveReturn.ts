import { useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { joinPathComponent } from '../../routes/pathUtils';
import { motionAllowed } from '../../ui/listMotion';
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

export function useResolveReturn(
  host: RefObject<HTMLElement | null>,
  scope: string,
  passive: boolean,
  hasLeft: (id: string) => boolean
) {
  const route = useContext(UNSAFE_LocationContext);
  const paused = usePanePaused() || passive;
  const left = useLatestRef(hasLeft);
  const refreshRef = useRef<() => void>(undefined);
  const candidate = resolveReturnFrame();
  const returning =
    !!route &&
    !!candidate?.write &&
    candidate.scope === scope &&
    (isResolveReturnOrigin(candidate, route.location, route.navigationType) ||
      (paused && !!threadForResolveReturn(candidate, route.location)));

  useLayoutEffect(() => {
    const frame = resolveReturnFrame();
    if (!frame || !route) return undefined;
    const { location, navigationType } = route;
    const arrived = isResolveReturnOrigin(frame, location, navigationType);
    const thread = !frame.arrivalKey && threadForResolveReturn(frame, location);
    // Show beside exposed the real list without returning to its route. A changed layout or
    // filter on arrival likewise cannot use the old geometry, even if changed back later.
    if (
      frame.write &&
      ((thread && !thread.returnToOrigin && !paused) || (arrived && frame.scope !== scope))
    ) {
      rememberResolveReturn(undefined);
      return undefined;
    }
    if (!frame.write || frame.scope !== scope || (!arrived && !(paused && thread)))
      return undefined;
    let presentation: ReturnType<typeof frame.show>;
    let played = false;
    const stop = () => {
      presentation?.finish();
      if (resolveReturnFrame() === frame) rememberResolveReturn(undefined);
    };
    const refresh = () => {
      const write = frame.write;
      if (!motionAllowed() || (!played && resolveReturnFrame() !== frame)) {
        stop();
        return;
      }
      if (!write?.stillResolved()) {
        if (presentation || write?.written) stop();
        return;
      }
      const list = host.current;
      if (played || !list || !left.current(frame.id)) return;
      presentation ??= frame.show(list);
      if (presentation && arrived && !paused && write.written) {
        played = true;
        rememberResolveReturn(undefined);
        presentation.play();
      }
    };
    frame.refresh = refresh;
    refreshRef.current = refresh;
    const unsubscribe = subscribePendingThreadTags((roomId, rootId) => {
      if (roomId === frame.room.roomId && rootId === frame.root) refresh();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stop();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      frame.refresh = undefined;
      refreshRef.current = undefined;
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      presentation?.finish();
    };
  }, [host, left, paused, route, scope]);

  // React commits the optimistic membership change before we need to paint the held frame.
  useLayoutEffect(() => refreshRef.current?.());

  const remember = (card: HTMLElement | undefined, room: Room | undefined, root: string) => {
    const list = host.current;
    const view = compactViewOf(card);
    const row = card?.closest<HTMLElement>('[data-motion-row]');
    const id = row?.dataset.motionRow;
    if (
      !route ||
      paused ||
      !row ||
      !id ||
      !room ||
      !list ||
      !view ||
      card?.querySelector('[data-compact-card-resolved-badge]') ||
      !isVisibleCompactCard(card, view)
    )
      return;
    const show = captureResolveDeparture(list, row);
    if (show)
      rememberResolveReturn({
        path: joinPathComponent(route.location),
        openingKey: route.location.key,
        scope,
        room,
        root,
        id,
        show,
      });
  };
  return { returning, remember };
}
