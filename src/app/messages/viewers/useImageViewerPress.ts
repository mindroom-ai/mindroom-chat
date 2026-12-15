import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import { EDGE_START_MAX_X } from '../../navigation/useEdgeSwipe';
import { documentIsRightToLeft } from '../../ui/directional';

const SWIPE_MIN_PX = 72;
const TAP_DELAY_MS = 285;

type Area = 'image' | 'backdrop';
type Point = { x: number; y: number };
const point = (event: Pick<MouseEvent, 'clientX' | 'clientY'>): Point => ({
  x: event.clientX,
  y: event.clientY,
});
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Distinguishes a clean click/tap from a drag, pinch or the phone's edge Back. */
export function useImageViewerPress({
  imageRef,
  src,
  atFit,
  phone,
  close,
  toggleChrome,
  toggleZoom,
  onSwipe,
}: {
  imageRef: RefObject<HTMLImageElement | null>;
  src?: string;
  atFit: boolean;
  phone: boolean;
  close: () => void;
  toggleChrome: () => void;
  toggleZoom: (offset: Point) => void;
  onSwipe?: (leftward: boolean) => void;
}) {
  const pointers = useRef(new Set<number>());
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
  const click = useRef<Area>(undefined);
  const tap = useRef<{ point: Point; timer: ReturnType<typeof setTimeout> }>(undefined);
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
  const isImage = (target: EventTarget) =>
    imageRef.current?.parentElement?.contains(target as Node);

  return {
    cancel,
    cancelTap,
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      click.current = undefined;
      pointers.current.add(event.pointerId);
      if (pointers.current.size !== 1 || event.isPrimary === false) {
        cancel();
        return;
      }
      const edge =
        phone &&
        atFit &&
        event.pointerType !== 'mouse' &&
        (documentIsRightToLeft()
          ? event.clientX >= window.innerWidth - EDGE_START_MAX_X
          : event.clientX <= EDGE_START_MAX_X);
      start.current = {
        id: event.pointerId,
        point: point(event),
        area: isImage(event.target) ? 'image' : 'backdrop',
        edge,
        atFit,
        moved: false,
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const press = start.current;
      if (!press || press.id !== event.pointerId || press.moved) return true;
      press.moved = distance(point(event), press.point) >= 6;
      if (press.moved) cancelTap();
      return press.moved;
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      if (!pointers.current.delete(event.pointerId)) return;
      const press = start.current;
      start.current = undefined;
      if (press?.id !== event.pointerId) return;
      const dx = event.clientX - press.point.x;
      const dy = event.clientY - press.point.y;
      if (!press.moved && Math.hypot(dx, dy) < 6) {
        click.current = press.area;
        return;
      }
      cancelTap();
      if (press.edge || !press.atFit || !atFit) return;
      if (phone && event.pointerType === 'touch' && dy >= SWIPE_MIN_PX && dy > Math.abs(dx) * 1.25)
        close();
      else if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy)) onSwipe?.(dx < 0);
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (pointers.current.delete(event.pointerId)) cancel();
    },
    onClick(event: MouseEvent<HTMLElement>) {
      const area =
        event.detail === 0 ? (isImage(event.target) ? 'image' : undefined) : click.current;
      click.current = undefined;
      if (area === 'backdrop') close();
      if (area !== 'image') return;
      const at = point(event);
      if (event.detail === 0) {
        cancelTap();
        toggleChrome();
      } else if (tap.current && distance(at, tap.current.point) < 32) {
        cancelTap();
        const rect = event.currentTarget.getBoundingClientRect();
        toggleZoom({ x: at.x - rect.x - rect.width / 2, y: at.y - rect.y - rect.height / 2 });
      } else {
        cancelTap();
        tap.current = {
          point: at,
          timer: setTimeout(() => {
            tap.current = undefined;
            toggleChrome();
          }, TAP_DELAY_MS),
        };
      }
    },
  };
}
