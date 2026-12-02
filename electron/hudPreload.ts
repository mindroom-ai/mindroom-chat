import { ipcRenderer } from 'electron';

type PillRect = Pick<DOMRect, 'x' | 'y' | 'width' | 'height'>;

export const isPointInsidePill = (x: number, y: number, rect: PillRect): boolean => {
  const r = Math.min(rect.width, rect.height) / 2;
  const cx = Math.max(rect.x + r, Math.min(x, rect.x + rect.width - r));
  const cy = Math.max(rect.y + r, Math.min(y, rect.y + rect.height - r));
  return r > 0 && (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;
};

export const setupHud = (
  pill: HTMLElement,
  send: (channel: string, payload?: unknown) => void,
  clickThrough: boolean
): void => {
  let interactive = false;
  let pointer: PointerEvent | undefined;
  let drag: { start: PointerEvent; moved: boolean } | undefined;
  let lastWidth = 0;
  let lastHeight = 0;
  const inside = (x: number, y: number) => isPointInsidePill(x, y, pill.getBoundingClientRect());
  const updateInteractive = (hit: boolean): void => {
    const next = Boolean(drag) || hit;
    if (!clickThrough || next === interactive) return;
    interactive = next;
    send('desktop-hud:interactive', next);
  };
  const measure = (): void => {
    const rect = pill.getBoundingClientRect();
    const width = Math.ceil(rect.width);
    const height = Math.ceil(rect.height);
    if (width !== lastWidth || height !== lastHeight) {
      lastWidth = width;
      lastHeight = height;
      send('desktop-hud:size', { width, height });
    }
    // Window bounds may have shifted while the mouse stayed still.
    updateInteractive(
      pointer !== undefined &&
        inside(pointer.screenX - window.screenX, pointer.screenY - window.screenY)
    );
  };

  pill.addEventListener('pointerdown', (e) => {
    if (drag || e.button !== 0 || !inside(e.clientX, e.clientY)) return;
    if (e.target instanceof Element && e.target.closest('a, button')) return;
    e.preventDefault();
    pill.setPointerCapture(e.pointerId);
    pill.classList.add('dragging');
    drag = { start: e, moved: false };
    updateInteractive(true);
    send('desktop-hud:drag-start', { screenX: e.screenX, screenY: e.screenY });
  });
  window.addEventListener('pointermove', (e) => {
    if (drag && e.pointerId !== drag.start.pointerId) return;
    pointer = e;
    if (!drag) {
      updateInteractive(inside(e.clientX, e.clientY));
      return;
    }
    const dx = e.screenX - drag.start.screenX;
    const dy = e.screenY - drag.start.screenY;
    if (!drag.moved && Math.hypot(dx, dy) <= 3) return;
    drag.moved = true;
    send('desktop-hud:drag-move', { dx, dy });
  });
  const endDrag = (e: PointerEvent): void => {
    if (drag?.start.pointerId !== e.pointerId) return;
    drag = undefined;
    pointer = e;
    pill.classList.remove('dragging');
    send('desktop-hud:drag-end');
    updateInteractive(inside(e.clientX, e.clientY));
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  pill.addEventListener('lostpointercapture', endDrag);
  document.addEventListener('mouseleave', () => {
    pointer = undefined;
    updateInteractive(false);
  });
  new ResizeObserver(measure).observe(pill);
  window.addEventListener('resize', measure);
  measure();
  window.requestAnimationFrame(measure);
};

document.addEventListener(
  'DOMContentLoaded',
  () => {
    const pill = document.querySelector<HTMLElement>('.pill');
    if (pill)
      setupHud(
        pill,
        (channel, payload) => ipcRenderer.send(channel, payload),
        process.platform === 'darwin'
      );
  },
  { once: true }
);
