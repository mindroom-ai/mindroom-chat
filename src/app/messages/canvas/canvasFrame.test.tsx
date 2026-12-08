// @vitest-environment jsdom
import { Activity, act, startTransition, Suspense, useLayoutEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readMediaMemory } from '../../diagnostics/mediaMemory';
import type { DesktopBridge } from '../../lib/desktopBridge';
import { CANVAS_MEDIA_MESSAGE } from './canvasDocument';
import { CANVAS_FRAME_READY, useCanvasFrame } from './canvasFrame';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const setDesktop = (enabled: boolean): void => {
  if (!enabled) {
    Reflect.deleteProperty(window, 'mindroomDesktop');
    return;
  }
  const bridge: DesktopBridge = {
    onShellEvent: () => () => undefined,
    startSignIn: async () => ({ ok: true, value: '' }),
    openSignIn: async () => ({ ok: true, value: undefined }),
    showMainWindow: async () => ({ ok: true, value: undefined }),
    setBadge: () => undefined,
    isWindowFocused: () => true,
    screenShare: false,
    appUrl: {
      addListener: async () => ({ remove: () => undefined }),
      getLaunchUrl: async () => undefined,
    },
  };
  Object.defineProperty(window, 'mindroomDesktop', { configurable: true, value: bridge });
};

const stubFrameWindow = (frame: HTMLIFrameElement, inner?: Window) => {
  const win = frame.contentWindow!;
  const postMessage = vi.fn();
  win.postMessage = postMessage;
  if (inner) Object.defineProperty(win, 'frames', { configurable: true, value: [inner] });
  return { win, postMessage };
};

const sendReady = (source: Window | null, origin = 'null', data: unknown = CANVAS_FRAME_READY) => {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { source, origin, data }));
  });
};

const reportMedia = (
  source: Window,
  canvases = 2,
  origin = 'null',
  canvasPixels = canvases * 512 * 512
) => {
  window.dispatchEvent(
    new MessageEvent('message', {
      source,
      origin,
      data: {
        type: CANVAS_MEDIA_MESSAGE,
        version: 1,
        canvases,
        canvasPixels,
      },
    })
  );
};

describe('useCanvasFrame', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setDesktop(false);
  });

  const renderHarness = (props: { doc: string; onLoad: () => void; extraKey?: number }) => {
    let latestResult: ReturnType<typeof useCanvasFrame> | undefined;
    function Harness({
      doc,
      onLoad,
      extraKey = 0,
    }: {
      doc: string;
      onLoad: () => void;
      extraKey?: number;
    }) {
      const ref = useRef<HTMLIFrameElement>(null);
      const result = useCanvasFrame(doc, ref, onLoad);
      latestResult = result;
      const { generation, ...frameProps } = result;
      return (
        <iframe
          key={`${extraKey}:${generation}`}
          data-canvas-frame=""
          ref={ref}
          title="Canvas"
          {...frameProps}
        />
      );
    }
    const render = (next = props, mode: 'visible' | 'hidden' = 'visible') => {
      act(() =>
        root.render(
          <Activity mode={mode}>
            <Harness {...next} />
          </Activity>
        )
      );
    };
    render(props);
    return {
      render,
      result: () => latestResult!,
      frame: () => container.querySelector('iframe')!,
    };
  };

  it('returns srcDoc, the original onLoad, and generation 0 outside the desktop app', () => {
    const onLoad = vi.fn();
    const harness = renderHarness({ doc: '<p>v1</p>', onLoad });

    expect(harness.result()).toEqual({ srcDoc: '<p>v1</p>', onLoad, generation: 0 });
    const first = harness.frame();
    expect(first.getAttribute('srcdoc')).toBe('<p>v1</p>');
    expect(first.getAttribute('src')).toBeNull();

    const { win, postMessage } = stubFrameWindow(first);
    sendReady(win);
    expect(postMessage).not.toHaveBeenCalled();

    act(() => {
      first.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(1);

    harness.render({ doc: '<p>v2</p>', onLoad });
    expect(harness.result()).toEqual({ srcDoc: '<p>v2</p>', onLoad, generation: 0 });
    expect(harness.frame()).toBe(first);
  });

  it.each(['srcDoc', 'desktop'])('updates and clears canvas memory in %s frames', (mode) => {
    setDesktop(mode === 'desktop');
    const onLoad = vi.fn();
    const harness = renderHarness({ doc: '<p>v1</p>', onLoad });
    const frame = harness.frame();
    const inner = {} as Window;
    const { win } = stubFrameWindow(frame, inner);
    const unrelated = container.appendChild(document.createElement('iframe'));
    const unrelatedInner = {} as Window;
    stubFrameWindow(unrelated, unrelatedInner);

    reportMedia(win);
    reportMedia(inner, 2, 'https://example.org');
    reportMedia(unrelatedInner);
    expect(readMediaMemory()).toMatchObject({ canvases: 0, canvas_mb: 0 });
    reportMedia(inner);
    expect(readMediaMemory()).toMatchObject({ canvases: 2, canvas_mb: 2 });
    reportMedia(inner, 1);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 1 });

    harness.render({ doc: '<p>v2</p>', onLoad });
    const current = harness.frame();
    // A srcDoc navigation replaces the wrapper's inner frame, even when its element stays mounted.
    const currentInner = {} as Window;
    stubFrameWindow(current, currentInner);
    if (current !== frame) container.append(frame);
    reportMedia(inner);
    expect(readMediaMemory()).toMatchObject({ canvases: 0, canvas_mb: 0 });
    if (current !== frame) frame.remove();
    reportMedia(currentInner);
    expect(readMediaMemory()).toMatchObject({ canvases: 2, canvas_mb: 2 });

    act(() => root.render(null));
    container.append(current);
    expect(readMediaMemory()).toMatchObject({ canvases: 0, canvas_mb: 0 });
  });

  it('counts a backing size change reported while an Activity is hidden', () => {
    const props = { doc: '<p>Canvas</p>', onLoad: vi.fn() };
    const harness = renderHarness(props);
    const frame = harness.frame();
    const inner = {} as Window;
    stubFrameWindow(frame, inner);
    reportMedia(inner, 1);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 1 });

    harness.render(props, 'hidden');
    expect(frame.style.display).toBe('none');
    reportMedia(inner, 1, 'null', 512 * 1024);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 2 });

    harness.render(props);
    expect(harness.frame()).toBe(frame);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 2 });
  });

  it('does not count a frame reinserted after unmounting a hidden Activity', () => {
    const props = { doc: '<p>Canvas</p>', onLoad: vi.fn() };
    const harness = renderHarness(props);
    const frame = harness.frame();
    const inner = {} as Window;
    const { win } = stubFrameWindow(frame, inner);
    reportMedia(inner, 1);

    harness.render(props, 'hidden');
    expect(frame.isConnected).toBe(true);
    expect(frame.style.display).toBe('none');
    act(() => root.render(null));
    expect(frame.isConnected).toBe(false);

    // Reinsert before sampling so a disconnected-frame sweep cannot hide a stale report.
    container.append(frame);
    expect(frame.contentWindow).not.toBe(win);
    expect(readMediaMemory()).toMatchObject({ canvases: 0, canvas_mb: 0 });
  });

  it('keeps canvas memory when effects reconnect without replacing the iframe', async () => {
    const gate = new Promise<never>(() => {});
    function Scene({ block }: { block: boolean }) {
      const ref = useRef<HTMLIFrameElement>(null);
      const { generation, ...frameProps } = useCanvasFrame('<p>same</p>', ref, () => undefined);
      if (block) throw gate;
      return (
        <iframe key={generation} data-canvas-frame="" ref={ref} title="Canvas" {...frameProps} />
      );
    }
    const render = (block: boolean) =>
      act(async () => {
        root.render(
          <Suspense fallback={<p>Loading</p>}>
            <Scene block={block} />
          </Suspense>
        );
      });
    await render(false);
    const frame = container.querySelector('iframe')!;
    const inner = {} as Window;
    stubFrameWindow(frame, inner);
    reportMedia(inner, 1);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 1 });

    // Suspense disconnects the layout effects without removing the iframe.
    await render(true);
    expect(container.textContent).toBe('Loading');
    await render(false);
    expect(container.textContent).toBe('');
    expect(container.querySelector('iframe')).toBe(frame);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 1 });
  });

  it('uses /canvas-frame.html in the desktop app, posts once after opaque ready, and counts loads per frame', () => {
    setDesktop(true);
    const onLoad = vi.fn();
    const harness = renderHarness({ doc: '<p>hello</p>', onLoad });

    const res = harness.result();
    expect(res.generation).toBe(0);
    expect('src' in res ? res.src : undefined).toBe('/canvas-frame.html');
    const first = harness.frame();
    expect(first.getAttribute('src')).toBe('/canvas-frame.html');
    expect(first.getAttribute('srcdoc')).toBeNull();

    const { win, postMessage } = stubFrameWindow(first);
    const otherWin = { postMessage: vi.fn() } as unknown as Window;

    // Wrong source, wrong origin, wrong payload are ignored.
    sendReady(otherWin, 'null');
    sendReady(win, 'capacitor://localhost');
    sendReady(win, 'https://example.org');
    sendReady(win, 'null', 'not-ready');
    expect(postMessage).not.toHaveBeenCalled();
    expect(otherWin.postMessage).not.toHaveBeenCalled();

    // Valid ready from own frame with opaque origin posts doc once.
    sendReady(win, 'null');
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith('<p>hello</p>', '*');

    // A second ready from the same window gets nothing.
    sendReady(win, 'null');
    expect(postMessage).toHaveBeenCalledTimes(1);

    // Two loads reach the host as one; a third reaches the host as a second.
    act(() => {
      first.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(0);
    act(() => {
      first.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(1);
    act(() => {
      first.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(2);
  });

  it('raises generation on a changed doc, posts to the new frame, and never to the old', () => {
    setDesktop(true);
    const onLoad = vi.fn();
    const harness = renderHarness({ doc: '<p>doc-1</p>', onLoad });
    const first = harness.frame();
    const firstWin = stubFrameWindow(first);

    harness.render({ doc: '<p>doc-2</p>', onLoad });
    expect(harness.result().generation).toBe(1);
    const second = harness.frame();
    expect(second).not.toBe(first);
    const secondWin = stubFrameWindow(second);

    // Late ready from the old frame never receives anything.
    sendReady(firstWin.win, 'null');
    expect(firstWin.postMessage).not.toHaveBeenCalled();

    // Ready from the new frame receives the new document.
    sendReady(secondWin.win, 'null');
    expect(secondWin.postMessage).toHaveBeenCalledTimes(1);
    expect(secondWin.postMessage).toHaveBeenCalledWith('<p>doc-2</p>', '*');

    // First load on the new frame is swallowed, second forwarded.
    act(() => {
      second.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(0);
    act(() => {
      second.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(1);
  });

  it('re-handshakes and swallows the first load again when remounted with the same doc', () => {
    setDesktop(true);
    const onLoad = vi.fn();
    const harness = renderHarness({ doc: '<p>same</p>', onLoad, extraKey: 0 });
    const first = harness.frame();
    const firstWin = stubFrameWindow(first);

    sendReady(firstWin.win, 'null');
    expect(firstWin.postMessage).toHaveBeenCalledTimes(1);
    act(() => {
      first.dispatchEvent(new Event('load'));
      first.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(1);

    // Remount iframe with the exact same doc (e.g., escape reload).
    harness.render({ doc: '<p>same</p>', onLoad, extraKey: 1 });
    expect(harness.result().generation).toBe(0);
    const second = harness.frame();
    expect(second).not.toBe(first);
    const secondWin = stubFrameWindow(second);

    sendReady(secondWin.win, 'null');
    expect(secondWin.postMessage).toHaveBeenCalledTimes(1);
    expect(secondWin.postMessage).toHaveBeenCalledWith('<p>same</p>', '*');

    act(() => {
      second.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(1);
    act(() => {
      second.dispatchEvent(new Event('load'));
    });
    expect(onLoad).toHaveBeenCalledTimes(2);
  });

  it('keeps serving the committed doc when a transition to a new doc suspends', async () => {
    setDesktop(true);
    let release: (() => void) | undefined;
    let suspended = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    function Blocker({ block }: { block: boolean }) {
      if (block && !suspended) throw gate;
      return null;
    }
    function Scene({ doc, block }: { doc: string; block: boolean }) {
      const ref = useRef<HTMLIFrameElement>(null);
      const { generation, ...frameProps } = useCanvasFrame(doc, ref, () => undefined);
      return (
        <>
          <iframe key={generation} ref={ref} title="Canvas" {...frameProps} />
          <Blocker block={block} />
        </>
      );
    }

    act(() => {
      root.render(
        <Suspense fallback={null}>
          <Scene doc="<p>doc-A</p>" block={false} />
        </Suspense>
      );
    });
    const first = container.querySelector('iframe')!;
    const firstWin = stubFrameWindow(first);

    // Start a transition to doc-B that suspends before commit.
    act(() => {
      startTransition(() => {
        root.render(
          <Suspense fallback={null}>
            <Scene doc="<p>doc-B</p>" block={true} />
          </Suspense>
        );
      });
    });
    expect(container.querySelector('iframe')).toBe(first);

    // A's still-mounted iframe sends ready while B is pending: it must receive doc-A, not doc-B.
    sendReady(firstWin.win, 'null');
    expect(firstWin.postMessage).toHaveBeenCalledTimes(1);
    expect(firstWin.postMessage).toHaveBeenCalledWith('<p>doc-A</p>', '*');

    // Once the transition resolves and commits, a new iframe mounts and gets doc-B.
    suspended = true;
    await act(async () => {
      release?.();
      await gate;
    });
    const second = container.querySelector('iframe')!;
    expect(second).not.toBe(first);
    const secondWin = stubFrameWindow(second);
    sendReady(secondWin.win, 'null');
    expect(secondWin.postMessage).toHaveBeenCalledTimes(1);
    expect(secondWin.postMessage).toHaveBeenCalledWith('<p>doc-B</p>', '*');
  });

  it('installs the message listener in layout phase so an immediate ready after mount is answered', () => {
    setDesktop(true);
    let immediatePost: ReturnType<typeof vi.fn> | undefined;
    function EarlyReady() {
      const ref = useRef<HTMLIFrameElement>(null);
      const { generation, ...frameProps } = useCanvasFrame('<p>fast</p>', ref, () => undefined);
      useLayoutEffect(() => {
        const el = ref.current!;
        const { win, postMessage } = stubFrameWindow(el);
        immediatePost = postMessage;
        // Dispatch ready synchronously in layout phase, before passive useEffect runs.
        window.dispatchEvent(
          new MessageEvent('message', {
            source: win,
            origin: 'null',
            data: CANVAS_FRAME_READY,
          })
        );
      }, []);
      return <iframe key={generation} ref={ref} title="Canvas" {...frameProps} />;
    }

    act(() => {
      root.render(<EarlyReady />);
    });
    expect(immediatePost).toHaveBeenCalledTimes(1);
    expect(immediatePost).toHaveBeenCalledWith('<p>fast</p>', '*');
  });
});
