import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Box, Button, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { PAGE_ZOOM_DEFAULT, settingsAtom } from '../../preferences/settings';
import { useSetting } from '../../preferences/useSetting';
import { useCanvasFrame } from './canvasFrame';
import { getInlineCanvasHeight, rememberInlineCanvasHeight } from './inlineCanvasHeightCache';
import {
  canvasFrameWindow,
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_WRAPPER_SANDBOX,
  CANVAS_PERMISSIONS,
  clampInlineCanvasHeight,
  inlineCanvasWindowHeight,
  RAW_COLOR_SCHEME,
  readCanvasSize,
} from './canvasDocument';

/** How much a page scales for page zoom and, when it sets `width`, to fit its column. */
export const inlineCanvasScale = (column: number, width: number | undefined, zoom = 1): number => {
  if (width === undefined) return zoom;
  return column <= 0 ? zoom : Math.min(zoom, column / width);
};

/** A page that keeps escaping its frame, such as one that navigates as it loads, stops reloading. */
const MAX_ESCAPE_RELOADS = 3;

export function SizedInlineCanvasFrame({
  heightKey,
  doc,
  children,
  title,
  width,
  raw,
  frameRef,
  onRestart,
  onResume,
  suspendDisabled,
  mayHaveUnsavedWork,
}: {
  heightKey: string;
  doc?: string;
  /** Status to show in place of the page while it is loading. */
  children?: ReactNode;
  title: string;
  width?: number;
  raw: boolean;
  /** The page's host, which reads its other messages, follows this frame. */
  frameRef?: RefObject<HTMLIFrameElement | null>;
  /** The page escaped and starts again; its host builds it again from what it saved since. */
  onRestart?: () => void;
  onResume?: () => void;
  suspendDisabled?: boolean;
  mayHaveUnsavedWork?: () => boolean;
}) {
  const { t } = useTranslation();
  const [pageZoom] = useSetting(settingsAtom, 'pageZoom');
  const zoom = pageZoom / PAGE_ZOOM_DEFAULT;
  const box = useRef<HTMLDivElement>(null);
  const ownFrame = useRef<HTMLIFrameElement>(null);
  const frame = frameRef ?? ownFrame;
  const [reported, setReported] = useState(() => getInlineCanvasHeight(heightKey));
  const [column, setColumn] = useState(0);
  const [reloads, setReloads] = useState(0);
  const restart = useRef(onRestart);
  restart.current = onRestart;
  const loaded = useRef(new WeakSet<HTMLIFrameElement>());
  const handleLoad = useCallback(() => {
    const el = frame.current;
    if (!el) return;
    if (!loaded.current.has(el)) {
      loaded.current.add(el);
      return;
    }
    setReloads((count) => count + 1);
    restart.current?.();
  }, [frame]);
  const { generation, ...frameProps } = useCanvasFrame(doc ?? '', frame, handleLoad);
  // Load-based wrapper-escape detection applies only to the desktop `/canvas-frame.html` path;
  // on web/phone a `srcDoc` update on the same iframe fires `load` again and is not an escape.
  const iframeProps = 'src' in frameProps ? frameProps : { srcDoc: frameProps.srcDoc };
  const ready = doc !== undefined;
  useEffect(() => {
    if (!ready) return undefined;
    // Size and escapes only; a page's host, when it has one, reads the rest.
    const receive = (event: MessageEvent) => {
      if (
        event.source === frame.current?.contentWindow &&
        event.origin === 'null' &&
        event.data?.type === CANVAS_ESCAPE_MESSAGE
      ) {
        // The page tried to load something else, such as a link it was clicked on: start it again.
        setReloads((count) => count + 1);
        restart.current?.();
        return;
      }
      const size = readCanvasSize(event, canvasFrameWindow(frame.current));
      if (size === undefined) return;
      const height = clampInlineCanvasHeight(size);
      rememberInlineCanvasHeight(heightKey, height);
      setReported(height);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [frame, heightKey, ready]);
  // A website preview (raw, or with its own width) is laid out in a browser window of a fixed height,
  // 16:10 of its width, so its viewport never depends on its content; the box shows as much of the
  // window as the page fills and the rest scrolls inside it. A themed page's frame fits its content.
  const preview = raw || width !== undefined;
  const stopped = reloads > MAX_ESCAPE_RELOADS;
  const [offscreen, setOffscreen] = useState(false);
  const [suspended, setSuspended] = useState(false);
  useEffect(() => {
    const element = box.current;
    if (stopped || !element || typeof IntersectionObserver === 'undefined') return undefined;
    let root = element.parentElement;
    while (root && !/^(auto|scroll|overlay)$/.test(getComputedStyle(root).overflowY)) {
      root = root.parentElement;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) setOffscreen(!entry.isIntersecting);
      },
      { root, rootMargin: '1200px 0px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [stopped]);
  useLayoutEffect(() => {
    if (!offscreen || suspendDisabled) {
      if (suspended) {
        onResume?.();
        setSuspended(false);
      }
      return undefined;
    }
    if (suspended || stopped || !ready || reported === undefined) return undefined;
    const suspend = () => {
      if (
        frame.current === document.activeElement ||
        document.fullscreenElement ||
        mayHaveUnsavedWork?.()
      )
        return;
      setSuspended(true);
    };
    suspend();
    // If the frame was in use when it crossed the IO boundary, reconsider once it isn't.
    document.addEventListener('focusin', suspend);
    document.addEventListener('fullscreenchange', suspend);
    return () => {
      document.removeEventListener('focusin', suspend);
      document.removeEventListener('fullscreenchange', suspend);
    };
  }, [
    frame,
    mayHaveUnsavedWork,
    offscreen,
    onResume,
    ready,
    reported,
    stopped,
    suspendDisabled,
    suspended,
  ]);
  useLayoutEffect(() => {
    const element = box.current;
    if (!preview || stopped || !element) return undefined;
    setColumn(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setColumn(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [preview, stopped]);
  if (stopped)
    return (
      <Box direction="Column" alignItems="Start" gap="100">
        <Text size="T300" role="alert">
          {t('mindroomUi.canvas.escaped')}
        </Text>
        <Button
          size="300"
          variant="Secondary"
          fill="Soft"
          radii="300"
          onClick={() => setReloads(0)}
        >
          <Text size="B300">{t('mindroomUi.canvas.reload')}</Text>
        </Button>
      </Box>
    );
  // A page with its own viewport width renders at that width and shrinks to the column, so a
  // desktop layout keeps its desktop breakpoint; the frame's box takes the scaled height.
  const scale = inlineCanvasScale(column, width, zoom);
  const logicalWidth = width ?? (column > 0 ? column / zoom : 0);
  const limit = inlineCanvasWindowHeight(logicalWidth);
  const frameHeight = preview ? limit : (reported ?? 160);
  const shown = preview ? Math.min(reported ?? limit, limit) : frameHeight;
  return (
    // A preview is placed, not read: it starts at the left edge in every language, so its scale's
    // origin and its overflow stay on the same side.
    <div
      ref={box}
      dir={ready ? 'ltr' : undefined}
      style={
        ready || reported !== undefined ? { height: shown * scale, overflow: 'hidden' } : undefined
      }
    >
      {ready && !suspended ? (
        <iframe
          key={`${reloads}:${generation}`}
          ref={frame}
          title={title}
          {...iframeProps}
          sandbox={CANVAS_WRAPPER_SANDBOX}
          allow={CANVAS_PERMISSIONS}
          referrerPolicy="no-referrer"
          style={{
            width: width === undefined ? (zoom === 1 ? '100%' : `${100 / zoom}%`) : width,
            height: frameHeight,
            display: 'block',
            border: 0,
            // A raw page is a page in a browser: its canvas is white until its own CSS says otherwise.
            background: raw ? '#fff' : undefined,
            colorScheme: raw ? RAW_COLOR_SCHEME : undefined,
            transform: scale === 1 ? undefined : `scale(${scale})`,
            // eslint-disable-next-line no-restricted-syntax -- the box above is dir=ltr on purpose.
            transformOrigin: 'top left',
          }}
        />
      ) : (
        children
      )}
    </div>
  );
}
