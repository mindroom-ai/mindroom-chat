import { useContext, useLayoutEffect, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { joinPathComponent } from '../../routes/pathUtils';
import { captureListDeparture, motionAllowed } from '../../ui/listMotion';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import { compactViewOf, isVisibleCompactCard } from './compactCardKeys';
import { Departure, LEAVE_DELAY_MS } from './resolveReturn.css';
import { rememberResolveReturn, resolveReturnFrame } from './resolveReturnVisit';

export function useResolveReturn(
  host: RefObject<HTMLElement | null>,
  scope: string,
  passive: boolean,
  hasLeft: (id: string) => boolean
) {
  const location = useContext(UNSAFE_LocationContext)?.location;
  const paused = usePanePaused() || passive;
  const left = useLatestRef(hasLeft);
  const frame = resolveReturnFrame();
  const returning =
    !paused &&
    !!frame?.resolved &&
    frame.scope === scope &&
    !!location &&
    joinPathComponent(location) === frame.path;
  useLayoutEffect(() => {
    const frame = resolveReturnFrame();
    if (
      paused ||
      !frame?.resolved ||
      frame.scope !== scope ||
      !location ||
      joinPathComponent(location) !== frame.path
    )
      return undefined;
    let raf: number | undefined;
    let finish: (() => void) | undefined;
    const attempt = () => {
      if (resolveReturnFrame() !== frame || frame.arrival?.key !== location.key) return;
      if (!motionAllowed() || performance.now() > frame.arrival.deadline) {
        rememberResolveReturn(undefined);
        return;
      }
      const list = host.current;
      if (
        !frame.resolved?.() ||
        !list ||
        !left.current(frame.id) ||
        list.closest('[aria-hidden="true"], [inert]')
      ) {
        raf = requestAnimationFrame(attempt);
        return;
      }
      rememberResolveReturn(undefined);
      finish = frame.play(list, Departure, LEAVE_DELAY_MS);
    };
    raf = requestAnimationFrame(attempt);
    const stop = subscribePendingThreadTags((room, root) => {
      if (room === frame.room.roomId && root === frame.root && !frame.resolved?.()) finish?.();
    });
    return () => {
      if (raf !== undefined) cancelAnimationFrame(raf);
      stop();
      finish?.();
    };
  }, [host, location, left, paused, scope]);

  const remember = (card: HTMLElement | undefined, room: Room | undefined, root: string) => {
    const list = host.current;
    const view = compactViewOf(card);
    const row = card?.closest<HTMLElement>('[data-motion-row]');
    const id = row?.dataset.motionRow;
    if (
      !location ||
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
    const play = captureListDeparture(
      list,
      row,
      row.closest<HTMLElement>('[data-compact-column-body]') ?? undefined
    );
    if (play)
      rememberResolveReturn({
        path: joinPathComponent(location),
        openingKey: location.key,
        scope,
        room,
        root,
        id,
        play,
      });
  };
  return { returning: !!returning, remember };
}
