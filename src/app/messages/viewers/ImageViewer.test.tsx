// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWIPE_PRIORITY } from '../../navigation/interactiveSwipe';
import { ImageViewer } from './ImageViewer';

// Exercise the real Quiet Glass menu and its ARIA roles, not the global folds doubles.
vi.unmock('../../ui/glass/GlassPrimitives');

const downloadMedia = vi.hoisted(() => vi.fn(async (_src: string) => new Blob(['picture'])));
vi.mock('../../matrix/matrix', () => ({ downloadMedia }));
const saveFile = vi.hoisted(() => vi.fn(async (_blob?: Blob, _fileName?: string) => true));
vi.mock('../../native/nativeFileSave', () => ({ saveFile }));
const edgeSwipe = vi.hoisted(() => ({
  last: undefined as
    | {
        enabled?: boolean;
        priority?: number;
        onSwipe: () => void;
        within?: { current: Element | null };
        begin?: unknown;
      }
    | undefined,
}));
vi.mock('../../navigation/useEdgeSwipe', () => ({
  EDGE_START_MAX_X: 28,
  useEdgeSwipe: (options: NonNullable<typeof edgeSwipe.last>) => {
    edgeSwipe.last = options;
  },
}));

// jsdom has no pointer events.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;

  readonly pointerType: string;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? '';
  }
}

beforeEach(() => vi.stubGlobal('PointerEvent', TestPointerEvent));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const imageArea = () => screen.getByRole('img').parentElement!;

const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
const zoomIn = (steps: number) => {
  const row = screen.getByRole('menuitem', { name: 'Zoom In' });
  for (let i = 0; i < steps; i += 1) fireEvent.click(row);
};

it.each([
  [undefined, '500%', true],
  [16, '1600%', false],
] as const)('keeps Close and zoom controls and respects maxZoom=%s', (maxZoom, zoom, download) => {
  const requestClose = vi.fn();
  render(
    <ImageViewer
      src="data:image/svg+xml;base64,PHN2Zy8+"
      alt="Diagram"
      requestClose={requestClose}
      maxZoom={maxZoom}
      allowDownload={download ? undefined : false}
    />
  );
  const downloadButton = screen.queryByRole('button', { name: 'Download' });
  expect(!!downloadButton).toBe(download);
  openMenu();
  expect(screen.getByRole('menuitem', { name: 'Zoom Out' })).toBeTruthy();
  zoomIn(80);
  expect(screen.getByRole('menuitem', { name: `Fit image (${zoom})` })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(requestClose).toHaveBeenCalledOnce();
});

it('dismisses More without stealing focus when focus moves out to the picture', () => {
  render(<ImageViewer src="blob:a" alt="a.png" requestClose={vi.fn()} />);
  openMenu();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Zoom In' }), { key: 'End' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Fit image (100%)' }));

  // JSDOM does not perform the default Tab action.
  const controls = imageArea();
  act(() => controls.focus());
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(controls);
  fireEvent.click(controls);
  expect(controls.getAttribute('aria-pressed')).toBe('false');
});

it('handles ctrl-wheel in the lower gutter, anchored to the inset stage', () => {
  render(<ImageViewer src="blob:a" alt="a.png" requestClose={vi.fn()} />);
  const image = screen.getByRole('img');
  const stage = imageArea().parentElement!.parentElement!;
  const gestureArea = stage.parentElement!;
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 60, 540, 460));
  vi.spyOn(gestureArea, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 600));
  vi.spyOn(image, 'offsetWidth', 'get').mockReturnValue(400);
  vi.spyOn(image, 'offsetHeight', 'get').mockReturnValue(400);

  const wheel = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    deltaY: -100,
    clientX: 400,
    clientY: 580,
  });
  fireEvent(gestureArea, wheel);
  expect(wheel.defaultPrevented).toBe(true);
  expect(image.style.transform).toBe('translate(-10px, -40px) scale(1.2)');
});

it('zooms on a native second mouse click after the first click has already toggled chrome', async () => {
  vi.useFakeTimers();
  render(<ImageViewer src="blob:a" alt="a.png" requestClose={vi.fn()} />);
  const image = screen.getByRole('img');
  const controls = imageArea();
  const click = (detail: number) => {
    const at = { clientX: 300, clientY: 200 };
    const pointer = { ...at, pointerId: 1, pointerType: 'mouse', button: 0 };
    fireEvent.pointerDown(image, pointer);
    fireEvent.pointerUp(image, pointer);
    fireEvent.click(image, { ...at, detail });
  };

  expect(controls.getAttribute('aria-pressed')).toBe('true');
  click(1);
  await act(async () => {
    vi.advanceTimersByTime(400);
  });
  expect(controls.getAttribute('aria-pressed')).toBe('false');

  click(2);
  await act(async () => {
    vi.advanceTimersByTime(400);
  });
  expect(image.style.transform).toContain('scale(2)');
  expect(controls.getAttribute('aria-pressed')).toBe('true');
});

/** A one-finger drag over the image area, from x `fromX` (300) to `toX`. */
const swipe = (toX: number, toY = 200, fromX = 300, pointerType = 'touch') => {
  const area = imageArea();
  const pointer = { pointerId: 1, pointerType, button: 0 };
  fireEvent.pointerDown(area, { ...pointer, clientX: fromX, clientY: 200 });
  fireEvent.pointerMove(area, {
    ...pointer,
    clientX: (fromX + toX) / 2,
    clientY: (200 + toY) / 2,
  });
  fireEvent.pointerUp(area, { ...pointer, clientX: toX, clientY: toY });
};

it('restores hidden controls on a blank tap after panning the zoomed picture out of view', () => {
  const requestClose = vi.fn();
  render(<ImageViewer src="blob:a" alt="a.png" requestClose={requestClose} />);
  openMenu();
  zoomIn(5);
  const controls = imageArea();
  fireEvent.click(controls); // Keyboard activation hides chrome and dismisses More on focus.
  expect(controls.getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('menu')).toBeNull();
  swipe(2300, 220, 300, 'mouse');
  expect(screen.getByRole('img').style.transform).toBe('translate(1000px, 10px) scale(2)');

  const blank = controls.parentElement!.parentElement!;
  const tapBlank = () => {
    const pointer = { pointerId: 1, pointerType: 'mouse', button: 0 };
    fireEvent.pointerDown(blank, pointer);
    fireEvent.pointerUp(blank, pointer);
    fireEvent.click(blank, { detail: 1 });
  };
  tapBlank();
  expect(requestClose).not.toHaveBeenCalled();
  expect(controls.getAttribute('aria-pressed')).toBe('true');
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Fit image (200%)' }));
  expect(screen.getByRole('img').style.transform).toContain('scale(1)');

  fireEvent.click(controls);
  tapBlank();
  expect(requestClose).toHaveBeenCalledOnce();
});

it.each(['loading', 'retry'])('drops pinch and ignores zoom without a picture (%s)', (state) => {
  const props = {
    alt: 'a.png',
    requestClose: vi.fn(),
    position: { index: 0, count: 2 },
    onStep: vi.fn(),
  };
  const { rerender } = render(<ImageViewer {...props} src="blob:a" />);
  const stage = imageArea().parentElement!.parentElement!;
  const surface = stage.parentElement!;
  const touch = (x: number) => ({ clientX: x, clientY: 150 });
  fireEvent.touchStart(stage, { touches: [touch(100), touch(150)] });
  fireEvent.touchMove(stage, { touches: [touch(100), touch(200)] });
  expect(screen.getByRole('img').style.transform).toContain('scale(2)');

  // The old pinch never gets a touchend once its picture goes away.
  rerender(<ImageViewer {...props} onRetry={state === 'retry' ? vi.fn() : undefined} />);
  const wheel = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    deltaY: -100,
  });
  fireEvent(surface, wheel);
  expect(wheel.defaultPrevented).toBe(true);
  openMenu();
  expect(screen.getByRole('menuitem', { name: 'Fit image (100%)' }).hasAttribute('disabled')).toBe(
    true
  );
  openMenu();

  rerender(<ImageViewer {...props} src="blob:b" />);
  expect(screen.getByRole('img').style.transform).toContain('scale(1)');
  swipe(200);
  expect(props.onStep).toHaveBeenCalledWith(1);
});

describe('ImageViewer paging', () => {
  it.each([
    ['no position', undefined],
    ['a single picture', { index: 0, count: 1 }],
  ])('shows no counter or arrows for %s', (_label, position) => {
    render(
      <ImageViewer
        src="blob:a"
        alt="a.png"
        requestClose={vi.fn()}
        position={position}
        onStep={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: 'Previous image' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next image' })).toBeNull();
    expect(screen.queryByText('1 / 1')).toBeNull();
  });

  it('shows where the picture sits and steps with its arrows, which stay focusable at the ends', () => {
    const onStep = vi.fn();
    render(
      <ImageViewer
        src="blob:a"
        alt="a.png"
        requestClose={vi.fn()}
        position={{ index: 0, count: 5 }}
        onStep={onStep}
      />
    );
    expect(screen.getByRole('status').textContent).toBe('1 / 5 · a.png');

    const previous = screen.getByRole('button', { name: 'Previous image' });
    expect(previous.getAttribute('aria-disabled')).toBe('true');
    expect(previous.hasAttribute('disabled')).toBe(false);
    fireEvent.click(previous);
    expect(onStep).not.toHaveBeenCalled();

    const next = screen.getByRole('button', { name: 'Next image' });
    expect(next.getAttribute('aria-disabled')).toBe('false');
    fireEvent.click(next);
    expect(onStep).toHaveBeenCalledWith(1);
  });

  it('steps with the arrow keys without modifiers, and keeps them from the page', () => {
    const onStep = vi.fn();
    render(
      <ImageViewer
        src="blob:b"
        alt="b.png"
        requestClose={vi.fn()}
        position={{ index: 1, count: 3 }}
        onStep={onStep}
      />
    );
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      cancelable: true,
      bubbles: true,
    });
    window.dispatchEvent(right);
    expect(onStep).toHaveBeenLastCalledWith(1);
    expect(right.defaultPrevented).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }));
    expect(onStep).toHaveBeenLastCalledWith(-1);

    onStep.mockClear();
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true, [modifier]: true })
      );
    }
    expect(onStep).not.toHaveBeenCalled();
  });

  // A picture may have arrived past the end it knows of: its owner stops at the real ends.
  it('asks its owner for a key step past the end it knows of', () => {
    const onStep = vi.fn();
    render(
      <ImageViewer
        src="blob:c"
        alt="c.png"
        requestClose={vi.fn()}
        position={{ index: 2, count: 3 }}
        onStep={onStep}
      />
    );
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
    expect(onStep).toHaveBeenCalledWith(1);
  });

  describe('arrow keys aimed elsewhere', () => {
    const keyFrom = (target: Element) => {
      const event = new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        cancelable: true,
        bubbles: true,
      });
      target.dispatchEvent(event);
      return event;
    };
    const mount = (onStep: () => void) =>
      render(
        <>
          <button type="button">timeline picture</button>
          <input aria-label="composer" />
          <textarea aria-label="notes" />
          <select aria-label="choice" />
          <div contentEditable aria-label="editor" />
          <div role="dialog" aria-label="Settings">
            <button type="button">setting</button>
          </div>
          <div role="dialog" aria-label="viewer">
            <ImageViewer
              src="blob:b"
              alt="b.png"
              requestClose={vi.fn()}
              position={{ index: 1, count: 3 }}
              onStep={onStep}
            />
          </div>
        </>
      );

    it('leaves keys typed into an editable field alone', () => {
      const onStep = vi.fn();
      mount(onStep);
      for (const name of ['composer', 'notes', 'choice', 'editor']) {
        expect(keyFrom(screen.getByLabelText(name)).defaultPrevented).toBe(false);
      }
      expect(onStep).not.toHaveBeenCalled();
    });

    it('leaves keys inside another dialog alone', () => {
      const onStep = vi.fn();
      mount(onStep);
      expect(keyFrom(screen.getByRole('button', { name: 'setting' })).defaultPrevented).toBe(false);
      expect(onStep).not.toHaveBeenCalled();
    });

    it('steps from the timeline picture focus stayed on, and from inside its own dialog', () => {
      const onStep = vi.fn();
      mount(onStep);
      expect(
        keyFrom(screen.getByRole('button', { name: 'timeline picture' })).defaultPrevented
      ).toBe(true);
      keyFrom(screen.getByRole('button', { name: 'Next image' }));
      expect(onStep).toHaveBeenCalledTimes(2);
    });

    it('stops listening once closed', () => {
      const onStep = vi.fn();
      const { unmount } = mount(onStep);
      unmount();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
      expect(onStep).not.toHaveBeenCalled();
    });
  });

  it('reports a picture it cannot decode, and starts over with the next source', () => {
    const onImageError = vi.fn();
    const { rerender } = render(
      <ImageViewer src="blob:a" alt="a.png" requestClose={vi.fn()} onImageError={onImageError} />
    );
    fireEvent.error(screen.getByRole('img'));
    expect(onImageError).toHaveBeenCalledOnce();
    rerender(
      <ImageViewer src="blob:b" alt="a.png" requestClose={vi.fn()} onImageError={onImageError} />
    );
    expect(screen.getByRole('img').getAttribute('src')).toBe('blob:b');
  });

  it('steps on a horizontal swipe at fit, and pans instead once zoomed', () => {
    const onStep = vi.fn();
    render(
      <ImageViewer
        src="blob:b"
        alt="b.png"
        requestClose={vi.fn()}
        position={{ index: 1, count: 3 }}
        onStep={onStep}
      />
    );
    swipe(200);
    expect(onStep).toHaveBeenLastCalledWith(1);
    swipe(400);
    expect(onStep).toHaveBeenLastCalledWith(-1);

    onStep.mockClear();
    // Too short, and more vertical than horizontal.
    swipe(250);
    swipe(200, 400);
    expect(onStep).not.toHaveBeenCalled();

    openMenu();
    zoomIn(5);
    swipe(200);
    expect(onStep).not.toHaveBeenCalled();
  });

  it('does not step on a pinch', () => {
    const onStep = vi.fn();
    render(
      <ImageViewer
        src="blob:b"
        alt="b.png"
        requestClose={vi.fn()}
        position={{ index: 1, count: 3 }}
        onStep={onStep}
      />
    );
    const area = imageArea();
    const touch = { pointerType: 'touch', button: 0 };
    fireEvent.pointerDown(area, { ...touch, pointerId: 1, clientX: 300, clientY: 200 });
    fireEvent.pointerDown(area, { ...touch, pointerId: 2, clientX: 320, clientY: 200 });
    fireEvent.pointerUp(area, { ...touch, pointerId: 2, clientX: 400, clientY: 200 });
    fireEvent.pointerUp(area, { ...touch, pointerId: 1, clientX: 100, clientY: 200 });
    expect(onStep).not.toHaveBeenCalled();
  });

  it('keeps where a zoomed picture was dragged to when a pinch zooms it further', () => {
    render(<ImageViewer src="blob:b" alt="b.png" requestClose={vi.fn()} />);
    const area = imageArea();
    const image = screen.getByRole('img');
    openMenu();
    zoomIn(5);
    const pointer = { pointerId: 1, pointerType: 'touch', button: 0 };
    fireEvent.pointerDown(area, { ...pointer, clientX: 300, clientY: 200 });
    fireEvent.pointerMove(area, { ...pointer, clientX: 340, clientY: 230 });
    fireEvent.pointerUp(area, { ...pointer, clientX: 340, clientY: 230 });
    expect(image.style.transform).toBe('translate(40px, 30px) scale(2)');

    // Two fingers spread from 100 px to 150 px apart around the same midpoint.
    const pinch = (type: string, firstX: number, secondX: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', {
        value: [firstX, secondX].map((clientX) => ({ clientX, clientY: 200 })),
      });
      act(() => {
        area.dispatchEvent(event);
      });
    };
    pinch('touchstart', 100, 200);
    pinch('touchmove', 75, 225);
    expect(image.style.transform).toBe('translate(40px, 30px) scale(3)');
  });

  it('goes back to fit when the picture changes', () => {
    const props = {
      alt: 'a.png',
      requestClose: vi.fn(),
      position: { index: 0, count: 2 },
      onStep: vi.fn(),
    };
    const { rerender } = render(<ImageViewer {...props} src="blob:a" />);
    const status = screen.getByRole('status');
    openMenu();
    zoomIn(5);
    expect(screen.getByRole('menuitem', { name: 'Fit image (200%)' })).toBeTruthy();
    expect(screen.getByRole('status')).toBe(status);

    rerender(<ImageViewer {...props} src="blob:b" position={{ index: 1, count: 2 }} />);
    expect(screen.getByRole('menuitem', { name: 'Fit image (100%)' })).toBeTruthy();
  });
});

describe('ImageViewer left-edge close', () => {
  const area = { current: document.createElement('div') };
  const mount = (edgeSwipeArea: typeof area | undefined, onStep = vi.fn()) => {
    const requestClose = vi.fn();
    render(
      <ImageViewer
        src="blob:b"
        alt="b.png"
        requestClose={requestClose}
        position={{ index: 1, count: 3 }}
        onStep={onStep}
        edgeSwipeArea={edgeSwipeArea}
      />
    );
    return { requestClose, onStep };
  };

  beforeEach(() => {
    edgeSwipe.last = undefined;
  });

  it('closes with a swipe from the left edge of the area it is given, at fit', () => {
    const { requestClose } = mount(area);
    expect(edgeSwipe.last?.enabled).toBe(true);
    expect(edgeSwipe.last?.priority).toBe(SWIPE_PRIORITY.OVERLAY);
    expect(edgeSwipe.last?.within).toBe(area);
    expect(typeof edgeSwipe.last?.begin).toBe('function');
    act(() => edgeSwipe.last?.onSwipe());
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('pans rather than closes while zoomed in', () => {
    mount(area);
    openMenu();
    zoomIn(5);
    expect(edgeSwipe.last?.enabled).toBe(false);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fit image (200%)' }));
    expect(edgeSwipe.last?.enabled).toBe(true);
  });

  it('has no edge close without an area (off phones)', () => {
    mount(undefined);
    expect(edgeSwipe.last?.enabled).toBe(false);
  });

  it('does not also page on a swipe from the left edge, which closes it', () => {
    const { onStep } = mount(area);
    swipe(200, 200, 10);
    expect(onStep).not.toHaveBeenCalled();
    // Off the edge, or with a mouse, which has no edge close, it still pages.
    swipe(400, 200, 40);
    swipe(200, 200, 10, 'mouse');
    expect(onStep.mock.calls).toEqual([[-1], [-1]]);
  });

  it('pages on a swipe from the left edge without the edge close', () => {
    const { onStep } = mount(undefined);
    swipe(200, 200, 10);
    expect(onStep).toHaveBeenCalledWith(-1);
  });

  it('excludes the right-edge band in RTL when edge close is enabled, while paging elsewhere', () => {
    const prevDir = document.documentElement.dir;
    const prevWidth = window.innerWidth;
    document.documentElement.dir = 'rtl';
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
    try {
      const { onStep } = mount(area);
      // Right edge (logical start in RTL) is reserved for edge close.
      swipe(200, 200, 390);
      expect(onStep).not.toHaveBeenCalled();

      // Physical left edge is NOT the start edge in RTL, so touch paging still works there.
      swipe(200, 200, 10);
      // Outside the right-edge band also pages.
      swipe(200, 200, 350);
      // Mouse swipe on the right edge still pages.
      swipe(200, 200, 390, 'mouse');
      expect(onStep.mock.calls).toEqual([[1], [-1], [-1]]);
    } finally {
      document.documentElement.dir = prevDir;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    }
  });
});

describe('ImageViewer loading', () => {
  it('shows a spinner without a picture yet, keeps its header, and offers no download', () => {
    render(<ImageViewer alt="a.png" requestClose={vi.fn()} />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download' }).hasAttribute('disabled')).toBe(true);
  });

  it('offers Retry when the picture failed to load', () => {
    const onRetry = vi.fn();
    render(<ImageViewer alt="a.png" requestClose={vi.fn()} onRetry={onRetry} />);
    expect(screen.getByText('Failed to load image!')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe('ImageViewer download', () => {
  beforeEach(() => {
    downloadMedia.mockClear();
    saveFile.mockClear();
  });

  it('adds an image suffix to an inline label without changing alt text or the save MIME', async () => {
    const alt = 'Sample v2.1 overview';
    downloadMedia.mockResolvedValueOnce(new Blob(['picture'], { type: 'image/png' }));
    render(
      <ImageViewer src="blob:sample" alt={alt} inferDownloadExtension requestClose={vi.fn()} />
    );
    expect(screen.getByRole('img', { name: alt })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledOnce());
    expect(downloadMedia).toHaveBeenCalledExactlyOnceWith('blob:sample');
    const [savedBlob, savedName] = saveFile.mock.calls[0] ?? [];
    expect(savedBlob?.type).toBe('application/octet-stream');
    expect(savedName).toBe('Sample v2.1 overview.png');
  });

  it("keeps the next picture's save showing Saving when the one before finishes later", async () => {
    let finishA!: (saved: boolean) => void;
    saveFile.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishA = resolve;
        })
    );
    saveFile.mockImplementationOnce(() => new Promise<boolean>(() => undefined));
    const { rerender } = render(<ImageViewer src="blob:a" alt="a.png" requestClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await screen.findByRole('button', { name: 'Saving...' });

    rerender(<ImageViewer src="blob:b" alt="b.png" requestClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await screen.findByRole('button', { name: 'Saving...' });
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));

    await act(async () => finishA(true));
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeTruthy();
  });

  it('starts each picture with a plain Download, even after the last one failed to save', async () => {
    saveFile.mockRejectedValueOnce(new Error('disk full'));
    const { rerender } = render(<ImageViewer src="blob:a" alt="a.png" requestClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByRole('button', { name: 'Retry Download' })).toBeTruthy();

    rerender(<ImageViewer src="blob:b" alt="b.png" requestClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  const mountUncapped = (load: () => Promise<Blob>) => {
    const requestClose = vi.fn();
    const large = (
      <ImageViewer
        alt="large.png"
        onRetry={vi.fn()}
        uncappedDownload={{ key: 'large', load }}
        requestClose={requestClose}
      />
    );
    const { rerender } = render(large);
    return {
      leave: () => rerender(<ImageViewer alt="b.png" src="blob:b" requestClose={requestClose} />),
      returnToLarge: () => rerender(large),
    };
  };

  it.each(['success', 'failure'])(
    'discards uncapped bytes on paging after save %s',
    async (outcome) => {
      const load = vi.fn(async () => new Blob(['uncapped']));
      if (outcome === 'failure') saveFile.mockRejectedValueOnce(new Error('disk full'));
      const { leave, returnToLarge } = mountUncapped(load);
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
      await screen.findByRole('button', {
        name: outcome === 'failure' ? 'Retry Download' : 'Download',
      });

      leave();
      returnToLarge();
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
      await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
      expect(load).toHaveBeenCalledTimes(2);
    }
  );

  it('does not restore retry bytes from a late uncapped load on a previous visit', async () => {
    let finishLoad!: (blob: Blob) => void;
    const pending = new Promise<Blob>((resolve) => {
      finishLoad = resolve;
    });
    const load = vi.fn(async () => new Blob(['fresh'])).mockReturnValueOnce(pending);
    const { leave, returnToLarge } = mountUncapped(load);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    leave();
    returnToLarge();

    saveFile.mockRejectedValueOnce(new Error('disk full'));
    await act(async () => finishLoad(new Blob(['old'])));
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['converted display copy', 'blob:converted-jpeg', undefined],
    ['failed display decode', undefined, vi.fn()],
  ])('saves original downloadBlob bytes for %s', async (_label, src, onRetry) => {
    saveFile.mockResolvedValueOnce(true);
    const originalHeic = new Blob(['raw-heic-bytes'], { type: 'image/heic' });
    render(
      <ImageViewer
        src={src}
        downloadBlob={originalHeic}
        onRetry={onRetry}
        alt="Original photo"
        inferDownloadExtension
        requestClose={vi.fn()}
      />
    );
    const button = screen.getByRole('button', { name: 'Download' });
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(saveFile).toHaveBeenCalledOnce());
    const [savedBlob, savedName] = saveFile.mock.calls[0] ?? [];
    expect(savedName).toBe('Original photo.heic');
    expect(downloadMedia).not.toHaveBeenCalled();
    expect(savedBlob?.type).toBe('application/octet-stream');
    expect(await savedBlob?.text()).toBe('raw-heic-bytes');
  });
});
