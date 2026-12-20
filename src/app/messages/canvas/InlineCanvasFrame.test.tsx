// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode, type SetStateAction } from 'react';
import { getDefaultStore } from 'jotai';
import { color } from 'folds';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type MockInstance,
} from 'vitest';
import { KnownMembership, MatrixEvent } from 'matrix-js-sdk';
import { RoomCanvasPanel } from '../../canvas/RoomCanvasPanel';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { readChatUiAction, type ChatUiAction } from '../../matrix/protocol/chatUiProtocol';
import { PAGE_ZOOM_DEFAULT, settingsAtom } from '../../preferences/settings';
import { runShortcut } from '../../shortcuts/useShortcut';
import { notifyAppliedTheme } from '../../theme/appliedThemeListeners';
import { ThreadBannerStepShortcuts } from '../../threads/ThreadBannerChrome';
import { threadInlineCanvasGroup } from '../../timeline/threadInlineCanvasGroup';
import { foldTimelineRowContexts } from '../../timeline/timelineRowFold';
import { PanelFrameProvider, type PanelFrame } from '../../ui/panels/panelFrameContext';
import { ChatUiActionContext } from '../../ui-actions/ChatUiActionProvider';
import { agentId, makeUiEvent, makeUiRoom } from '../../ui-actions/testUtils';
import { INLINE_CANVAS_ATTRIBUTE, MessageInlineCanvasContext } from '../hoverToolbarPlacement';
import { SecretRequestRowScopeContext } from '../inlineSecretRequests';
import { InlineCanvasAnswerSlot, InlineCanvasFrame, InlineCanvasOwners } from './InlineCanvasFrame';
import { createCanvasPlacementSlots } from './canvasPlacementSlots';
import { InlineCanvasPlacementContext } from './inlineCanvasPlacement';
import { clearInlineCanvasHeightCache } from './inlineCanvasHeightCache';
import { inlineCanvasScale } from './SizedInlineCanvasFrame';
import {
  HeldInlineCanvasFramingContext,
  useHeldInlineCanvasFraming,
} from './useHeldInlineCanvasFraming';
import {
  canvasFrameWindow,
  CANVAS_LINK_MESSAGE,
  CANVAS_WRAPPER_SANDBOX,
  type CanvasSaved,
} from './canvasDocument';
import { CANVAS_RESPONSE_KEY } from './canvasMessages';
import {
  UnsavedAnswersContext,
  createUnsavedAnswers,
} from '../../navigation/unsavedMessageAnswers';
import {
  CANVAS_GESTURE_COOLDOWN_MS,
  CANVAS_SEND_ARM_DELAY_MS,
  CANVAS_UNDO_DELAY_MS,
} from './useCanvasHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const download = vi.hoisted(() => vi.fn());
vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: download,
}));
const windows = vi.hoisted(() => new WeakMap<object, Window>());
vi.mock('./canvasDocument', async (original) => ({
  ...(await original<typeof import('./canvasDocument')>()),
  canvasFrameWindow: (frame: HTMLIFrameElement | null) => {
    if (!frame) return undefined;
    if (!windows.has(frame)) windows.set(frame, {} as Window);
    return windows.get(frame);
  },
}));
// Saved state is read from IndexedDB; these tests decide when it is ready and what it holds.
const saved = vi.hoisted(() => ({ ready: true, value: {} }));
vi.mock('./useCanvasSavedState', () => ({
  useCanvasSavedState: () => ({
    ready: saved.ready,
    read: () => saved.value,
    save: (change: CanvasSaved) => {
      saved.value = { ...saved.value, ...change };
    },
  }),
}));
// Sharing sends Matrix events; these tests check what the host asks it to share.
const shares = vi.hoisted(() => ({ enabled: [] as boolean[], saves: [] as CanvasSaved[] }));
vi.mock('./useCanvasStateShare', () => ({
  useCanvasStateShare: (_mx: unknown, _room: unknown, _canvasId: string, enabled: boolean) => {
    shares.enabled.push(enabled);
    return (record: CanvasSaved) => shares.saves.push(record);
  },
}));
const appTheme = vi.hoisted(() => ({ kind: 'light' }));
vi.mock('../../theme/useTheme', () => ({
  useTheme: () => appTheme,
}));

let root: Root;
let container: HTMLDivElement;
let fixture: ReturnType<typeof makeUiRoom>;
let cardCount = 0;
const registerCard = (update: SetStateAction<number>) => {
  cardCount = typeof update === 'function' ? update(cardCount) : update;
};
const canvas = { title: 'A mockup', html: '<p>Preview</p>' };
const inlineCard = `[${INLINE_CANVAS_ATTRIBUTE}]`;
const event = () => makeUiEvent({ action: 'show_canvas', inline: true, canvas });
const store = getDefaultStore();
const setZoom = (pageZoom: number) =>
  act(() => {
    store.set(settingsAtom, { ...store.get(settingsAtom), pageZoom });
  });
const stubResizeObserver = () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
};

const render = (
  request = event(),
  enabled = true,
  remoteAssets = false,
  {
    readOnly = false,
    openCanvasId,
    fallback,
    read = () => undefined,
    unavailable = () => undefined,
    activate = () => undefined,
    wrap = (node) => node,
  }: {
    readOnly?: boolean;
    openCanvasId?: string;
    fallback?: ReactNode;
    read?: (e: MatrixEvent) => ChatUiAction | undefined;
    unavailable?: (action: ChatUiAction) => string | undefined;
    activate?: (e: MatrixEvent) => void;
    wrap?: (inline: ReactNode) => ReactNode;
  } = {}
) =>
  act(() =>
    root.render(
      <MatrixClientProvider value={fixture.mx}>
        <ClientConfigProvider value={{ mindroom: { canvas: { enabled, remoteAssets } } }}>
          <ChatUiActionContext
            value={{
              read,
              unavailable,
              activate,
              openCanvasId,
            }}
          >
            {wrap(
              <MessageInlineCanvasContext value={registerCard}>
                <InlineCanvasFrame event={request} readOnly={readOnly} fallback={fallback} />
              </MessageInlineCanvasContext>
            )}
          </ChatUiActionContext>
        </ClientConfigProvider>
      </MatrixClientProvider>
    )
  );
const frame = () => container.querySelector('iframe')!;

function ThreadCanvasRow({ events, children }: { events: MatrixEvent[]; children: ReactNode }) {
  const { heldFraming, reportHeldFraming } = useHeldInlineCanvasFraming();
  const row = foldTimelineRowContexts({
    indexes: [2],
    getEvent: (index) => events[index],
    isSkipped: () => false,
    continuesAfterMetadata: threadInlineCanvasGroup({
      events,
      room: fixture.room,
      threadId: '$thread',
      viewerId: fixture.mx.getSafeUserId(),
      getContent: (event) => event.getContent(),
      isSeparate: () => false,
      heldFraming,
    }),
  }).get(2);
  return (
    <HeldInlineCanvasFramingContext value={reportHeldFraming}>
      {!row?.collapse && <header>{agentId}</header>}
      {children}
    </HeldInlineCanvasFramingContext>
  );
}

const expectCard = (body: string) => {
  expect(cardCount).toBe(1);
  expect(container.querySelector(`${inlineCard} ${body}`)).not.toBeNull();
};
/** The canvas page, which the wrapper document carries as a script string. */
const pageSource = () => {
  const literal = /frame\.srcdoc = ("(?:[^"\\]|\\.)*");/.exec(frame().getAttribute('srcdoc') ?? '');
  return literal ? (JSON.parse(literal[1]!) as string) : '';
};
const post = (data: unknown, source = canvasFrameWindow(frame()), origin = 'null') =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source, origin }));
  });
const buttonNamed = (name: string) =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name);
beforeEach(() => {
  cardCount = 0;
  saved.ready = true;
  saved.value = {};
  shares.enabled = [];
  shares.saves = [];
  fixture = makeUiRoom();
  vi.spyOn(fixture.mx, 'getRoom').mockReturnValue(fixture.room);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  clearInlineCanvasHeightCache();
  container.remove();
  store.set(settingsAtom, { ...store.get(settingsAtom), pageZoom: PAGE_ZOOM_DEFAULT });
  vi.restoreAllMocks();
});

describe('InlineCanvasFrame', () => {
  it('starts at 160 pixels in the existing opaque sandbox from the saved state', () => {
    saved.value = { json: '{"step":2}' };
    render();
    expect(frame().title).toBe(canvas.title);
    expect(frame().getAttribute('sandbox')).toBe(CANVAS_WRAPPER_SANDBOX);
    expect(frame().style.height).toBe('160px');
    expect(pageSource()).toContain('{\\"step\\":2}');
    expect(frame().srcdoc).toContain('padding:0;background:transparent');
  });
  it('fits only its own opaque page and clamps the height', () => {
    render();
    for (const [height, expected] of [
      [412.3, 413],
      [10, 80],
      [50000, 20000],
    ]) {
      post({ type: 'mindroom.canvas.size', version: 1, height });
      expect(frame().style.height).toBe(`${expected}px`);
    }
    post({ type: 'mindroom.canvas.size', version: 1, height: 100 }, {} as Window);
    post(
      { type: 'mindroom.canvas.size', version: 1, height: 100 },
      windows.get(frame()),
      'https://example.org'
    );
    expect(frame().style.height).toBe('20000px');
  });
  it('reserves the last clamped height while restoring changed saved state on remount', () => {
    const request = event();
    render(request);
    post({ type: 'mindroom.canvas.size', version: 1, height: 600.5 });
    act(() => root.render(null));
    saved.ready = false;
    render(request);
    expect(frame()).toBeNull();
    const loading = container.querySelector('[role="status"]')!;
    expect(loading.textContent).toBe('Loading panel…');
    expect(loading.closest('div[style*="height: 601px"]')).not.toBeNull();

    saved.value = { json: '{"step":3}' };
    saved.ready = true;
    render(request);
    expect(pageSource()).toContain(String.raw`{\"step\":3}`);
    expect(frame().style.height).toBe('601px');
    post({ type: 'mindroom.canvas.size', version: 1, height: 481 });
    act(() => root.render(null));
    render(request);
    expect(frame().style.height).toBe('481px');
    act(() => root.render(null));
    clearInlineCanvasHeightCache();
    render(request);
    expect(frame().style.height).toBe('160px');
  });
  it('keeps a read-only row display-only: no saved state, answers, saves, or error reports', () => {
    const send = vi.spyOn(fixture.mx, 'sendEvent');
    saved.value = { json: '{"step":2}' };
    render(event(), true, false, {
      readOnly: true,
      read: (e) => readChatUiAction(e, fixture.mx.getSafeUserId(), fixture.room),
      unavailable: () => 'End the call to open interactive panels.',
    });
    expect(frame().srcdoc).toContain('state: undefined');
    for (const type of ['submit', 'state', 'error'])
      post({
        type: `mindroom.canvas.${type}`,
        version: 1,
        data: { answer: 1 },
        json: '{}',
        message: 'oops',
        user: true,
      });
    expect(send).not.toHaveBeenCalled();
    expect(frame().closest(`[role="group"][aria-label="${canvas.title}"]`)).not.toBeNull();
    const title = container.querySelector('[data-canvas-notice-title]');
    expect(title?.textContent).toBe(canvas.title);
    expect(title!.compareDocumentPosition(frame()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(frame().srcdoc).toContain('padding:8px;background:transparent');
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('[role="note"]')).toBeNull();
    expect(saved.value).toEqual({ json: '{"step":2}' });
    expect(shares.enabled).toEqual([]);
    expect(frame().style.height).toBe('160px');
  });
  it('renders neither panel canvases nor disabled canvases', () => {
    render(makeUiEvent({ action: 'show_canvas', canvas }));
    expect(container.querySelector('iframe')).toBeNull();
    render(event(), false);
    expect(container.querySelector('iframe')).toBeNull();
  });
  it('runs no page made for another member, nor fetches it', async () => {
    const request = makeUiEvent({
      action: 'show_canvas',
      inline: true,
      requester_id: '@bob:example.org',
      canvas: {
        title: 'Uploaded',
        document: { mimetype: 'text/html', size: 40, url: 'mxc://example.org/page' },
      },
    });
    const downloads = download.mock.calls.length;
    await act(async () => {
      render(request, true, true);
    });
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toBe('');
    expect(download.mock.calls.length).toBe(downloads);
    // Nothing of another member's page is kept or shared on this device.
    expect(shares.enabled).toEqual([]);
    render(
      makeUiEvent({ action: 'show_canvas', inline: true, canvas, requester_id: '@bob:example.org' })
    );
    expect(container.querySelector('iframe')).toBeNull();
  });
  it('loads an uploaded page and offers a retry after failure', async () => {
    download.mockRejectedValueOnce(new Error('offline'));
    const request = makeUiEvent({
      action: 'show_canvas',
      inline: true,
      canvas: {
        title: 'Uploaded',
        document: { mimetype: 'text/html', size: 40, url: 'mxc://example.org/page' },
      },
    });
    await act(async () => {
      render(request);
    });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    download.mockResolvedValueOnce({ text: () => Promise.resolve('<p>Downloaded</p>') });
    await act(async () => {
      buttonNamed('Retry')?.click();
    });
    expect(frame().srcdoc).toContain('Downloaded');
    expect(download).toHaveBeenCalledTimes(2);
  });
  it('remounts at the initial height for the latest accepted revision', () => {
    const request = event();
    render(request);
    const previous = frame();
    post({ type: 'mindroom.canvas.size', version: 1, height: 500 });
    const content = {
      ...request.getOriginalContent(),
      'io.mindroom.ui_action': {
        ...request.getOriginalContent()['io.mindroom.ui_action'],
        canvas: { title: 'Updated', html: '<p>Latest</p>' },
      },
    };
    const edit = new MatrixEvent({
      event_id: '$edit',
      sender: request.getSender(),
      type: 'm.room.message',
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: request.getId() },
        'm.new_content': content,
      },
    });
    act(() => request.makeReplaced(edit));
    expect(frame()).not.toBe(previous);
    expect(frame().title).toBe('Updated');
    expect(frame().style.height).toBe('160px');
    expect(frame().srcdoc).toContain('Latest');
  });

  it('renders a page with its own width at that width, shrunk to fit the column', () => {
    const observed: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          observed.push(callback);
        }
        observe() {}
        disconnect() {}
      }
    );
    const page = { title: 'Site', html: '<p>Site</p>', raw: true, width: 1440 };
    render(makeUiEvent({ action: 'show_canvas', inline: true, canvas: page }), true, true);
    act(() =>
      observed.forEach((callback) =>
        callback([{ contentRect: { width: 720 } } as ResizeObserverEntry], {} as ResizeObserver)
      )
    );
    expect(frame().style.width).toBe('1440px');
    expect(frame().style.transform).toBe('scale(0.5)');
    expect(frame().style.background).toContain('rgb(255, 255, 255)');
    post({ type: 'mindroom.canvas.size', version: 1, height: 800 });
    expect(frame().style.height).toBe('900px');
    expect((frame().parentElement as HTMLElement).style.height).toBe('400px');
    // A raw page carries none of Chat's styles, and the deployment's remote assets are allowed.
    expect(frame().srcdoc).not.toContain('padding:8px');
    expect(frame().srcdoc).toContain('img-src data: blob: https:');
    vi.unstubAllGlobals();
  });
  it('lays a website preview out in a fixed browser window and shows as much of it as the page fills', () => {
    const observed: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          observed.push(callback);
        }
        observe() {}
        disconnect() {}
      }
    );
    const column = (width: number) =>
      act(() =>
        observed.forEach((callback) =>
          callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver)
        )
      );
    const size = (height: number) => post({ type: 'mindroom.canvas.size', version: 1, height });
    const box = () => (frame().parentElement as HTMLElement).style.height;
    // A raw page without a width: a window of 16:10 of the column, at least 568 pixels. The frame,
    // and so the page's viewport, keeps that height whatever the page reports, so 50vh stays 284.
    render(makeUiEvent({ action: 'show_canvas', inline: true, canvas: { ...canvas, raw: true } }));
    expect([frame().style.height, box()]).toEqual(['568px', '568px']);
    size(300);
    expect([frame().style.height, box()]).toEqual(['568px', '300px']);
    // Taller content, such as a 100vh hero, shows the whole window and scrolls inside it.
    size(5000);
    expect([frame().style.height, box()]).toEqual(['568px', '568px']);
    column(1600);
    expect([frame().style.height, box()]).toEqual(['1000px', '1000px']);
    // A page with its own width takes the window of that width, shrunk with the page.
    const page = { title: 'Site', html: '<p>Site</p>', width: 1440 };
    render(makeUiEvent({ action: 'show_canvas', inline: true, canvas: page }));
    column(720);
    expect([frame().style.height, box()]).toEqual(['900px', '450px']);
    size(20000);
    expect([frame().style.height, box()]).toEqual(['900px', '450px']);
    size(836);
    expect([frame().style.height, box()]).toEqual(['900px', '418px']);
    vi.unstubAllGlobals();
  });
  it("keeps a raw page as it is when Chat's theme changes, and redraws a themed one", () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const raw = makeUiEvent({
      action: 'show_canvas',
      inline: true,
      canvas: { ...canvas, raw: true },
    });
    const srcdocs = (request: ReturnType<typeof event>, readOnly = true) =>
      ['light', 'dark'].map((kind) => {
        appTheme.kind = kind;
        render(request, true, false, { readOnly });
        return frame().srcdoc;
      });
    const [rawLight, rawDark] = srcdocs(raw);
    expect(rawDark).toBe(rawLight);
    const [themedLight, themedDark] = srcdocs(event());
    expect(themedDark).not.toBe(themedLight);
    // A page the user can work in keeps the theme it was shown with, as in the panel, so
    // switching themes cannot discard unsent work.
    act(() => root.render(<></>));
    const [liveLight, liveDark] = srcdocs(event(), false);
    expect(liveDark).toBe(liveLight);
    appTheme.kind = 'light';
    vi.unstubAllGlobals();
  });
  it('re-reads the palette when the applied theme changes at the same kind', async () => {
    const key = color.Primary.Main.slice(4, -1);
    try {
      document.body.style.setProperty(key, '#112233');
      render(event(), true, false, { readOnly: true });
      expect(pageSource()).toContain('--mr-accent:#112233');
      await act(async () => {
        document.body.style.setProperty(key, '#334455');
        notifyAppliedTheme('light');
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(pageSource()).toContain('--mr-accent:#334455');
    } finally {
      document.body.style.removeProperty(key);
    }
  });
  it('fits a themed page to its content, past any window', () => {
    render();
    post({ type: 'mindroom.canvas.size', version: 1, height: 5000 });
    expect(frame().style.height).toBe('5000px');
  });
  it('starts a page again when it escapes its frame, until it keeps escaping', () => {
    render();
    const escaped = { type: 'mindroom.canvas.escaped' };
    // The wrapper around the page reports that the page tried to load something else.
    const escape = () => post(escaped, frame().contentWindow!);
    post({ type: 'mindroom.canvas.size', version: 1, height: 500 });
    const first = frame();
    // Only the page's own wrapper reports an escape.
    post(escaped);
    post(escaped, first.contentWindow!, 'https://example.org');
    expect(frame()).toBe(first);
    escape();
    expect(frame()).not.toBe(first);
    expect(frame().srcdoc).toBe(first.srcdoc);
    expect(frame().style.height).toBe('500px');
    escape();
    escape();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // A page that escapes every time it loads stops reloading until the user asks.
    escape();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    act(() => buttonNamed('Reload panel')!.click());
    expect(container.querySelector('iframe')).not.toBeNull();
  });
  it('keeps the iframe mounted and counts no escape on web when srcDoc updates and loads again', () => {
    const request = event();
    render(request, true, false);
    const first = frame();
    expect(first.getAttribute('srcdoc')).not.toContain('img-src data: blob: https:');
    act(() => {
      first.dispatchEvent(new Event('load'));
    });
    render(request, true, true);
    expect(frame()).toBe(first);
    expect(first.getAttribute('srcdoc')).toContain('img-src data: blob: https:');
    act(() => {
      first.dispatchEvent(new Event('load'));
      first.dispatchEvent(new Event('load'));
      first.dispatchEvent(new Event('load'));
      first.dispatchEvent(new Event('load'));
    });
    expect(frame()).toBe(first);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
  it('shrinks a wide page to its column and follows page zoom without overflowing', () => {
    expect(inlineCanvasScale(720, 1440)).toBe(0.5);
    expect(inlineCanvasScale(720, 390)).toBe(1);
    expect(inlineCanvasScale(720, undefined)).toBe(1);
    expect(inlineCanvasScale(0, 1440)).toBe(1);
    expect(inlineCanvasScale(720, undefined, 0.5)).toBe(0.5);
    expect(inlineCanvasScale(720, undefined, 1.5)).toBe(1.5);
    expect(inlineCanvasScale(720, 390, 0.5)).toBe(0.5);
    expect(inlineCanvasScale(720, 390, 1.5)).toBe(1.5);
    expect(inlineCanvasScale(500, 390, 1.5)).toBeCloseTo(500 / 390, 6);
    expect(inlineCanvasScale(720, 1440, 1.5)).toBe(0.5);
    expect(inlineCanvasScale(0, 1440, 0.5)).toBe(0.5);
  });

  it('scales responsive and explicit-width inline canvases with pageZoom', () => {
    const observed: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          observed.push(callback);
        }
        observe() {}
        disconnect() {}
      }
    );
    const column = (width: number) =>
      act(() =>
        observed.forEach((callback) =>
          callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver)
        )
      );
    const boxHeight = () => (frame().parentElement as HTMLElement).style.height;

    try {
      // Responsive themed page: default 100%, zoom out 50%, zoom in 125%.
      render();
      post({ type: 'mindroom.canvas.size', version: 1, height: 400 });
      expect(frame().style.width).toBe('100%');
      expect(frame().style.transform).toBe('');
      expect(boxHeight()).toBe('400px');

      setZoom(50);
      expect(frame().style.width).toBe('200%');
      expect(frame().style.height).toBe('400px');
      expect(frame().style.transform).toBe('scale(0.5)');
      expect(frame().style.transformOrigin).toBe('left top');
      expect(boxHeight()).toBe('200px');

      setZoom(125);
      expect(frame().style.width).toBe('80%');
      expect(frame().style.height).toBe('400px');
      expect(frame().style.transform).toBe('scale(1.25)');
      expect(boxHeight()).toBe('500px');

      // Responsive raw preview uses logical width (column / zoom) for its 16:10 window.
      setZoom(50);
      act(() => root.render(<></>));
      render(
        makeUiEvent({ action: 'show_canvas', inline: true, canvas: { ...canvas, raw: true } })
      );
      column(720);
      expect(frame().style.width).toBe('200%');
      expect(frame().style.height).toBe('900px');
      expect(frame().style.transform).toBe('scale(0.5)');
      expect(boxHeight()).toBe('450px');
      post({ type: 'mindroom.canvas.size', version: 1, height: 600 });
      expect(boxHeight()).toBe('300px');

      // Explicit narrow width scales with zoom when it fits the column.
      act(() => root.render(<></>));
      render(
        makeUiEvent({ action: 'show_canvas', inline: true, canvas: { ...canvas, width: 390 } })
      );
      column(720);
      expect(frame().style.width).toBe('390px');
      expect(frame().style.transform).toBe('scale(0.5)');
      expect(boxHeight()).toBe('284px');

      setZoom(150);
      expect(frame().style.width).toBe('390px');
      expect(frame().style.transform).toBe('scale(1.5)');
      expect(boxHeight()).toBe('852px');

      // Explicit wide width stays clamped to the column even when zoomed in.
      act(() => root.render(<></>));
      render(
        makeUiEvent({ action: 'show_canvas', inline: true, canvas: { ...canvas, width: 1440 } })
      );
      column(720);
      expect(frame().style.width).toBe('1440px');
      expect(frame().style.transform).toBe('scale(0.5)');
      expect(boxHeight()).toBe('450px');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the inline canvas named and puts Open before the page in DOM order', () => {
    const request = event();
    const activate = vi.fn();
    const read = (e: MatrixEvent) => readChatUiAction(e, fixture.mx.getSafeUserId(), fixture.room);
    render(request, true, false, { read, activate });
    expectCard('iframe');
    expect(frame().closest(`[role="group"][aria-label="${canvas.title}"]`)).not.toBeNull();
    expect(container.querySelector('[data-canvas-notice-title]')).toBeNull();
    const open = buttonNamed('Open canvas')!;
    expect(open.compareDocumentPosition(frame()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => open.click());
    expect(activate).toHaveBeenCalledExactlyOnceWith(request);

    render(request, true, false, {
      read,
      activate,
      unavailable: () => 'End the call to open interactive panels.',
    });
    expect(open.disabled).toBe(true);
    const note = container.querySelector('[role="note"]')!;
    expect(note.textContent).toBe('End the call to open interactive panels.');
    expect(frame().compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => open.click());
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it.each(['replacement', 'redaction'])('unregisters the card on %s', async (change) => {
    const request = event();
    const fallback = 'Plain notice fallback';
    render(request, true, false, { fallback });
    expectCard('iframe');
    if (change === 'replacement') {
      render(makeUiEvent({}, { event_id: '$other' }), true, false, { fallback });
    } else {
      const redaction = makeUiEvent({}, { type: 'm.room.redaction', event_id: '$redact' });
      await act(async () => request.makeRedacted(redaction, fixture.room));
    }
    expect(cardCount).toBe(0);
    expect(container.querySelector(inlineCard)).toBeNull();
    expect(container.textContent).toBe(fallback);
  });

  it('renders the fallback notice when canvases are off, non-inline, or for another member', () => {
    const fallback = <div data-fallback>Plain notice fallback</div>;

    render(event(), false, false, { fallback });
    expect(container.querySelector('[data-fallback]')?.textContent).toBe('Plain notice fallback');
    expect(container.querySelector('iframe')).toBeNull();

    render(makeUiEvent({ action: 'show_canvas', canvas }), true, false, { fallback });
    expect(container.querySelector('[data-fallback]')?.textContent).toBe('Plain notice fallback');
    expect(container.querySelector('iframe')).toBeNull();

    render(
      makeUiEvent({
        action: 'show_canvas',
        inline: true,
        canvas,
        requester_id: '@bob:example.org',
      }),
      true,
      false,
      { fallback }
    );
    expect(container.querySelector('[data-fallback]')?.textContent).toBe('Plain notice fallback');
    expect(container.querySelector('iframe')).toBeNull();

    // Active inline canvas replaces the fallback with its page.
    render(event(), true, false, { fallback });
    expect(container.querySelector('[data-fallback]')).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });
});

describe('InlineCanvasFrame as a host', () => {
  // Each send waits here until a test answers it, as a homeserver would.
  let requests: Array<{ resolve: (value: unknown) => void }>;
  let sendMessage: MockInstance;
  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
    vi.spyOn(fixture.mx.http, 'authedRequest').mockImplementation(
      () =>
        new Promise((resolve) => {
          requests.push({ resolve });
        })
    );
    sendMessage = vi.spyOn(fixture.mx, 'sendMessage');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const submit = (
    user?: boolean,
    label = 'Pro plan',
    data: unknown = { plan: 'pro' },
    userGesture?: boolean
  ) => ({
    type: 'mindroom.canvas.submit',
    version: 1,
    data,
    label,
    ...(user === undefined ? {} : { user }),
    ...(userGesture === undefined ? {} : { userGesture }),
  });
  const save = (json: string, user: boolean) =>
    post({ type: 'mindroom.canvas.state', version: 1, json, user });
  const later = (ms = 100) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });
  const sendButton = () => container.querySelector<HTMLButtonElement>('[data-canvas-send]');
  const discardButton = () => container.querySelector<HTMLButtonElement>('[data-canvas-discard]');
  const status = () => container.querySelector('[data-canvas-status]')?.textContent ?? '';
  const boundCanvas = () => {
    fixture.room.updateMyMembership(KnownMembership.Join);
    const request = makeUiEvent({ action: 'show_canvas', inline: true, canvas, reply_id: 'reply' });
    const eventId = request.getId()!;
    const slots = createCanvasPlacementSlots();
    const placement = { byReply: new Map(), notices: new Map([[eventId, request]]), slots };
    const rowScope = { mounted: true };
    const work = createUnsavedAnswers();
    const step = vi.fn(() => true);
    const renderRow = (
      visible: boolean,
      enabled = true,
      { panel = false, timeline = true, removed = false, notice = false } = {}
    ) => {
      rowScope.mounted = visible;
      render(request, enabled, false, {
        read: (e) => readChatUiAction(e, fixture.mx.getSafeUserId(), fixture.room),
        openCanvasId: panel ? eventId : undefined,
        wrap: () => (
          <UnsavedAnswersContext value={work}>
            <ThreadBannerStepShortcuts editingTitle={false} step={step} />
            {timeline && (
              <InlineCanvasPlacementContext value={placement}>
                {visible && !removed && (
                  <SecretRequestRowScopeContext value={rowScope}>
                    <InlineCanvasAnswerSlot eventId={eventId} label="Draft" fallback={null} />
                  </SecretRequestRowScopeContext>
                )}
                {notice && <InlineCanvasFrame event={request} />}
                <InlineCanvasOwners />
              </InlineCanvasPlacementContext>
            )}
          </UnsavedAnswersContext>
        ),
      });
      const slot = slots.locationOf(eventId);
      if (typeof slot === 'object') {
        vi.spyOn(slot.node, 'getClientRects').mockReturnValue([new DOMRect()] as never);
      }
    };
    const evict = () => {
      const previousFrame = frame();
      renderRow(false);
      expect(slots.locationOf(eventId)).toBe('offscreen');
      expect(previousFrame.isConnected).toBe(false);
      expect(frame()).toBeNull();
    };
    renderRow(true);
    return { request, evict, renderRow, location: () => slots.locationOf(eventId) };
  };
  const holdUpload = () => {
    let finishUpload: ((error?: Error) => void) | undefined;
    const upload = vi.spyOn(fixture.mx, 'uploadContent').mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finishUpload = (error) => {
            if (error) reject(error);
            else resolve({ content_uri: 'mxc://example.org/answer' });
          };
        }) as never
    );
    return { upload, finish: (error?: Error) => act(async () => finishUpload!(error)) };
  };
  const startLongAnswer = async (label = 'Draft') => {
    const { upload, finish } = holdUpload();
    const previousUploads = upload.mock.calls.length;
    post(submit(true, label, { text: 'A long paragraph. '.repeat(4000) }));
    await later(CANVAS_SEND_ARM_DELAY_MS + CANVAS_UNDO_DELAY_MS);
    expect(upload).toHaveBeenCalledTimes(previousUploads);
    await act(async () => sendButton()!.click());
    expect(upload).toHaveBeenCalledTimes(previousUploads + 1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(status()).not.toMatch(/^Sent to /);
    return finish;
  };
  const edit = (request: MatrixEvent, html: string, width?: number) =>
    new MatrixEvent({
      event_id: '$edit',
      sender: request.getSender(),
      type: 'm.room.message',
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: request.getId() },
        'm.new_content': {
          ...request.getOriginalContent(),
          'io.mindroom.ui_action': {
            ...request.getOriginalContent()['io.mindroom.ui_action'],
            canvas: { title: 'Step 2', html, width },
          },
        },
      },
    });

  it('provides provenance and safety before the inline page in DOM order', () => {
    render();
    expect(container.textContent).not.toContain('what you enter here may leave this page');
    const info = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Interactive panel from"]'
    )!;
    expect(info.compareDocumentPosition(frame()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(info.textContent).toContain('Interactive panel from');
    expect(info.getAttribute('aria-describedby')).toBeNull();
    act(() => info.click());
    const tooltip = document.querySelector('[role="tooltip"]')!;
    expect(tooltip.textContent).toContain('what you enter here may leave this page');
    expect(tooltip.id).not.toBe('');
    expect(info.getAttribute('aria-describedby')).toBe(tooltip.id);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(info.getAttribute('aria-describedby')).toBeNull();
  });

  it('isolates a long mixed-direction agent name without losing its disambiguating ID', () => {
    const name = 'مساعد التخطيط Planning and documentation across the entire workspace';
    for (const id of [agentId, '@mindroom_second:example.org']) {
      fixture.room.currentState.setStateEvents([
        new MatrixEvent({
          event_id: `$name-${id}`,
          room_id: fixture.room.roomId,
          sender: id,
          type: 'm.room.member',
          state_key: id,
          content: { membership: 'join', displayname: name },
        }),
      ]);
    }
    render();
    const info = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Interactive panel from"]'
    )!;
    expect(info.querySelector('bdi')?.textContent).toBe(name);
    expect(info.textContent).toContain(agentId);
    expect(info.getAttribute('aria-label')).toContain(agentId);
    act(() => info.click());
    const tip = document.querySelector('[role="tooltip"]')!;
    expect(tip.querySelector('bdi')?.textContent).toBe(name);
    expect(tip.textContent).toContain(agentId);
  });

  it('offers an answer for Send, as the panel does, and sends it once armed', async () => {
    render();
    expect(status()).toBe('');
    // Direct inner-frame submissions (even forging userGesture: true) wait for explicit Send.
    post(submit(true, 'Pro plan', { plan: 'pro' }, true));
    expect(container.textContent).toContain('Send to');
    expect(container.textContent).toContain('Pro plan');
    expect(container.textContent).not.toContain('what you enter here may leave this page');
    expect(sendButton()!.textContent).toBe('Send');
    expect(sendButton()!.disabled).toBe(true);
    await later(CANVAS_SEND_ARM_DELAY_MS);
    expect(sendButton()!.disabled).toBe(false);
    await later(CANVAS_UNDO_DELAY_MS * 2);
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => sendButton()!.click());
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toMatchObject({
      [CANVAS_RESPONSE_KEY]: { canvas_event_id: '$request', label: 'Pro plan' },
    });
    expect(sendButton()).toBeNull();
    await act(async () => requests.shift()?.resolve({ event_id: '$answer' }));
    expect(status()).toMatch(/^Sent to .+: Pro plan$/);
  });

  it('auto-sends a focused wrapper-attested inline submission after 2.5 s, pauses on inspect, and cancels on Undo', async () => {
    render();
    const wrapper = frame().contentWindow!;
    const live = container.querySelector('[data-canvas-staged-live]')!;
    const gesture = (label: string, data: unknown) => {
      frame().focus();
      post(submit(true, label, data, true), wrapper);
    };
    expect(live.textContent).toBe('');

    // Unfocused wrapper gesture submission falls back to explicit confirm.
    post(submit(true, 'Unfocused', { plan: 'x' }, true), wrapper);
    expect(sendButton()!.textContent).toBe('Send');
    expect(sendButton()!.disabled).toBe(true);
    await act(async () => discardButton()!.click());
    await later(100);

    // 1. Focused gesture submission announces Undo and cancels on Undo click.
    gesture('Pro plan', { plan: 'pro' });
    expect(live.textContent).toContain('Use Undo to cancel.');
    expect(discardButton()?.textContent).toBe('Undo');
    expect(sendButton()!.textContent).toBe('Send now');
    expect(sendButton()!.disabled).toBe(false);
    await act(async () => discardButton()!.click());
    await later(CANVAS_UNDO_DELAY_MS);
    expect(sendMessage).not.toHaveBeenCalled();

    // 2. After cooldown expires, opening Data pauses the countdown until Send now is clicked.
    await later(CANVAS_GESTURE_COOLDOWN_MS);
    gesture('Basic plan', { plan: 'basic' });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-canvas-inspect]')!.click()
    );
    expect(container.querySelector('pre')?.textContent).toContain('"plan": "basic"');
    expect(container.textContent).toContain('Send to');
    await later(CANVAS_UNDO_DELAY_MS * 2);
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => sendButton()!.click());
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await act(async () => requests.shift()?.resolve({ event_id: '$answer1' }));

    // 3. After cooldown expires, leaving a focused gesture submission alone auto-sends at 2.5 s.
    await later(CANVAS_GESTURE_COOLDOWN_MS);
    gesture('Auto plan', { plan: 'auto' });
    await later(CANVAS_UNDO_DELAY_MS);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]![1]).toMatchObject({
      [CANVAS_RESPONSE_KEY]: { canvas_event_id: '$request', label: 'Auto plan' },
    });
  });

  it('blocks Full thread steps while either a timeline or folded panel answer is staged', async () => {
    stubResizeObserver();
    const work = createUnsavedAnswers();
    const inlineRequest = event();
    const panelRequest = makeUiEvent({ action: 'show_canvas', canvas }, { event_id: '$panel' });
    const step = vi.fn(() => true);
    const draw = (layout: PanelFrame['layout']) =>
      render(inlineRequest, true, false, {
        wrap: (inline) => (
          <UnsavedAnswersContext value={work}>
            <ThreadBannerStepShortcuts editingTitle={false} step={step} />
            {inline}
            <PanelFrameProvider value={{ label: 'Canvas', layout, setLayout: vi.fn() }}>
              <RoomCanvasPanel
                mx={fixture.mx}
                room={fixture.room}
                event={panelRequest}
                fullWidth={false}
                libraries={false}
                onClose={vi.fn()}
              />
            </PanelFrameProvider>
          </UnsavedAnswersContext>
        ),
      });
    const nextShortcut = () => runShortcut('nextThread', new KeyboardEvent('keydown'));

    draw('beside');
    expect(nextShortcut()).toBe(true);
    step.mockClear();
    frame().focus();
    let tookShortcut = false;
    act(() => {
      post(submit(true, 'Inline answer', { inline: true }, true), frame().contentWindow!);
      // The key can arrive before React renders the pending state.
      tookShortcut = nextShortcut();
    });
    expect(discardButton()?.textContent).toBe('Undo');
    expect(tookShortcut).toBe(false);
    const panelFrame = container.querySelector<HTMLIFrameElement>('aside iframe')!;
    panelFrame.focus();
    post(submit(true, 'Panel answer', { panel: true }, true), panelFrame.contentWindow!);
    draw('folded');
    expect(container.querySelector('[data-folded="true"] iframe')).toBe(panelFrame);
    act(() => discardButton()!.click());
    expect(runShortcut('previousThread', new KeyboardEvent('keydown'))).toBe(false);
    expect(step).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    await later(CANVAS_UNDO_DELAY_MS);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toMatchObject({
      [CANVAS_RESPONSE_KEY]: { label: 'Panel answer' },
    });
    expect(nextShortcut()).toBe(true);
    expect(step).toHaveBeenCalledExactlyOnceWith(1);
  });

  it.each(['submission', 'link'])(
    'requires explicit Send after a %s arrives first from a link click',
    async (first) => {
      render();
      const source = frame().contentWindow!;
      const href = 'https://example.org/field-notes';
      const link = { type: CANVAS_LINK_MESSAGE, version: 1, href, userGesture: true };
      const answer = submit(true, 'Pro plan', { plan: 'pro' }, true);
      frame().focus();

      // One anchor click can both submit an answer and ask to open a link.
      if (first === 'submission') {
        post(answer, source);
        expect(container.querySelector('[data-auto-send]')).not.toBeNull();
        post(link, source);
      } else {
        act(() => {
          for (const data of [link, answer]) {
            window.dispatchEvent(new MessageEvent('message', { data, origin: 'null', source }));
          }
        });
      }

      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain(href);
      await later(CANVAS_UNDO_DELAY_MS + 1);
      expect(sendMessage).not.toHaveBeenCalled();

      const cancel = [...dialog.querySelectorAll('button')].find(
        (btn) => btn.textContent === 'Cancel'
      );
      act(() => cancel!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(discardButton()?.textContent).toBe('Undo');
      await later(CANVAS_UNDO_DELAY_MS + 1);
      expect(sendMessage).not.toHaveBeenCalled();
      act(() => sendButton()!.click());
      expect(sendMessage).toHaveBeenCalledTimes(1);
    }
  );

  it('saves what the user enters without restarting the page, and starts from it again', () => {
    render();
    const shown = frame();
    save('{"step":3}', true);
    expect(saved.value).toEqual({ json: '{"step":3}' });
    expect(frame()).toBe(shown);
    // Scrolling away unmounts the row; scrolling back starts the page from what it saved.
    act(() => root.render(<></>));
    render();
    expect(pageSource()).toContain('{\\"step\\":3}');
  });

  it('waits for the saved state before it starts the page', () => {
    saved.ready = false;
    render();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading panel…');
    saved.ready = true;
    render();
    expect(frame()).not.toBeNull();
  });

  it("shares only the user's own changes, and says so before they type", () => {
    render(makeUiEvent({ action: 'show_canvas', inline: true, canvas, share_state: true }));
    expect(shares.enabled.at(-1)).toBe(true);
    // The notice comes before the page, so the user reads it before typing.
    const notice = container.querySelector('[data-canvas-shared]')!;
    expect(notice.compareDocumentPosition(frame()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // What the page saves before the user works in it is not theirs to share, as in the panel.
    save('{"defaults":true}', false);
    expect(shares.saves).toEqual([]);
    expect(saved.value).toEqual({ json: '{"defaults":true}' });
    save('{"step":3}', true);
    expect(shares.saves).toEqual([{ json: '{"step":3}' }]);
    act(() => root.render(<></>));
    shares.enabled = [];
    render();
    expect(shares.enabled.every((enabled) => !enabled)).toBe(true);
    expect(container.querySelector('[data-canvas-shared]')).toBeNull();
  });

  it('lets the user tell the agent about an error the page reported', async () => {
    render();
    post({ type: 'mindroom.canvas.error', version: 1, message: 'Chart is not defined' });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Chart is not defined'
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-canvas-report]')!.click()
    );
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1].body).toContain('Canvas error ($request');
  });

  it.for([
    { framed: false, handoff: 'Load update' },
    { framed: true, handoff: 'Load update' },
    { framed: true, handoff: 'remount' },
  ])(
    'keeps the displayed title, layout and thread author line until $handoff (framed: $framed)',
    ({ framed, handoff }) => {
      stubResizeObserver();
      const base = makeUiEvent({
        action: 'show_canvas',
        inline: true,
        canvas: { ...canvas, ...(framed && { width: 960 }) },
      });
      const relation = {
        rel_type: 'm.thread',
        event_id: '$thread',
        'm.in_reply_to': { event_id: '$prompt' },
      };
      const request = new MatrixEvent({
        ...base.event,
        content: { ...base.getOriginalContent(), 'm.relates_to': relation },
      });
      const prose = new MatrixEvent({
        ...base.event,
        event_id: '$prose',
        origin_server_ts: request.getTs() - 23_000,
        content: { msgtype: 'm.text', body: 'Here is the design.', 'm.relates_to': relation },
      });
      const metadata = new MatrixEvent({
        ...prose.event,
        event_id: '$prose-edit',
        origin_server_ts: prose.getTs() + 1_000,
        content: {
          msgtype: 'm.text',
          body: '* Here is the revised design.',
          'm.relates_to': { rel_type: 'm.replace', event_id: '$prose' },
          'm.new_content': { msgtype: 'm.text', body: 'Here is the revised design.' },
        },
      });
      const events = [prose, metadata, request];
      const renderRow = (mounted = true) =>
        render(request, true, false, {
          wrap: (inline) => (
            <ThreadCanvasRow events={events}>{mounted ? inline : null}</ThreadCanvasRow>
          ),
        });
      const hasAuthor = () => container.querySelector('header')?.textContent === agentId;
      renderRow();
      const shown = frame();
      const shell = shown.closest(inlineCard);
      expect(hasAuthor()).toBe(framed);
      post(submit());
      expect(sendButton()).not.toBeNull();
      act(() => request.makeReplaced(edit(request, '<p>Latest</p>', framed ? undefined : 960)));
      renderRow();
      expect(frame()).toBe(shown);
      expect(shell?.getAttribute('aria-label')).toBe(canvas.title);
      expect(!!shell?.querySelector('[data-canvas-notice-title]')).toBe(framed);
      expect(hasAuthor()).toBe(framed);
      expect(container.textContent).toContain('updated this page.');
      // The staged answer was for the page before the update.
      expect(sendButton()).toBeNull();
      if (handoff === 'remount') {
        renderRow(false);
        expect(hasAuthor()).toBe(!framed);
        renderRow();
        expect(frame().srcdoc).toContain('Latest');
        expect(hasAuthor()).toBe(!framed);
        return;
      }
      const loadUpdate = buttonNamed('Load update')!;
      expect(loadUpdate.hasAttribute('data-message-disclosure-toggle')).toBe(true);
      act(() => loadUpdate.click());
      expect(frame()).not.toBe(shown);
      expect(frame().srcdoc).toContain('Latest');
      expect(frame().closest(inlineCard)).toBe(shell);
      expect(cardCount).toBe(1);
      expect(shell?.getAttribute('aria-label')).toBe('Step 2');
      expect(hasAuthor()).toBe(!framed);
      const title = shell?.querySelector('[data-canvas-notice-title] [data-own-direction]');
      if (framed) {
        expect(title).toBeNull();
      } else {
        expect(title?.textContent).toBe('Step 2');
        expect(title?.getAttribute('dir')).toBe('auto');
        expect(
          title!.compareDocumentPosition(frame()) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
      }
    }
  );

  it.for(['Open canvas', 'disclosure'])('keeps %s focused across an idle width edit', (control) => {
    stubResizeObserver();
    const request = event();
    const read = (e: MatrixEvent) => readChatUiAction(e, fixture.mx.getSafeUserId(), fixture.room);
    const button = () =>
      control === 'Open canvas'
        ? buttonNamed(control)
        : container.querySelector<HTMLButtonElement>(
            'button[aria-label^="Interactive panel from"]'
          );
    render(request, true, false, { read });
    act(() => button()!.focus());
    act(() => request.makeReplaced(edit(request, '<p>Wide</p>', 960)));
    expect(frame().style.width).toBe('960px');
    expect(document.activeElement?.isSameNode(button() ?? null)).toBe(true);
  });

  it('names the panel instead of running a second copy while the panel shows the canvas', () => {
    const request = event();
    const read = (e: MatrixEvent) => readChatUiAction(e, fixture.mx.getSafeUserId(), fixture.room);
    render(request, true, false, { read });
    act(() => buttonNamed('Open canvas')!.focus());
    render(request, true, false, { read, openCanvasId: '$request' });
    expectCard('[data-canvas-in-panel]');
    expect(container.querySelector(inlineCard)?.getAttribute('aria-label')).toBe(canvas.title);
    expect(container.querySelector('[data-canvas-notice-title]')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-canvas-in-panel]')?.textContent).toBe(
      'Shown in the panel'
    );
    expect(document.activeElement).toBe(buttonNamed('Open canvas'));
    // Closing the panel starts the page again, from what the panel saved.
    saved.value = { json: '{"step":4}' };
    render(request, true, false, { read });
    expect(pageSource()).toContain('{\\"step\\":4}');
    expect(document.activeElement).toBe(buttonNamed('Open canvas'));
  });

  it('does not restore focus later when a replacement Open button was disabled', () => {
    const request = event();
    const read = (e: MatrixEvent) => readChatUiAction(e, fixture.mx.getSafeUserId(), fixture.room);
    render(request, true, false, { read });
    act(() => buttonNamed('Open canvas')!.focus());
    render(request, true, false, {
      read,
      openCanvasId: '$request',
      unavailable: () => 'End the call to open interactive panels.',
    });
    expect(buttonNamed('Open canvas')?.disabled).toBe(true);
    expect(document.activeElement).toBe(document.body);
    render(request, true, false, { read, openCanvasId: '$request' });
    expect(buttonNamed('Open canvas')?.disabled).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it('finishes sending a large answer after its row scrolled away', async () => {
    let finishUpload: () => void = () => undefined;
    vi.spyOn(fixture.mx, 'uploadContent').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = () => resolve({ content_uri: 'mxc://example.org/answer' });
        }) as never
    );
    render();
    post(submit(true, 'Draft', { text: 'A long paragraph. '.repeat(4000) }));
    await later(CANVAS_SEND_ARM_DELAY_MS);
    await act(async () => sendButton()!.click());
    expect(sendMessage).not.toHaveBeenCalled();
    act(() => root.render(<></>));
    await act(async () => finishUpload());
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toMatchObject({
      msgtype: 'm.file',
      url: 'mxc://example.org/answer',
      [CANVAS_RESPONSE_KEY]: { canvas_event_id: '$request', label: 'Draft' },
    });
  });

  it.each(['row eviction', 'panel handoff', 'leaving the timeline'])(
    'finishes a confirmed bound canvas upload after %s',
    async (change) => {
      const { evict, renderRow } = boundCanvas();
      const finishUpload = await startLongAnswer();
      if (change === 'row eviction') evict();
      else
        renderRow(true, true, {
          panel: change === 'panel handoff',
          timeline: change === 'panel handoff',
        });
      expect(frame()).toBeNull();
      expect(container.querySelector('[data-auto-send]')).toBeNull();
      if (change === 'panel handoff')
        expect(container.querySelector('[data-canvas-in-panel]')).not.toBeNull();
      await finishUpload();
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0]![1]).toMatchObject({
        msgtype: 'm.file',
        url: 'mxc://example.org/answer',
        [CANVAS_RESPONSE_KEY]: { canvas_event_id: '$request', label: 'Draft' },
      });
      expect(status()).toBe('');
    }
  );

  it('retries a bound upload refused in the panel against the original revision', async () => {
    const { request, renderRow } = boundCanvas();
    const finish = await startLongAnswer();
    renderRow(true, true, { panel: true });
    await finish(new Error('File too large'));
    expect(frame()).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
    act(() => request.makeReplaced(edit(request, '<p>New revision</p>')));
    renderRow(true);
    expect(pageSource()).toContain('New revision');
    expect(status()).toBe('Could not send your response. Try again.');
    vi.spyOn(fixture.mx, 'uploadContent').mockResolvedValueOnce({
      content_uri: 'mxc://example.org/retried',
    });
    await act(async () => sendButton()!.click());
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      fixture.room.roomId,
      expect.objectContaining({
        url: 'mxc://example.org/retried',
        [CANVAS_RESPONSE_KEY]: {
          version: 1,
          canvas_event_id: '$request',
          canvas_revision_event_id: '$request',
          agent_user_id: agentId,
          label: 'Draft',
        },
      }),
      expect.any(String)
    );
  });

  it('recovers offscreen refusals without releasing work in the new page', async () => {
    const { request, evict, renderRow } = boundCanvas();
    const finish = await startLongAnswer();
    evict();
    await finish(new Error('File too large'));
    expect(frame()).toBeNull();
    renderRow(true);
    expect(status()).toBe('Could not send your response. Try again.');
    evict();
    renderRow(true);
    expect(status()).toBe('Could not send your response. Try again.');

    // Work in a custom control that does not save or submit anything to the host.
    const fresh = frame();
    const send = sendButton()!;
    act(() => {
      fresh.focus();
      window.dispatchEvent(new Event('blur'));
      send.focus();
    });
    expect(document.activeElement).toBe(send);
    vi.spyOn(fixture.mx, 'uploadContent').mockResolvedValueOnce({
      content_uri: 'mxc://example.org/retried',
    });
    await act(async () => send.click());
    expect(sendMessage).toHaveBeenCalledTimes(1);
    act(() => request.makeReplaced(edit(request, '<p>New revision</p>')));
    expect(buttonNamed('Load update')).toBeDefined();
    expect(frame()).toBe(fresh);
  });

  it('lets thread shortcuts step while a removed placement waits for its offscreen notice', async () => {
    const { renderRow } = boundCanvas();
    const next = () => runShortcut('nextThread', new KeyboardEvent('keydown'));
    frame().focus();
    post(submit(true, 'Draft', { plan: 'pro' }, true), frame().contentWindow!);
    expect(next()).toBe(false);
    renderRow(true, true, { removed: true });
    expect(frame()).toBeNull();
    expect(next()).toBe(true);
    await later(CANVAS_UNDO_DELAY_MS);
    expect(sendMessage).not.toHaveBeenCalled();
    renderRow(true, true, { removed: true, notice: true });
    expect(sendButton()?.textContent).toBe('Send now');
    expect(container.querySelector('[data-auto-send]')).toBeNull();
    expect(next()).toBe(false);
  });

  it('does not start a countdown or send from a hidden bound canvas slot', async () => {
    const { location } = boundCanvas();
    const slot = location();
    if (typeof slot !== 'object') throw new Error('Missing canvas slot');
    frame().focus();
    slot.node.style.visibility = 'hidden';
    post(submit(true, 'Draft', { plan: 'pro' }, true), frame().contentWindow!);
    expect(container.querySelector('[data-auto-send]')).toBeNull();
    act(() => sendButton()!.click());
    await later(CANVAS_UNDO_DELAY_MS);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'redacted', 'ignored', 'left', 'signed out'])(
    'does not finish an evicted bound canvas upload when %s',
    async (change) => {
      const { request, evict, renderRow } = boundCanvas();
      const finishUpload = await startLongAnswer();
      if (change === 'left' || change === 'signed out') renderRow(true, true, { timeline: false });
      else evict();
      if (change === 'disabled') {
        renderRow(false, false);
      } else if (change === 'redacted') {
        const redaction = makeUiEvent({}, { type: 'm.room.redaction', event_id: '$redact' });
        await act(async () => request.makeRedacted(redaction, fixture.room));
      } else if (change === 'ignored') {
        vi.spyOn(fixture.mx, 'isUserIgnored').mockImplementation((id) => id === agentId);
      } else if (change === 'signed out') {
        markClientDeactivated(fixture.mx);
      } else {
        fixture.room.updateMyMembership(KnownMembership.Leave);
      }
      await finishUpload();
      expect(sendMessage).not.toHaveBeenCalled();
    }
  );

  it('can discard a pending bound canvas upload after its answer row returns', async () => {
    const { evict, renderRow } = boundCanvas();
    const finishUpload = await startLongAnswer();
    evict();
    renderRow(true);
    expect(discardButton()?.textContent).toBe('Discard');
    act(() => discardButton()!.click());
    await finishUpload();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(status()).toBe('');
  });

  it('keeps Discard for the new host when a detached host finishes its upload', async () => {
    const { evict, renderRow } = boundCanvas();
    const finishFirst = await startLongAnswer('First');
    renderRow(true, true, { panel: true });
    renderRow(true);
    expect(discardButton()).toBeNull();
    const finishSecond = await startLongAnswer('Second');

    await finishFirst();
    expect(sendMessage.mock.calls[0]?.[1]).toMatchObject({
      [CANVAS_RESPONSE_KEY]: { label: 'First' },
    });
    evict();
    renderRow(true);
    expect(discardButton()?.textContent).toBe('Discard');
    act(() => discardButton()!.click());
    await finishSecond();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer staged answer when the detached upload is refused', async () => {
    const { renderRow } = boundCanvas();
    const finish = await startLongAnswer('First');
    renderRow(true, true, { panel: true });
    renderRow(true);
    post(submit(true, 'Second'));
    await finish(new Error('File too large'));
    expect(status()).toBe('');
    expect(container.querySelector('[data-canvas-staged-headline]')?.textContent).toContain('Second');
    act(() => discardButton()!.click());
    expect(status()).toBe('Could not send your response. Try again.');
    expect(container.querySelector('[data-canvas-staged-headline]')?.textContent).toContain('First');
    act(() => discardButton()!.click());
    renderRow(true, true, { panel: true });
    renderRow(true);
    expect(sendButton()).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('rechecks standalone retry authority before upload and before SDK send', async () => {
    fixture.room.updateMyMembership(KnownMembership.Join);
    const request = event();
    render(request);
    const fail = await startLongAnswer();
    render(request, true, false, { openCanvasId: '$request' });
    await fail(new Error('File too large'));
    render(request);
    expect(status()).toBe('Could not send your response. Try again.');

    const { upload, finish } = holdUpload();
    fixture.room.updateMyMembership(KnownMembership.Leave);
    await act(async () => sendButton()!.click());
    expect(upload).toHaveBeenCalledTimes(1);
    fixture.room.updateMyMembership(KnownMembership.Join);
    await act(async () => sendButton()!.click());
    expect(upload).toHaveBeenCalledTimes(2);

    const redaction = makeUiEvent({}, { type: 'm.room.redaction', event_id: '$redact' });
    await act(async () => request.makeRedacted(redaction, fixture.room));
    expect(frame()).toBeNull();
    await finish();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('keeps an answer still uploading, and its Discard, when the page starts again', async () => {
    let failUpload: () => void = () => undefined;
    vi.spyOn(fixture.mx, 'uploadContent').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failUpload = () => reject(new Error('offline'));
        }) as never
    );
    const request = event();
    render(request);
    post(submit(true, 'Draft', { text: 'A long paragraph. '.repeat(4000) }));
    await later(CANVAS_SEND_ARM_DELAY_MS);
    await act(async () => sendButton()!.click());
    const first = frame();
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'mindroom.canvas.escaped' },
          source: first.contentWindow,
          origin: 'null',
        })
      );
    });
    expect(frame()).not.toBe(first);
    expect(discardButton()).not.toBeNull();
    expect(container.textContent).toContain('Draft');
    // The upload fails: the answer is still there to send again.
    await act(async () => failUpload());
    expect(status()).toBe('Could not send your response. Try again.');
    expect(sendButton()!.disabled).toBe(false);
    render(request, true, false, { openCanvasId: '$request' });
    render(request);
    expect(status()).toBe('Could not send your response. Try again.');
    expect(sendButton()!.disabled).toBe(false);
  });

  it('takes an answer that comes right after a size report', () => {
    render();
    post({ type: 'mindroom.canvas.size', version: 1, height: 300 });
    post(submit());
    expect(sendButton()).not.toBeNull();
  });

  it('keeps an answer staged while a held update finishes downloading', async () => {
    let finish: (html: string) => void = () => undefined;
    download.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = (html) => resolve({ text: () => Promise.resolve(html) });
        })
    );
    const request = event();
    render(request);
    post(submit(true, 'First'));
    const uploaded = new MatrixEvent({
      event_id: '$edit',
      sender: request.getSender(),
      type: 'm.room.message',
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: request.getId() },
        'm.new_content': {
          ...request.getOriginalContent(),
          'io.mindroom.ui_action': {
            ...request.getOriginalContent()['io.mindroom.ui_action'],
            canvas: {
              title: 'Step 2',
              document: { mimetype: 'text/html', size: 40, url: 'mxc://example.org/step' },
            },
          },
        },
      },
    });
    act(() => request.makeReplaced(uploaded));
    expect(container.textContent).toContain('updated this page.');
    expect(sendButton()).toBeNull();
    // The user answers again on the page still shown; the update's download then finishes.
    await later();
    post(submit(true, 'Second'));
    expect(container.textContent).toContain('Second');
    await act(async () => finish('<p>Step 2</p>'));
    expect(container.textContent).toContain('Second');
    expect(sendButton()).not.toBeNull();
    expect(container.textContent).toContain('updated this page.');
  });

  it('starts an escaped page again from what it saved since, without its staged answer', () => {
    render();
    save('{"step":5}', true);
    post(submit());
    expect(sendButton()).not.toBeNull();
    const first = frame();
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'mindroom.canvas.escaped' },
          source: first.contentWindow,
          origin: 'null',
        })
      );
    });
    expect(frame()).not.toBe(first);
    expect(pageSource()).toContain('{\\"step\\":5}');
    expect(sendButton()).toBeNull();
  });

  it.each([960, undefined])(
    'keeps the placed Find caption while a revision is held (width: %s)',
    (width) => {
      stubResizeObserver();
      const request = makeUiEvent({
        action: 'show_canvas',
        inline: true,
        canvas,
        reply_id: 'reply',
      });
      const eventId = request.getId()!;
      const placement = {
        byReply: new Map<string, ReadonlyMap<string, MatrixEvent>>(),
        notices: new Map([[eventId, request]]),
        slots: createCanvasPlacementSlots(),
      };
      const reportHeldFraming = vi.fn();
      const view = (placed: boolean) =>
        render(request, true, false, {
          wrap: (notice) => (
            <HeldInlineCanvasFramingContext value={reportHeldFraming}>
              <InlineCanvasPlacementContext value={placement}>
                {placed ? (
                  <InlineCanvasAnswerSlot eventId={eventId} label="Canvas" fallback={null} />
                ) : (
                  notice
                )}
                <InlineCanvasOwners />
              </InlineCanvasPlacementContext>
            </HeldInlineCanvasFramingContext>
          ),
        });
      view(true);
      const caption = () => container.querySelector<HTMLElement>('[data-find-active-only]');
      expect.soft(caption()?.textContent).toBe(canvas.title);
      expect(caption()?.hidden).toBe(true);
      act(() => frame().focus());
      act(() => request.makeReplaced(edit(request, '<p>Latest</p>', width)));
      expect(buttonNamed('Load update')).toBeDefined();
      expect.soft(caption()?.textContent).toBe(canvas.title);
      expect(reportHeldFraming).not.toHaveBeenCalled();

      if (width === undefined) {
        act(() => buttonNamed('Load update')!.click());
        expect(caption()?.textContent).toBe('Step 2');
        expect(caption()?.hidden).toBe(true);
        return;
      }

      view(false);
      expect(reportHeldFraming).toHaveBeenLastCalledWith(request, false);
      act(() => buttonNamed('Load update')!.click());
      expect(reportHeldFraming).toHaveBeenLastCalledWith(request, undefined);
    }
  );

  it('still offers a held update after the page it holds starts again', () => {
    const request = event();
    render(request);
    post(submit());
    act(() => request.makeReplaced(edit(request, '<p>Latest</p>')));
    expect(container.textContent).toContain('updated this page.');
    const first = frame();
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'mindroom.canvas.escaped' },
          source: first.contentWindow,
          origin: 'null',
        })
      );
    });
    expect(frame()).not.toBe(first);
    expect(container.textContent).toContain('updated this page.');
    act(() => buttonNamed('Load update')!.click());
    expect(frame().srcdoc).toContain('Latest');
  });

  it('remounts and posts the updated document in the desktop shell when remoteAssets flips', () => {
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { onShellEvent: () => () => undefined },
    });
    try {
      const request = event();
      render(request, true, false);
      const first = frame();
      expect(first.getAttribute('src')).toBe('/canvas-frame.html');
      const postFirst = vi.fn();
      const winFirst = { postMessage: postFirst } as unknown as Window;
      Object.defineProperty(first, 'contentWindow', { configurable: true, value: winFirst });
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: 'canvas-frame-ready',
            source: winFirst,
            origin: 'null',
          })
        );
      });
      expect(postFirst).toHaveBeenCalledTimes(1);
      expect(String(postFirst.mock.calls[0]?.[0])).not.toContain('img-src data: blob: https:');

      render(request, true, true);
      const second = frame();
      expect(second).not.toBe(first);
      const postSecond = vi.fn();
      const winSecond = { postMessage: postSecond } as unknown as Window;
      Object.defineProperty(second, 'contentWindow', { configurable: true, value: winSecond });
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: 'canvas-frame-ready',
            source: winSecond,
            origin: 'null',
          })
        );
      });
      expect(postSecond).toHaveBeenCalledTimes(1);
      expect(String(postSecond.mock.calls[0]?.[0])).toContain('img-src data: blob: https:');
    } finally {
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });
});
