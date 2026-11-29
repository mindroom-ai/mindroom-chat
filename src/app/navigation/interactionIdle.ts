import { abortableDelay } from '../lib/waitForScheduledWork';
import { isInteractiveSwipeActive } from './interactiveSwipe';
import { isLiveSlideActive } from './phonePageSlide';

export const INTERACTION_IDLE_POLL_MS = 50;

export const isNavigationMotionActive = (): boolean =>
  isInteractiveSwipeActive(true) || isLiveSlideActive();

export const waitForInteractionIdle = async (
  signal: AbortSignal,
  shouldPause = isNavigationMotionActive
): Promise<void> => {
  while (!signal.aborted && shouldPause()) {
    // eslint-disable-next-line no-await-in-loop
    await abortableDelay(INTERACTION_IDLE_POLL_MS, signal);
  }
};
