import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setFrameCanvasMemory } from '../../diagnostics/mediaMemory';
import { isDesktopApp } from '../../lib/nativeShell';
import { CANVAS_MEDIA_MESSAGE, canvasFrameWindow, readCanvasMedia } from './canvasDocument';

export const CANVAS_FRAME_SRC = '/canvas-frame.html';
export const CANVAS_FRAME_READY = 'canvas-frame-ready';

/** Chooses `srcDoc` on web/phone or `/canvas-frame.html` handshake in the desktop shell. */
export const useCanvasFrame = (
  doc: string,
  frame: RefObject<HTMLIFrameElement | null>,
  onLoad: () => void
): ({ srcDoc: string } | { src: string }) & { onLoad: () => void; generation: number } => {
  const desktop = isDesktopApp();
  const [state, setState] = useState({ doc, generation: 0 });
  const generation = desktop ? (state.doc === doc ? state.generation : state.generation + 1) : 0;
  if (desktop && state.doc !== doc) setState({ doc, generation });

  const onLoadRef = useRef(onLoad);
  const writtenRef = useRef(new WeakSet<MessageEventSource>());
  const loadedRef = useRef(new WeakSet<HTMLIFrameElement>());
  const committedFrame = useRef<{ el: HTMLIFrameElement; doc: string }>(null);

  useLayoutEffect(() => {
    onLoadRef.current = onLoad;
    const el = frame.current;
    const previous = committedFrame.current;
    if (previous?.el === el && previous.doc === doc) return;
    if (previous) setFrameCanvasMemory(previous.el, null);
    committedFrame.current = el && { el, doc };
  });

  useEffect(
    () => () => {
      // Passive cleanup runs after DOM removal. Reconnecting an effect (e.g. Fast Refresh)
      // leaves the iframe in place, and it won't report again unless its totals change.
      const el = committedFrame.current?.el;
      if (el && !el.isConnected) setFrameCanvasMemory(el, null);
    },
    []
  );

  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const el = frame.current;
      if (!el) return;
      if (event.data?.type === CANVAS_MEDIA_MESSAGE) {
        const usage = readCanvasMedia(event, canvasFrameWindow(el) ?? null);
        if (usage) setFrameCanvasMemory(el, usage);
        return;
      }
      if (!desktop) return;
      const win = el.contentWindow;
      if (
        !win ||
        event.source !== win ||
        event.origin !== 'null' ||
        event.data !== CANVAS_FRAME_READY ||
        writtenRef.current.has(win)
      )
        return;
      writtenRef.current.add(win);
      win.postMessage(doc, '*');
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [desktop, doc, frame]);

  const counted = useCallback(() => {
    const el = frame.current;
    if (!el) return;
    if (!loadedRef.current.has(el)) {
      loadedRef.current.add(el);
      return;
    }
    onLoadRef.current();
  }, [frame]);

  return desktop
    ? { src: CANVAS_FRAME_SRC, onLoad: counted, generation }
    : { srcDoc: doc, onLoad, generation: 0 };
};
