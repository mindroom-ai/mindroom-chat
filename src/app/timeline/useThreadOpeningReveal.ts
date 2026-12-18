import { type RefObject, useEffect, useLayoutEffect } from 'react';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { BottomFollowOwner } from './bottomFollowOwner';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ThreadOpeningSnapshot } from './threadOpeningUnread';
import type { ThreadViewportTrace } from './threadViewportTrace';

export const THREAD_REVEAL_AFTER_MS = 1_500;
type Opening = { phase: 'selecting' | 'placing' | 'shown'; snapshot?: ThreadOpeningSnapshot };

/** Placement reports one outcome. Only a rendered landing can commit the visit's receipt. */
export const useThreadOpeningReveal = ({
  visit,
  opensAtLatest,
  selectUnread,
  bottomFollow,
  scrollRef,
  trace,
  rowCount,
  onPresented,
}: {
  visit: string;
  opensAtLatest: boolean;
  selectUnread: boolean;
  bottomFollow: BottomFollowOwner;
  scrollRef: RefObject<HTMLElement | null>;
  trace?: ThreadViewportTrace;
  rowCount: number;
  onPresented: (receipt: NonNullable<ThreadOpeningSnapshot['receipt']>) => void;
}) => {
  const [opening, setOpening] = useViewScopedState<Opening>(visit, () => ({
    phase: !opensAtLatest ? 'shown' : selectUnread ? 'selecting' : 'placing',
  }));
  const { phase, snapshot } = opening;
  const hidden = phase !== 'shown';
  const complete = useLatestRef(
    (reason: 'landed' | 'canceled' | 'deadline', expectedVisit = visit) => {
      if (expectedVisit !== visit || phase === 'shown') return;
      trace?.('reveal', scrollRef.current, {
        rowCount,
        openingActive: reason !== 'canceled',
        timedOut: reason === 'deadline',
        readyAtEnd: reason === 'landed' && !snapshot?.eventId,
      });
      if (reason === 'deadline' && snapshot?.eventId) bottomFollow.parkThread();
      setOpening((previous) =>
        previous.phase === 'shown'
          ? previous
          : {
              phase: 'shown',
              ...(reason === 'landed' && previous.snapshot ? { snapshot: previous.snapshot } : {}),
            }
      );
    }
  );
  useEffect(() => {
    if (!hidden) return undefined;
    const timer = setTimeout(() => complete.current('deadline', visit), THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [hidden, complete, visit]);

  const present = useLatestRef(onPresented);
  useLayoutEffect(() => {
    if (phase === 'shown' && snapshot?.receipt) present.current(snapshot.receipt);
  }, [phase, snapshot, present]);

  return {
    phase,
    eventId: snapshot?.eventId,
    choose: (decision: ThreadOpeningSnapshot) =>
      setOpening((previous) =>
        previous.phase === 'selecting' ? { phase: 'placing', snapshot: decision } : previous
      ),
    complete,
  };
};
