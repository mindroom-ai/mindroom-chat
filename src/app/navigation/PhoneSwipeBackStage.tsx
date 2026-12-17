import { useCallback, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useInert } from '../lib/hooks/useInert';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isMobileTouchPlatform } from '../native/nativeSso';
import {
  animateSwipeElements,
  SWIPE_PRIORITY,
  type InteractiveSwipeBegin,
} from './interactiveSwipe';
import { useEdgeSwipe } from './useEdgeSwipe';
import * as css from './PhoneSwipeBackStage.css';

type PhoneSwipeBackStageProps = {
  enabled: boolean;
  activeKey: string | number | undefined;
  under: ReactNode;
  detail?: ReactNode;
  onBack: () => void;
  priority?: number;
};

/** A phone detail follows the finger, revealing an inert preview of the menu it goes back to. */
export function PhoneSwipeBackStage({
  enabled,
  activeKey,
  under,
  detail,
  onBack,
  priority = SWIPE_PRIORITY.OVERLAY,
}: PhoneSwipeBackStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const underRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const [peekingBack, setPeekingBack] = useState(false);
  const canSwipe = enabled && activeKey !== undefined && detail !== undefined;
  const latest = useLatestRef({ canSwipe, activeKey, onBack });
  const showPreview = canSwipe && peekingBack;
  useInert(underRef, showPreview);

  const begin = useCallback<InteractiveSwipeBegin>(
    ({ dirSign }) => {
      const startKey = latest.current.activeKey;
      const detailEl = detailRef.current;
      const extent = stageRef.current?.getBoundingClientRect().width ?? 0;
      if (!latest.current.canSwipe || !detailEl || extent <= 0) return null;

      flushSync(() => setPeekingBack(true));
      const underEl = underRef.current;
      if (!underEl) {
        setPeekingBack(false);
        return null;
      }

      underEl.dataset.swiping = '';
      detailEl.dataset.swiping = '';
      detailEl.dataset.swipeShadow = '';
      const detailX = (offset: number) => `${offset * dirSign}px 0`;
      const underX = (progress: number) => `${-0.3 * extent * (1 - progress) * dirSign}px 0`;
      const update = (offset: number, progress: number) => {
        detailEl.style.translate = detailX(offset);
        underEl.style.translate = underX(progress);
      };
      update(0, 0);

      const clearStyles = () => {
        delete underEl.dataset.swiping;
        delete detailEl.dataset.swiping;
        delete detailEl.dataset.swipeShadow;
        underEl.style.translate = '';
        detailEl.style.translate = '';
      };

      return {
        extent,
        update,
        settle(commit, durationMs, offset) {
          const slide = (element: HTMLElement, from: string, to: string) => ({
            element,
            keyframes: [{ translate: from }, { translate: to }],
          });
          return animateSwipeElements(
            [
              slide(detailEl, detailX(offset), detailX(commit ? extent : 0)),
              slide(underEl, underX(offset / extent), underX(commit ? 1 : 0)),
            ],
            durationMs
          );
        },
        commit() {
          if (!latest.current.canSwipe || latest.current.activeKey !== startKey) return;
          clearStyles();
          flushSync(() => {
            setPeekingBack(false);
            latest.current.onBack();
          });
        },
        cleanup() {
          clearStyles();
          if (stageRef.current) setPeekingBack(false);
        },
      };
    },
    [latest]
  );

  // The enclosing Settings dialog is behind this scope; menus and dialogs above it still block.
  useEdgeSwipe({
    direction: 'back',
    enabled: canSwipe,
    within: stageRef,
    allowBodyStart: isMobileTouchPlatform(),
    bodyWithin: stageRef,
    priority,
    onSwipe: onBack,
    begin,
  });

  // Keep the same detail subtree across breakpoints without adding boxes to the split pane.
  return (
    <div ref={stageRef} className={canSwipe ? css.Stage : css.PassThrough}>
      {showPreview && (
        <div ref={underRef} className={css.UnderLayer}>
          {under}
        </div>
      )}
      {detail === undefined ? (
        under
      ) : (
        <div ref={detailRef} className={canSwipe ? css.DetailLayer : css.PassThrough}>
          {detail}
        </div>
      )}
    </div>
  );
}
