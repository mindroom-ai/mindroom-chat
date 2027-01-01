import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import { isInEdgeBand } from '../../navigation/interactiveSwipe';
import { documentIsRightToLeft } from '../../ui/directional';

const SWIPE_MIN_PX = 72;
const TAP_DELAY_MS = 285;
const TAP_SLOP_PX = 6;

type Area = 'image' | 'backdrop';
type Point = { x: number; y: number };
type Tap = { point: Point; mouse: boolean; timer?: ReturnType<typeof setTimeout> };
const point = (event: Pick<MouseEvent, 'clientX' | 'clientY'>): Point => ({
  x: event.clientX,
  y: event.clientY,
});
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Distinguishes a clean click/tap from a drag, pinch or the phone's edge Back. */
export function useImageViewerPress({
  pictureRef,
  src,
  atFit,
  phone,
  close,
  onBackdropTap = close,
  toggleChrome,
  toggleZoom,
  onSwipe,
}: {
  pictureRef: RefObject<HTMLButtonElement | null>;
  src?: string;
  atFit: boolean;
  phone: boolean;
  close: () => void;
  onBackdropTap?: () => void;
  toggleChrome: () => void;
  toggleZoom: (at: Point) => void;
  onSwipe?: (leftward: boolean) => void;
}) {
  const start = useRef<
    | {
        id: number;
        point: Point;
        area: Area;
        edge: boolean;
        atFit: boolean;
        moved: boolean;
      }
    | undefined
  >(undefined);
  const click = useRef<{ area: Area; mouse: boolean }>(undefined);
  const tap = useRef<Tap>(undefined);
  const cancelTap = useCallback(() => {
    clearTimeout(tap.current?.timer);
    tap.current = undefined;
  }, []);
  useEffect(() => cancelTap, [src, cancelTap]);

  const cancel = () => {
    start.current = undefined;
    click.current = undefined;
    cancelTap();
  };
  const isPicture = (target: EventTarget) => pictureRef.current?.contains(target as Node);

  const imageTap = (at: Point, mouse: boolean, detail: number) => {
    if (!src) return;
    const previous = tap.current;
    cancelTap();
    if (previous?.mouse === mouse && (mouse ? detail === 2 : distance(at, previous.point) < 32)) {
      if (previous.timer === undefined) toggleChrome();
      toggleZoom(at);
    } else {
      const next: Tap = { point: at, mouse };
      next.timer = setTimeout(() => {
        // The platform may still count a second mouse click after this timer fires.
        if (mouse) next.timer = undefined;
        else tap.current = undefined;
        toggleChrome();
      }, TAP_DELAY_MS);
      tap.current = next;
    }
  };

  return {
    cancel,
    cancelTap,
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      click.current = undefined;
      if (start.current || event.isPrimary === false) {
        cancel();
        return;
      }
      const edge =
        phone &&
        atFit &&
        event.pointerType !== 'mouse' &&
        isInEdgeBand(event.clientX, !documentIsRightToLeft());
      start.current = {
        id: event.pointerId,
        point: point(event),
        area: isPicture(event.target) ? 'image' : 'backdrop',
        edge,
        atFit,
        moved: false,
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const press = start.current;
      if (!press || press.id !== event.pointerId || press.moved) return true;
      press.moved = distance(point(event), press.point) >= TAP_SLOP_PX;
      if (press.moved) cancelTap();
      return press.moved;
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const press = start.current;
      if (press?.id !== event.pointerId) return;
      start.current = undefined;
      const dx = event.clientX - press.point.x;
      const dy = event.clientY - press.point.y;
      if (!press.moved && Math.hypot(dx, dy) < TAP_SLOP_PX) {
        // Chromium can suppress the click after a pan even when it delivers both touch releases.
        if (press.area === 'image' && event.pointerType === 'touch') {
          imageTap(point(event), false, 0);
        } else {
          click.current = { area: press.area, mouse: event.pointerType === 'mouse' };
        }
        return;
      }
      cancelTap();
      if (!press.atFit || !atFit) return;
      if (phone && event.pointerType === 'touch' && dy >= SWIPE_MIN_PX && dy > Math.abs(dx) * 1.25)
        close();
      else if (!press.edge && Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy))
        onSwipe?.(dx < 0);
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (start.current?.id === event.pointerId) cancel();
    },
    onClick(event: MouseEvent<HTMLElement>) {
      const pressed = click.current;
      const area =
        event.detail === 0 ? (isPicture(event.target) ? 'image' : undefined) : pressed?.area;
      click.current = undefined;
      if (area === 'backdrop') {
        cancelTap();
        onBackdropTap();
        return;
      }
      if (area !== 'image') return;
      if (event.detail === 0) {
        cancelTap();
        toggleChrome();
      } else {
        imageTap(point(event), pressed?.mouse ?? false, event.detail);
      }
    },
  };
}
