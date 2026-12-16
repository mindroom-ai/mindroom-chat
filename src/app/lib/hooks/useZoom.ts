import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 5;

const clampZoom = (zoom: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, zoom));

/** The distance between the first two touches; 0 with fewer than two. */
export const touchDistance = (touches: TouchList): number => {
  const first = touches[0];
  const second = touches[1];
  if (!first || !second) return 0;
  return Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY);
};

/** A point as its offset from the zoomed element's centre, where its scale is anchored. */
export type ZoomOffset = { x: number; y: number };
type ZoomValue = number | ((current: number) => number);

/**
 * A wheel or pinch zoom from `from` to `to`: the content at `before` should end up at `at`. They
 * differ only when the fingers move as they pinch.
 */
export type ZoomStep = { from: number; to: number; at: ZoomOffset; before: ZoomOffset };
export type ZoomAround = (step: ZoomStep) => void;

const offsetFromCentre = (element: Element, clientX: number, clientY: number): ZoomOffset => {
  const rect = element.getBoundingClientRect();
  return { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) };
};

/**
 * Zoom for a media viewer, within `min` and `max`. Buttons and ctrl or cmd with the wheel step
 * it by `step`, and a two-finger pinch scales it. `zoomTargetRef` anchors the zoom. Optional
 * touch and wheel targets receive gestures that can start outside that element. `onZoomAround`
 * tells the owner where the cursor or fingers are so it can keep that point still.
 */
export const useZoom = (
  step: number,
  min = ZOOM_MIN,
  max = ZOOM_MAX,
  onZoomAround?: ZoomAround,
  {
    touchTarget,
    wheelTarget,
  }: {
    touchTarget?: RefObject<HTMLElement | null>;
    wheelTarget?: RefObject<HTMLElement | null>;
  } = {}
) => {
  const [zoom, setZoomState] = useState(1);
  const [isZooming, setIsZooming] = useState(false);
  // The last zoom aimed at the cursor or fingers: the owner shows it at once, without easing, so
  // the next one aims at what is on screen.
  const [aimed, setAimed] = useState(false);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  // Ahead of the state, so wheel events between two renders each start where the last one left.
  const zoomRef = useRef(zoom);
  const zoomAroundRef = useRef(onZoomAround);
  zoomAroundRef.current = onZoomAround;

  const setZoom = useCallback(
    (next: ZoomValue, at?: ZoomOffset, before = at) => {
      const from = zoomRef.current;
      const wanted = clampZoom(typeof next === 'function' ? next(from) : next, min, max);
      // Rounded, so steps back from 2 land on exactly 1 (fit), not 1.0000000000000002.
      const to = Math.round(wanted * 1e6) / 1e6;
      // Fingers that slide at the same spread still pan a zoomed image.
      const moved = !!at && !!before && (at.x !== before.x || at.y !== before.y);
      if (to === from && (!moved || to === 1)) return;
      zoomRef.current = to;
      setZoomState(to);
      setAimed(!!at);
      if (at && before) zoomAroundRef.current?.({ from, to, at, before });
    },
    [min, max]
  );

  const zoomIn = useCallback(() => setZoom((current) => current + step), [setZoom, step]);
  const zoomOut = useCallback(() => setZoom((current) => current - step), [setZoom, step]);
  const zoomAtPoint = useCallback(
    (next: ZoomValue, clientX: number, clientY: number) =>
      setZoom(next, target ? offsetFromCentre(target, clientX, clientY) : undefined),
    [setZoom, target]
  );

  const zoomTargetRef = useCallback((element: HTMLElement | null) => {
    setTarget(element);
    if (!element) setIsZooming(false);
  }, []);

  useEffect(() => {
    if (!target) return undefined;
    const touchListenerTarget = touchTarget?.current ?? target;
    let pinch: { distance: number; zoom: number; centre: ZoomOffset } | undefined;
    const touchCentre = (touches: TouchList): ZoomOffset => {
      const [first, second] = [touches[0]!, touches[1]!];
      return offsetFromCentre(
        target,
        (first.clientX + second.clientX) / 2,
        (first.clientY + second.clientY) / 2
      );
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length < 2) return;
      const distance = touchDistance(event.touches);
      if (distance <= 0) return;
      pinch = { distance, zoom: zoomRef.current, centre: touchCentre(event.touches) };
    };
    const handleTouchMove = (event: TouchEvent) => {
      if (!pinch || event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      const scale = touchDistance(event.touches) / pinch.distance;
      // The content under the fingers' last midpoint follows them to the new one.
      const centre = touchCentre(event.touches);
      const before = pinch.centre;
      pinch.centre = centre;
      setIsZooming(true);
      setZoom(pinch.zoom * scale, centre, before);
    };
    const handleTouchEnd = (event: TouchEvent) => {
      if (event.touches.length >= 2) return;
      pinch = undefined;
      setIsZooming(false);
    };
    touchListenerTarget.addEventListener('touchstart', handleTouchStart, { passive: true });
    touchListenerTarget.addEventListener('touchmove', handleTouchMove, { passive: false });
    touchListenerTarget.addEventListener('touchend', handleTouchEnd);
    touchListenerTarget.addEventListener('touchcancel', handleTouchEnd);
    return () => {
      touchListenerTarget.removeEventListener('touchstart', handleTouchStart);
      touchListenerTarget.removeEventListener('touchmove', handleTouchMove);
      touchListenerTarget.removeEventListener('touchend', handleTouchEnd);
      touchListenerTarget.removeEventListener('touchcancel', handleTouchEnd);
    };
  }, [target, touchTarget, setZoom]);

  useEffect(() => {
    const wheelListenerTarget = wheelTarget?.current ?? target;
    if (!wheelListenerTarget) return undefined;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      // Don't let the browser zoom the page, even while the picture isn't available.
      event.preventDefault();
      if (!target) return;
      zoomAtPoint(
        (current) => (event.deltaY < 0 ? current + step : current - step),
        event.clientX,
        event.clientY
      );
    };
    wheelListenerTarget.addEventListener('wheel', handleWheel, { passive: false });
    return () => wheelListenerTarget.removeEventListener('wheel', handleWheel);
  }, [target, wheelTarget, zoomAtPoint, step]);

  return { zoom, zoomIn, zoomOut, setZoom, zoomAtPoint, zoomTargetRef, isZooming, aimed };
};
