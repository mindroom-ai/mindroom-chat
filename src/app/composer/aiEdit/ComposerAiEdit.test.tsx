// @vitest-environment jsdom
import { act, Profiler, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { createEditor, Transforms, type Descendant, type Range } from 'slate';
import { withHistory } from 'slate-history';
import { Editable, ReactEditor, Slate, withReact } from 'slate-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientSessions, MindroomServerError } from '../../computer/clientSessions';
import { MindroomTransport } from '../../computer/mindroomTransport';
import {
  matrixPeerKey,
  responseTargetKeys,
  type MindroomFetch,
  type MindroomRequestInit,
} from '../../lib/mindroomHttp';
import {
  ConversationDraftViewContext,
  createComposerWorkSignal,
} from '../../navigation/conversationView';
import {
  createUnsavedAnswers,
  UnsavedAnswersContext,
} from '../../navigation/unsavedMessageAnswers';
import { usesCommandKey } from '../../shortcuts/shortcuts';
import { runShortcut } from '../../shortcuts/useShortcut';
import { ThreadBannerStepShortcuts } from '../../threads/ThreadBannerChrome';
import { toPlainText } from '../../editor/output';
import { BlockType } from '../../editor/types';
import { beginLiveCapture, instructionMicAtom, parkLiveCapture } from '../capture/liveCapture';
import { PRESS_SETTLE_MS } from '../composerExpansion';
import type {
  DictationCaptureFactory,
  DictationCaptureHandle,
} from '../dictation/dictationAudioCapture';
import type { DictationTranscriber } from '../dictation/dictationSession';
import { DICTATION_SAMPLE_RATE } from '../dictation/dictationSegmenter';
import { composerReplyDraftAtom, composerUploadItemsAtom } from '../roomInputDrafts';
import { useReportComposerWork } from '../useReportComposerWork';
import { AiEditSelectionPill, AiEditSparkle, ComposerAiEdit } from './ComposerAiEdit';
import { Anchor, Docked, PhoneSelection } from './ComposerAiEdit.css';
import { useComposerAiEdit } from './useComposerAiEdit';
import { STATUS_TTL, TRANSIENT_STATUS_TTL } from './api';

const WRITER = 'https://writer.example.org';
const { send, capture, mockSessions } = vi.hoisted(() => {
  const send = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
  return {
    send,
    capture: vi.fn<DictationCaptureFactory>(),
    mockSessions: new Map<string, MindroomFetch>(),
  };
});
let fallback = false;
let noRoomRoute: 'unavailable' | 'untrusted' | undefined;
const transportFor = (url: string) => {
  const transport = mockSessions.get(url) ?? { send };
  mockSessions.set(url, transport);
  return transport;
};
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: () => ({
    transport: fallback || noRoomRoute ? undefined : transportFor(WRITER),
    hasAgent: !fallback,
    unavailable: noRoomRoute === 'unavailable',
    pending: false,
  }),
}));
vi.mock('../../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({ urls: ['https://instance.example.org'] }),
}));
vi.mock('../../computer/mindroomTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../computer/mindroomTransport')>()),
  directMindroomTransport: (_mx: unknown, url: string) => transportFor(url),
}));
vi.mock('../dictation/dictationAudioCapture', () => ({
  createDefaultDictationCaptureFactory: () => capture,
}));
vi.mock('../../ui/IconTooltip', () => ({
  IconTooltip: ({ children }: { children: (ref: () => void) => React.ReactNode }) =>
    children(() => undefined),
}));

// Slate checks the property before dispatching shortcuts; jsdom only implements the attribute.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

const enabled = {
  enabled: true,
  model: 'writer',
  max_text_chars: 8000,
  max_instruction_chars: 500,
};
const answer = (text: string) => Response.json({ text, model: 'writer' });
const stableClient = {};
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => stableClient }));
let host: HTMLDivElement;
let root: Root;
let nextRoom = 0;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  send.mockReset();
  mockSessions.clear();
  capture.mockReset();
  fallback = false;
  noRoomRoute = undefined;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const setDomRange = (editor: ReactEditor, range: Range) => {
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(ReactEditor.toDOMRange(editor, range));
  document.dispatchEvent(new Event('selectionchange'));
};

async function mount({
  text = 'A rough sentence.',
  status = Response.json(enabled),
  voice,
  phone = true,
  hasFloatingUploadBoard = false,
  statusProbe,
  initialDraft,
  ownerKey,
  recipientId,
  next,
}: {
  text?: string;
  status?: Response;
  voice?: DictationTranscriber;
  phone?: boolean;
  hasFloatingUploadBoard?: boolean;
  statusProbe?: () => Response | Promise<Response>;
  initialDraft?: Descendant[];
  ownerKey?: string;
  recipientId?: string;
  next?: () => boolean;
} = {}) {
  const roomId = `!room${++nextRoom}:example.org`;
  send.mockImplementation(async (path) => {
    if (path.includes('/status')) return statusProbe?.() ?? status.clone();
    throw new Error('Unexpected rewrite');
  });
  const store = createStore();
  const unsavedWork = createUnsavedAnswers();
  const editor = withHistory(withReact(createEditor()));
  const draft: Descendant[] = initialDraft ?? [{ type: BlockType.Paragraph, children: [{ text }] }];
  const sent = vi.fn<(body: string) => void>();
  const pillRendered = vi.fn();
  const draftView = next
    ? { view: 'app-thread', composerWork: createComposerWorkSignal() }
    : undefined;
  function Harness({
    id,
    autocomplete,
    recipient,
    phoneLayout,
    hidden,
  }: {
    id: string;
    autocomplete: boolean;
    recipient?: string;
    phoneLayout: boolean;
    hidden: boolean;
  }) {
    const container = useRef<HTMLDivElement>(null);
    const ai = useComposerAiEdit({
      editor,
      roomId: id,
      ownerKey: ownerKey ?? id,
      recipientId: recipient,
      hidden,
      autocomplete,
      phone: phoneLayout,
      trackSelectionRange: !phoneLayout,
      transcriber: voice ? () => voice : undefined,
    });
    useReportComposerWork(
      composerReplyDraftAtom(id, draftView?.view),
      composerUploadItemsAtom(id, draftView?.view),
      !!ai.panel
    );
    return (
      <div ref={container} className={Anchor}>
        {!ai.panel && ai.selection && (
          <Profiler id="selection-pill" onRender={pillRendered}>
            <AiEditSelectionPill
              ai={ai}
              editor={editor}
              root={container}
              range={ai.selection}
              phone={phoneLayout}
            />
          </Profiler>
        )}
        <ComposerAiEdit
          ai={ai}
          phone={phoneLayout}
          floating
          hasFloatingUploadBoard={hasFloatingUploadBoard}
        />
        <div>
          <Slate editor={editor} initialValue={draft} onChange={ai.onChange}>
            <ComposerAiEdit ai={ai} phone={phoneLayout} />
            <div data-composer-editor-scrollport>
              <Editable onKeyDown={ai.onKeyDown} scrollSelectionIntoView={() => undefined} />
            </div>
          </Slate>
        </div>
        <AiEditSparkle ai={ai} />
        <button
          type="button"
          onClick={() => {
            ai.clear();
            sent(toPlainText(editor.children));
          }}
        >
          Send
        </button>
      </div>
    );
  }
  const render = (
    id = roomId,
    autocomplete = false,
    recipient = recipientId,
    phoneLayout = phone,
    hidden = false
  ) =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <UnsavedAnswersContext value={unsavedWork}>
            <ConversationDraftViewContext value={draftView}>
              {next && <ThreadBannerStepShortcuts editingTitle={false} step={next} />}
              <Harness
                id={id}
                autocomplete={autocomplete}
                recipient={recipient}
                phoneLayout={phoneLayout}
                hidden={hidden}
              />
            </ConversationDraftViewContext>
          </UnsavedAnswersContext>
        </Provider>
      )
    );
  await render();
  const editable = host.querySelector<HTMLElement>('[contenteditable]')!;
  const selectRange = (range: Range) =>
    act(async () => {
      editable.focus();
      Transforms.select(editor, range);
      setDomRange(editor, range);
    });
  const select = (start: number, end: number) =>
    selectRange({ anchor: { path: [0, 0], offset: start }, focus: { path: [0, 0], offset: end } });
  const content = () => toPlainText(editor.children);
  return {
    editor,
    content,
    select,
    selectRange,
    editable,
    render,
    store,
    sent,
    pillRendered,
    roomId,
    draftView,
    unsavedWork,
  };
}
const find = (name: string) =>
  [...host.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name
  );
const click = (name: string) => act(async () => find(name)!.click());
const selectDom = (editable: HTMLElement, start: number, end: number) =>
  act(async () => {
    const text = editable.querySelector('[data-slate-string]')!.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, start, text, end);
    document.dispatchEvent(new Event('selectionchange'));
  });
const clearDomSelection = () => {
  window.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event('selectionchange'));
};
const touch = async (target: EventTarget, type: string, pointerId = 1) => {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerType: 'touch',
    pointerId,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
};
const key = (target: Element, name: string, options: KeyboardEventInit = {}) =>
  act(async () => {
    return target.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options })
    );
  });
const body = (nth = 0): unknown => {
  const call = send.mock.calls.filter(([path]) => path.endsWith('/rewrite'))[nth];
  return JSON.parse(String(call?.[1]?.body));
};

it.each(['direct', 'matrix'] as const)(
  'rewrites over Matrix after a %s status hit and direct VPN loss',
  async (statusCarrier) => {
    vi.useFakeTimers();
    const direct = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/client-sessions') {
        return Response.json({ session_token: 'session', expires_at: Date.now() / 1000 + 3600 });
      }
      if (init?.method === 'POST') throw new TypeError('Direct endpoint is still unreachable');
      if (statusCarrier === 'direct') {
        return Response.json(
          path === '/api/client-sessions/health' ? { status: 'ok', service: 'mindroom' } : enabled
        );
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    });
    const sessions = new ClientSessions({
      apiUrl: WRITER,
      request: direct,
      getOpenIdToken: async () => ({
        access_token: 'test',
        token_type: 'Bearer',
        matrix_server_name: 'example.org',
        expires_in: 60,
      }),
    });
    let statusTarget: string | undefined;
    const matrix = vi.fn<(path: string, init?: MindroomRequestInit) => Promise<Response>>(
      async (path) => {
        const url = new URL(path, WRITER);
        if (url.pathname.endsWith('/rewrite')) return answer('A clearer sentence.');
        const response = Response.json({ ...enabled, targetKey: 'ignored-wire-field' });
        statusTarget = matrixPeerKey(
          url.searchParams.get('room_id')!,
          '@mindroom_writer:example.org'
        );
        responseTargetKeys.set(response, statusTarget);
        return response;
      }
    );
    const transport = new MindroomTransport(WRITER, WRITER, sessions, {
      advertised: true,
      send: matrix,
    });
    mockSessions.set(WRITER, transport);
    try {
      const { content } = await mount();
      if (statusCarrier === 'matrix') {
        expect(find('AI edit')).toBeUndefined();
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
      }
      await click('AI edit');
      await click('Run');
      const rewrites = matrix.mock.calls.filter(([, init]) => init?.method === 'POST');
      expect(rewrites).toHaveLength(1);
      expect(rewrites[0]?.[0]).toBe('/api/composer/v1/rewrite');
      expect(rewrites[0]?.[1]?.idempotent).toBe(true);
      if (statusCarrier === 'matrix') {
        expect(statusTarget).toBeDefined();
        expect(rewrites[0]?.[1]?.targetKey).toBe(statusTarget);
      } else {
        expect(rewrites[0]?.[1]).not.toHaveProperty('targetKey');
        expect(new Headers(direct.mock.lastCall?.[1]?.headers).get('Authorization')).toBe(
          'Bearer session'
        );
      }
      expect(direct.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(
        statusCarrier === 'direct'
          ? [
              '/api/client-sessions/health',
              '/api/client-sessions',
              '/api/composer/v1/status',
              '/api/composer/v1/rewrite',
            ]
          : ['/api/client-sessions/health']
      );
      expect(content()).toBe('A clearer sentence.');
    } finally {
      transport.dispose();
    }
  }
);

it('fixes a phone selection, diffs it, retries the original, and undoes losslessly', async () => {
  const { content, select, editable, editor } = await mount();
  const editorFrame = editable.parentElement!.parentElement!;
  expect(find('Fix')).toBeUndefined();
  await select(2, 7);
  const selection = editor.selection;
  const anchor = host.querySelector('[aria-label="Selection"]')?.parentElement;
  expect(anchor).toBe(editorFrame.parentElement);
  expect(
    find('Fix')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  ).toBe(false);
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  send.mockReturnValueOnce(pending);
  await click('Fix');
  expect(body()).toMatchObject({
    mode: 'fix',
    target_text: 'rough',
    context_before: 'A ',
    context_after: ' sentence.',
  });
  expect(content()).toBe('A rough sentence.');
  expect(editor.selection).toEqual(selection);
  expect(window.getSelection()?.toString()).toBe('rough');
  const status = host.querySelector('[role="status"]');
  expect(status?.textContent).toBe('Rewriting…');
  const pendingGroup = find('Cancel')?.closest('[role="group"]');
  expect(pendingGroup?.contains(status)).toBe(true);
  expect(pendingGroup?.parentElement).toBe(anchor);
  await act(async () => resolve(answer('clean')));
  expect(content()).toBe('A clean sentence.');
  expect(host.textContent).toContain('Fix applied to selection');
  const review = find('Keep')?.closest('[role="group"]');
  expect(review?.parentElement).toBe(editorFrame);
  await click('Diff');
  expect(host.querySelector('del')?.textContent).toBe('rough');
  expect(host.querySelector('ins')?.textContent).toBe('clean');
  await click('Diff');
  expect(host.querySelector('del')).toBeNull();
  let finishRetry!: (response: Response) => void;
  send.mockReturnValueOnce(
    new Promise<Response>((done) => {
      finishRetry = done;
    })
  );
  await click('Retry');
  expect(body(1)).toEqual(body(0));
  expect(find('Cancel')?.closest('[role="group"]')).toBe(review);
  expect(content()).toBe('A clean sentence.');
  await act(async () => finishRetry(answer('clear')));
  expect(content()).toBe('A clear sentence.');
  await click('Undo');
  expect(content()).toBe('A rough sentence.');
  expect(host.textContent).not.toContain('applied to selection');
});

it('preserves a hanging paragraph break in Diff, Retry, Undo and Redo', async () => {
  const { editor, content, selectRange } = await mount({
    initialDraft: ['alpha', 'beta'].map((text) => ({
      type: BlockType.Paragraph,
      children: [{ text }],
    })),
  });
  await selectRange({ anchor: { path: [0, 0], offset: 0 }, focus: { path: [1, 0], offset: 0 } });
  send.mockResolvedValueOnce(answer('ALPHA')).mockResolvedValueOnce(answer('Alpha'));
  await click('Fix');
  expect(body()).toMatchObject({ target_text: 'alpha\n' });
  expect(content()).toBe('ALPHA\nbeta');
  await click('Diff');
  const deleted = host.querySelector('del');
  expect(deleted?.textContent).toBe('alpha');
  expect(deleted?.parentElement?.textContent).toBe('alphaALPHA\n');
  await click('Retry');
  expect(body(1)).toEqual(body());
  expect(content()).toBe('Alpha\nbeta');
  expect(editor.history.undos).toHaveLength(1);
  await click('Undo');
  expect(content()).toBe('alpha\nbeta');
  await act(async () => editor.redo());
  expect(content()).toBe('Alpha\nbeta');
});

it('routes Mod+Z from the focused Diff button to Slate instead of the global shortcut', async () => {
  const { content, select } = await mount();
  await select(2, 7);
  send.mockResolvedValueOnce(answer('clean'));
  await click('Fix');
  const diff = find('Diff')!;
  await act(async () => diff.focus());
  await click('Diff');
  expect(document.activeElement).toBe(diff);
  expect(host.querySelector('ins')?.textContent).toBe('clean');
  const globalUndo = vi.fn();
  window.addEventListener('keydown', globalUndo);
  try {
    await key(diff, 'z', { code: 'KeyZ', [usesCommandKey() ? 'metaKey' : 'ctrlKey']: true });
    expect(content()).toBe('A rough sentence.');
    expect(find('Diff')).toBeUndefined();
    expect(globalUndo).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', globalUndo);
  }
});

it.each([false, true])(
  'undoes a selection rewrite with a trailing newline (retry: %s)',
  async (retry) => {
    const { content, editor, select } = await mount();
    await select(2, 7);
    send.mockResolvedValueOnce(answer('clean\n')).mockResolvedValueOnce(answer('clear'));
    await click('Fix');
    expect(content()).toBe('A clean\n sentence.');
    if (retry) {
      await click('Retry');
      expect(body(1)).toEqual(body(0));
      expect(content()).toBe('A clear sentence.');
    }
    expect(editor.history.undos).toHaveLength(1);
    await click('Undo');
    expect(content()).toBe('A rough sentence.');
    expect(find('Undo')).toBeUndefined();
  }
);

it('retries a leading newline beside bold text from the original selection, with one Undo and Redo', async () => {
  const heading = { text: 'Title: ', bold: true };
  const original = [
    { type: BlockType.Paragraph, children: [heading, { text: 'rough sentence.' }] },
  ];
  const { editor, content, selectRange } = await mount({ initialDraft: original });
  await selectRange({ anchor: { path: [0, 1], offset: 0 }, focus: { path: [0, 1], offset: 5 } });
  send.mockResolvedValueOnce(answer('\nclean')).mockResolvedValueOnce(answer('polished'));
  await click('Fix');
  expect(content()).toBe('Title: \nclean sentence.');
  await click('Retry');
  expect(body(1)).toEqual(body(0));
  const polished = [
    { type: BlockType.Paragraph, children: [heading, { text: 'polished sentence.' }] },
  ];
  expect(editor.children).toEqual(polished);
  expect(editor.history.undos).toHaveLength(1);
  await click('Undo');
  expect(editor.children).toEqual(original);
  expect(editor.history.undos).toHaveLength(0);
  await act(async () => editor.redo());
  expect(editor.children).toEqual(polished);
});

it('floats above a selection in a 60px editor, falls below near the viewport top, and hides when scrolled out', async () => {
  const { select, editable, render } = await mount({ phone: false });
  const editorFrame = editable.parentElement!.parentElement!;
  const container = vi
    .spyOn(editorFrame.parentElement!, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(100, 100, 240, 64));
  const port = vi
    .spyOn(editable.parentElement!, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(120, 102, 210, 60));
  const rangeRect = vi.fn(() => new DOMRect(310, 106, 30, 18));
  const toDOMRange = ReactEditor.toDOMRange;
  vi.spyOn(ReactEditor, 'toDOMRange').mockImplementation((editor, range) => {
    const domRange = toDOMRange(editor, range);
    domRange.getBoundingClientRect = rangeRect;
    return domRange;
  });
  await select(2, 7);
  const pill = host.querySelector<HTMLElement>('[aria-label="Selection"]')!;
  expect(pill.parentElement).toBe(editorFrame.parentElement);
  Object.defineProperties(pill, { offsetWidth: { value: 100 }, offsetHeight: { value: 40 } });
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.visibility).toBe('visible');
  expect(pill.style.transform).toBe('translate(140px, -42px)'); // 8px above the selection's 106px top.

  rangeRect.mockReturnValue(new DOMRect(310, 80, 30, 18));
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.visibility).toBe('hidden');

  container.mockReturnValue(new DOMRect(100, 0, 240, 64));
  port.mockReturnValue(new DOMRect(120, 2, 210, 60));
  rangeRect.mockReturnValue(new DOMRect(120, 7, 30, 18));
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.visibility).toBe('visible');
  expect(pill.style.transform).toBe('translate(0px, 33px)'); // 8px below the selection's 25px bottom.
  expect(pill.style.maxInlineSize).not.toBe('');
  rangeRect.mockClear();
  await render(undefined, false, undefined, true);
  const phonePill = host.querySelector<HTMLElement>('[aria-label="Selection"]')!;
  expect(pill.isConnected).toBe(false);
  expect(phonePill.parentElement).toBe(editorFrame.parentElement);
  window.dispatchEvent(new Event('scroll'));
  expect(rangeRect).not.toHaveBeenCalled();
  expect(phonePill.style.transform).toBe('');
  expect(phonePill.style.visibility).toBe('');
  expect(phonePill.style.maxInlineSize).toBe('');
  await click('Prompt…');
  expect(phonePill.isConnected).toBe(false);
  expect(host.querySelector('input')?.closest('[role="group"]')?.parentElement).toBe(editorFrame);
});

it('hides the phone pill on blur without losing the Slate range, then shows it on reselection', async () => {
  vi.useFakeTimers();
  const { editor, editable, select } = await mount();
  const outside = host.appendChild(document.createElement('input'));
  await select(2, 7);
  const saved = editor.selection;
  const pill = find('Fix')!.closest('[role="group"]')!;

  await act(async () => outside.focus());
  expect(pill.isConnected).toBe(false);
  expect(editor.selection).toEqual(saved);

  await act(async () => {
    clearDomSelection();
    find('Send')!.focus();
    editable.focus();
  });
  expect(find('Fix')).toBeUndefined();
  await selectDom(editable, 2, 7);
  expect(find('Fix')).toBeDefined();
  await act(async () => clearDomSelection());
  expect(find('Fix')).toBeUndefined();
  expect(editor.selection).toEqual(saved);
});

it('does not show the phone pill if AI becomes available after the selection was dismissed', async () => {
  let resolveStatus!: (response: Response) => void;
  const pendingStatus = new Promise<Response>((resolve) => {
    resolveStatus = resolve;
  });
  const { editor, editable, select } = await mount({ statusProbe: () => pendingStatus });
  expect(find('AI edit')).toBeUndefined();
  await select(2, 7);
  const saved = editor.selection;
  expect(saved).not.toBeNull();
  expect(window.getSelection()?.toString()).toBe('rough');

  await act(async () => {
    editable.blur();
    clearDomSelection();
  });
  expect(document.activeElement).not.toBe(editable);
  expect(editor.selection).toEqual(saved);
  await act(async () => resolveStatus(Response.json(enabled)));
  expect(find('AI edit')).toBeDefined();
  expect(find('Fix')).toBeUndefined();
  expect(editor.selection).toEqual(saved);
});

it('does not bring back the dismissed phone pill when the conversation is uncovered', async () => {
  const { editor, select, render } = await mount();
  await select(2, 7);
  const saved = editor.selection!;
  const outside = find('Send')!;
  expect(find('Fix')).toBeDefined();

  await act(async () => outside.focus());
  expect(document.activeElement).toBe(outside);
  expect(find('Fix')).toBeUndefined();
  await render(undefined, false, undefined, true, true);
  expect(find('AI edit')).toBeUndefined();
  // Simulate a browser that leaves the DOM range in the editor after blur.
  await act(async () => setDomRange(editor, saved));
  expect(window.getSelection()?.toString()).toBe('rough');
  await render();
  expect(find('AI edit')).toBeDefined();
  expect(find('Fix')).toBeUndefined();
  expect(editor.selection).toEqual(saved);
});

it('keeps the phone pill usable when WebKit clears the selection on keyboard focus', async () => {
  vi.useFakeTimers();
  const { content, select } = await mount();
  await select(2, 7);
  const fix = find('Fix')!;
  const prompt = find('Prompt…')!;
  await act(async () => {
    fix.focus();
    // Slate's WebKit blur handler clears the DOM range and triggers selectionchange.
    clearDomSelection();
  });
  expect(fix.isConnected).toBe(true);
  expect(document.activeElement).toBe(fix);
  await act(async () => prompt.focus());
  expect(document.activeElement).toBe(prompt);

  await act(async () => find('Send')!.focus());
  expect(fix.isConnected).toBe(false);

  await select(2, 7);
  await act(async () => {
    find('Fix')!.focus();
    clearDomSelection();
  });
  send.mockResolvedValueOnce(answer('clean'));
  await click('Fix');
  expect(content()).toBe('A clean sentence.');
});

it('runs Fix when a phone press blurs the editor before the click', async () => {
  const { editable, select } = await mount();
  await select(2, 7);
  const fix = find('Fix')!;
  expect((await touch(fix, 'pointerdown')).defaultPrevented).toBe(true);
  await act(async () => {
    editable.blur();
    clearDomSelection();
  });
  await touch(window, 'pointerup');
  expect(fix.isConnected).toBe(true);

  send.mockResolvedValueOnce(answer('clean'));
  await act(async () => fix.click());
  expect(body()).toMatchObject({ mode: 'fix', target_text: 'rough' });
});

it.each(['pointerup', 'pointercancel'])(
  'hides the phone pill after %s without a click',
  async (end) => {
    vi.useFakeTimers();
    const { editable, select } = await mount();
    await select(2, 7);
    await touch(find('Fix')!, 'pointerdown');
    await act(async () => {
      editable.blur();
      clearDomSelection();
    });
    await touch(window, end, 2);
    await act(async () => {
      vi.advanceTimersByTime(PRESS_SETTLE_MS);
    });
    expect(find('Fix')).toBeDefined();
    await touch(window, end);
    expect(find('Fix')).toBeDefined();
    await act(async () => {
      vi.advanceTimersByTime(PRESS_SETTLE_MS);
    });
    expect(find('Fix')).toBeUndefined();
  }
);

it('hides after a phone press clears the DOM selection without blurring the editor', async () => {
  vi.useFakeTimers();
  const { editable, select, pillRendered } = await mount();
  await select(2, 7);
  pillRendered.mockClear();
  await touch(find('Fix')!, 'pointerdown');
  await act(async () => clearDomSelection());
  expect(document.activeElement).toBe(editable);
  await touch(window, 'pointerup');
  expect(find('Fix')).toBeDefined();
  expect(pillRendered).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTime(PRESS_SETTLE_MS));
  expect(document.activeElement).toBe(editable);
  expect(find('Fix')).toBeUndefined();
});

it('does not re-render the phone pill as selection handles move and Fix uses the live range', async () => {
  const { pillRendered, select } = await mount();
  await select(2, 7);
  expect(find('Fix')).toBeDefined();
  pillRendered.mockClear();
  await select(2, 12);
  await select(2, 16);
  expect(pillRendered).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(answer('clean phrase'));
  await click('Fix');
  expect(body()).toMatchObject({ mode: 'fix', target_text: 'rough sentence' });
});

it('positions the desktop pill using the latest range dragged on the phone', async () => {
  const { editor, select, render } = await mount();
  await select(2, 7);
  await select(2, 16);
  const toDOMRange = vi.spyOn(ReactEditor, 'toDOMRange');
  await render(undefined, false, undefined, false);
  toDOMRange.mockClear();
  window.dispatchEvent(new Event('scroll'));
  expect(toDOMRange).toHaveBeenCalledExactlyOnceWith(editor, editor.selection);
});

it('opens the whole-draft prompt with Sparkle or Mod+Shift+E and leaves Mod+K to the palette', async () => {
  const { editor, content, editable } = await mount();
  await click('AI edit');
  expect(host.textContent).toContain('Whole draft');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  expect(document.activeElement).toBe(prompt);
  await key(prompt, 'Escape');
  expect(document.activeElement).toBe(editable);
  const apple = usesCommandKey();
  const mod = { [apple ? 'metaKey' : 'ctrlKey']: true };
  expect(find('AI edit')?.getAttribute('aria-keyshortcuts')).toBe(
    `${apple ? 'Meta' : 'Control'}+Shift+E`
  );
  const windowKey = vi.fn<(event: KeyboardEvent) => void>();
  window.addEventListener('keydown', windowKey);
  try {
    await key(editable, 'k', { code: 'KeyK', keyCode: 75, ...mod });
    expect(windowKey.mock.calls[0]?.[0]).toMatchObject({ key: 'k', defaultPrevented: false });
    expect(host.querySelector('input')).toBeNull();
    windowKey.mockClear();
    await key(editable, 'E', { code: 'KeyE', keyCode: 69, shiftKey: true, ...mod });
    expect(windowKey).not.toHaveBeenCalled();
    expect(host.querySelector('input')).not.toBeNull();
  } finally {
    window.removeEventListener('keydown', windowKey);
  }
  send.mockResolvedValueOnce(answer('A sentence.'));
  await click('Shorter');
  expect(body()).toMatchObject({
    mode: 'prompt',
    target_text: 'A rough sentence.',
    instruction: 'Make this shorter and more concise while keeping the key meaning.',
  });
  expect(host.textContent).toContain('Shorter applied to draft');
  await click('Keep');
  expect(content()).toBe('A sentence.');
  expect(find('Keep')).toBeUndefined();
  await act(async () => editor.undo());
  expect(content()).toBe('A rough sentence.');
});

it('reports a local AI prompt to the room until it is cleared, not its ordinary draft', async () => {
  const { content, store, unsavedWork } = await mount();
  expect(store.get(unsavedWork)).toHaveLength(0);
  await click('AI edit');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  prompt.value = 'Be precise';
  expect(store.get(unsavedWork)).toHaveLength(1);
  await key(prompt, 'Escape');
  expect(store.get(unsavedWork)).toHaveLength(0);
  expect(content()).toBe('A rough sentence.');
});

it('blocks thread stepping through an AI prompt, review, and retry until Undo', async () => {
  const next = vi.fn(() => true);
  const { content, store, roomId, draftView } = await mount({ next });
  const nextShortcut = () => runShortcut('nextThread', new KeyboardEvent('keydown'));
  const expectBlocked = () => {
    expect(nextShortcut()).toBe(false);
    expect(next).not.toHaveBeenCalled();
  };

  // Starting a paste may precede the banner's next render.
  const { pendingStaging } = composerUploadItemsAtom(roomId, draftView?.view);
  await act(async () => {
    expect(nextShortcut()).toBe(true);
    next.mockClear();
    store.set(pendingStaging, 1);
    expectBlocked();
    store.set(pendingStaging, 0);
  });

  await click('AI edit');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  prompt.value = 'Be precise';
  expectBlocked();
  expect(prompt.value).toBe('Be precise');
  send.mockResolvedValueOnce(answer('A precise sentence.'));
  await key(prompt, 'Enter');
  expect(content()).toBe('A precise sentence.');
  expectBlocked();

  let finish!: (response: Response) => void;
  send.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    })
  );
  await click('Retry');
  expectBlocked();
  await act(async () => finish(answer('A clearer sentence.')));
  expect(content()).toBe('A clearer sentence.');
  await click('Undo');
  expect(content()).toBe('A rough sentence.');
  expect(nextShortcut()).toBe(true);
  expect(next).toHaveBeenCalledOnce();
});

it('keeps the original range through prompt focus and dismisses review on a manual edit or Send', async () => {
  const { editor, editable, content, select, sent, render } = await mount();
  const editorFrame = editable.parentElement!.parentElement!;
  await select(2, 7);
  await render(undefined, true);
  expect(find('Prompt…')).toBeUndefined();
  await render();
  await click('Prompt…');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  const dock = prompt.closest('[role="group"]');
  expect(dock?.parentElement).toBe(editorFrame);
  expect(host.textContent).toContain('Selection');
  // Change Slate's current selection without stealing focus from the prompt.
  await act(async () => Transforms.select(editor, { path: [0, 0], offset: 0 }));
  expect(document.activeElement).toBe(prompt);
  prompt.value = 'Be precise';
  let finish!: (response: Response) => void;
  send.mockReturnValueOnce(
    new Promise<Response>((done) => {
      finish = done;
    })
  );
  send.mockResolvedValueOnce(answer('Ready to send.'));
  await key(prompt, 'Enter');
  expect(body()).toMatchObject({ mode: 'prompt', instruction: 'Be precise', target_text: 'rough' });
  expect(find('Cancel')?.closest('[role="group"]')).toBe(dock);
  await act(async () => finish(answer('concise')));
  expect(content()).toBe('A concise sentence.');
  await act(async () => editor.insertText('!'));
  expect(find('Keep')).toBeUndefined();
  await click('AI edit');
  await key(host.querySelector('input')!, 'Enter');
  expect(body(1)).toMatchObject({ mode: 'fix' });
  await click('Send');
  expect(sent).toHaveBeenCalledWith('Ready to send.');
  expect(find('Keep')).toBeUndefined();
});

it('reserves the microphone, retries empty speech, and sends the spoken text as an instruction', async () => {
  const flush = vi.fn(async () => undefined);
  const dispose = vi.fn();
  capture.mockImplementation(async ({ onFrame }) => {
    onFrame(Float32Array.of(0.1, -0.1));
    return { stopAndFlush: flush, dispose };
  });
  const transcribe = vi
    .fn<DictationTranscriber['transcribe']>()
    .mockResolvedValueOnce({ text: '  ', seconds: 0 })
    .mockResolvedValueOnce({ text: ' Make it formal. ', seconds: 1 });
  const { store, content, select } = await mount({ voice: { transcribe } });
  await select(2, 7);
  send.mockResolvedValueOnce(answer('unpolished'));
  await click('Voice edit');
  expect(host.textContent).toContain('Listening for edit instruction…');
  expect(store.get(instructionMicAtom)).toBeDefined();
  await expect(
    beginLiveCapture(store, 'voice', () => {
      throw new Error('mic should already be held');
    })
  ).resolves.toBe(false);
  await click('Apply');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('No edit instruction');
  expect(content()).toBe('A rough sentence.');
  expect(store.get(instructionMicAtom)).toBeUndefined();
  await click('Retry');
  await click('Apply');
  expect(flush).toHaveBeenCalledTimes(2);
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(transcribe.mock.calls[1]?.[0]).toMatchObject({ type: 'audio/wav', size: 48 });
  expect(body()).toMatchObject({
    mode: 'prompt',
    instruction: 'Make it formal.',
    target_text: 'rough',
  });
  expect(content()).toBe('A unpolished sentence.');
  expect(host.textContent).toContain('Voice edit applied to selection');
});

it.each([true, false])(
  'keeps placement, focus and Escape across layout changes (started on phone: %s)',
  async (phone) => {
    capture.mockImplementation(async ({ onFrame }) => {
      onFrame(new Float32Array([0.1]));
      return { dispose: vi.fn(), stopAndFlush: async () => undefined };
    });
    const transcribe = vi
      .fn<DictationTranscriber['transcribe']>()
      .mockImplementation(() => new Promise(() => undefined));
    const { select, editable, render } = await mount({ phone, voice: { transcribe } });
    const editorFrame = editable.parentElement!.parentElement!;
    await select(2, 7);
    await click('Voice edit');
    const apply = find('Apply')!;
    const group = apply.closest('[role="group"]');
    const slot = phone ? editorFrame.parentElement : editorFrame;
    expect(group?.parentElement).toBe(slot);
    expect(document.activeElement).toBe(apply);
    await render(undefined, false, undefined, !phone);
    expect(find('Apply')).toBe(apply);
    expect(document.activeElement).toBe(apply);
    expect(group?.parentElement).toBe(slot);
    await act(async () => editable.focus());
    await render();
    expect(document.activeElement).toBe(editable);
    // Slate clears its selection-update flag on a timer before handling the next user blur.
    await act(async () => new Promise<void>((done) => setTimeout(done)));
    await click('Apply');
    expect(host.textContent).toContain('Transcribing');
    const cancel = find('Cancel')!;
    expect(document.activeElement).toBe(cancel);
    const signal = transcribe.mock.calls[0]?.[2];
    expect(signal?.aborted).toBe(false);
    for (const phoneLayout of [!phone, phone]) {
      await render(undefined, false, undefined, phoneLayout);
      expect(find('Cancel')).toBe(cancel);
      expect(document.activeElement).toBe(cancel);
      expect(cancel.closest('[role="group"]')?.parentElement).toBe(slot);
    }
    await key(cancel, 'Escape');
    expect(signal?.aborted).toBe(true);
    expect(find('Cancel')).toBeUndefined();
    expect(document.activeElement).toBe(editable);
  }
);

it('stops at the 25-second cap and automatically sends the captured voice instruction', async () => {
  const dispose = vi.fn();
  const stopAndFlush = vi.fn(async () => undefined);
  capture.mockResolvedValue({ dispose, stopAndFlush });
  const transcribe = vi
    .fn<DictationTranscriber['transcribe']>()
    .mockResolvedValue({ text: 'Make it formal.', seconds: 25 });
  const { store, select, content } = await mount({ voice: { transcribe } });
  send.mockResolvedValueOnce(answer('unpolished'));
  await select(2, 7);
  await click('Voice edit');
  const { onFrame } = capture.mock.calls[0]![0];
  await act(async () => onFrame(new Float32Array(24 * DICTATION_SAMPLE_RATE).fill(0.1)));
  expect(transcribe).not.toHaveBeenCalled();
  await act(async () => onFrame(new Float32Array(2 * DICTATION_SAMPLE_RATE).fill(0.1)));
  expect(stopAndFlush).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(store.get(instructionMicAtom)).toBeUndefined();
  expect(transcribe.mock.calls[0]?.[0].size).toBe(44 + 25 * DICTATION_SAMPLE_RATE * 2);
  expect(body()).toMatchObject({ instruction: 'Make it formal.', target_text: 'rough' });
  expect(content()).toBe('A unpolished sentence.');
});

it.each([false, true])(
  'docks a failed phone rewrite without replacing its focused button (floating uploads: %s)',
  async (hasFloatingUploadBoard) => {
    const { select, editable, content } = await mount({ hasFloatingUploadBoard });
    let fail!: (response: Response) => void;
    send.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        fail = resolve;
      })
    );
    await select(2, 7);
    await click('Fix');
    const cancel = find('Cancel')!;
    const group = cancel.closest('[role="group"]')!;
    expect(group.className).toContain(hasFloatingUploadBoard ? Docked : PhoneSelection);
    await act(async () => cancel.focus());
    await act(async () => fail(new Response(null, { status: 500 })));
    expect(find('Dismiss')).toBe(cancel);
    expect(document.activeElement).toBe(cancel);
    expect(group.classList.contains(Docked)).toBe(true);
    await click('Dismiss');
    expect(document.activeElement).toBe(editable);
    expect(content()).toBe('A rough sentence.');
  }
);

it('recovers failed rewrites and aborts late results when the composer switches rooms', async () => {
  const { render, content, editable } = await mount();
  const editorFrame = editable.parentElement!.parentElement!;
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  send.mockResolvedValueOnce(new Response(null, { status: 500 })).mockReturnValueOnce(pending);
  await click('AI edit');
  await click('Run');
  expect(host.querySelector('[role="alert"]')?.closest('[role="group"]')?.parentElement).toBe(
    editorFrame
  );
  expect(content()).toBe('A rough sentence.');
  await click('Retry');
  expect(find('Cancel')?.closest('[role="group"]')?.parentElement).toBe(editorFrame);
  const signal = send.mock.calls.at(-1)?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  await render('!different:example.org');
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(answer('Never apply this')));
  expect(content()).toBe('A rough sentence.');
  expect(find('Retry')).toBeUndefined();
});

it.each([
  { text: 'A draft', status: new Response(null, { status: 404 }) },
  { text: 'A draft', status: Response.json({ ...enabled, enabled: false }) },
  { text: '  ', status: Response.json(enabled) },
])('shows no AI controls when unavailable or the draft is blank', async (options) => {
  const errors = vi.spyOn(console, 'error');
  const { select, editable } = await mount(options);
  await select(0, 2);
  await key(editable, 'E', {
    code: 'KeyE',
    keyCode: 69,
    shiftKey: true,
    [usesCommandKey() ? 'metaKey' : 'ctrlKey']: true,
  });
  expect(find('AI edit')).toBeUndefined();
  expect(find('Fix')).toBeUndefined();
  expect(host.querySelector('input')).toBeNull();
  expect(errors).not.toHaveBeenCalled();
});

it('backs off after transient startup failures in the same mounted room', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const statusProbe = vi
    .fn()
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(() => Response.json(enabled));
  const { content } = await mount({ statusProbe });
  expect(find('AI edit')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(TRANSIENT_STATUS_TTL));
  expect(statusProbe).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(2 * TRANSIENT_STATUS_TTL - 1));
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(find('AI edit')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(statusProbe).toHaveBeenCalledTimes(3);
  expect(find('AI edit')).toBeDefined();
  expect(content()).toBe('A rough sentence.');
});

it.each(['unavailable', 'untrusted'] as const)(
  'does not fall back when the agent room route is %s',
  async (route) => {
    noRoomRoute = route;
    await mount();
    expect(send).not.toHaveBeenCalled();
    expect(mockSessions.has('https://instance.example.org')).toBe(false);
    expect(find('AI edit')).toBeUndefined();
  }
);

it.each([true, false])('does not poll a settled status (enabled: %s)', async (initiallyEnabled) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const statusProbe = vi
    .fn()
    .mockImplementationOnce(() => Response.json({ ...enabled, enabled: initiallyEnabled }))
    .mockImplementation(() => Response.json({ ...enabled, enabled: !initiallyEnabled }));
  const { render } = await mount({ statusProbe });
  expect(Boolean(find('AI edit'))).toBe(initiallyEnabled);
  await act(async () => vi.advanceTimersByTimeAsync(STATUS_TTL));
  expect(statusProbe).toHaveBeenCalledTimes(1);
  expect(Boolean(find('AI edit'))).toBe(initiallyEnabled);
  await render('!another:example.org');
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(Boolean(find('AI edit'))).toBe(!initiallyEnabled);
});

it('hides stale availability while a failed status revalidation retries, but preserves the error', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const statusProbe = vi
    .fn()
    .mockImplementationOnce(() => Response.json(enabled))
    .mockImplementationOnce(() => new Response(null, { status: 503 }))
    .mockImplementation(() => Response.json(enabled));
  await mount({ statusProbe });
  send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await click('AI edit');
  await click('Run');
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(find('AI edit')).toBeUndefined();
  expect(find('Retry')).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(TRANSIENT_STATUS_TTL));
  expect(statusProbe).toHaveBeenCalledTimes(3);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(find('Retry')).toBeDefined();
});

it.each([
  [0, true],
  [503, true],
  [503, false],
  [403, false],
  [404, true],
] as const)(
  'a rewrite %i keeps feedback visible after revalidation (enabled: %s)',
  async (status, stillEnabled) => {
    const statusProbe = vi
      .fn()
      .mockImplementationOnce(() => Response.json(enabled))
      .mockImplementation(() => Response.json({ ...enabled, enabled: stillEnabled }));
    const { content, editor } = await mount({ statusProbe });
    if (status === 0) {
      send.mockRejectedValueOnce(
        new MindroomServerError('Lost rewrite answer', 0, undefined, { outcomeUnknown: true })
      );
    } else {
      send.mockResolvedValueOnce(new Response(null, { status }));
    }
    await click('AI edit');
    await click('Run');
    expect(statusProbe).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.filter(([path]) => path.endsWith('/rewrite'))).toHaveLength(1);
    expect(content()).toBe('A rough sentence.');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'AI couldn’t edit the text'
    );
    if (!stillEnabled) {
      expect(find('AI edit')).toBeUndefined();
      expect(find('Retry')).toBeUndefined();
      expect(find('Dismiss')).toBeDefined();
      await act(async () => editor.insertText('!'));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      return;
    }
    expect(find('Retry')).toBeDefined();
    send.mockResolvedValueOnce(answer('A cleaner sentence.'));
    await click('Retry');
    expect(body(1)).toEqual(body(0));
    expect(content()).toBe('A cleaner sentence.');
  }
);

it('a fallback rewrite 404 rechecks unscoped status and leaves a dismissible error', async () => {
  fallback = true;
  const statusProbe = vi
    .fn()
    .mockImplementationOnce(() => Response.json(enabled))
    .mockImplementationOnce(() => new Response(null, { status: 404 }));
  const { content } = await mount({ statusProbe });
  expect(send.mock.calls[0]?.[0]).toBe('/api/composer/v1/status');
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await click('AI edit');
  await click('Run');
  expect(body()).not.toHaveProperty('room_id');
  expect(statusProbe).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.at(-1)?.[0]).toBe('/api/composer/v1/status');
  expect(find('AI edit')).toBeUndefined();
  expect(find('Retry')).toBeUndefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('AI couldn’t edit the text');
  await click('Dismiss');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(content()).toBe('A rough sentence.');
});

it.each([
  {
    destination: 'All Threads room',
    useFallback: true,
    ownerKey: 'all-threads-draft',
    nextRoomId: '!another-destination:example.org',
  },
  {
    destination: 'Home recipient',
    useFallback: false,
    ownerKey: 'home-shared-draft',
    recipientId: '@old:example.org',
    nextRecipientId: '@new:example.org',
  },
])(
  'aborts a rewrite when the $destination changes without changing the draft or server',
  async ({ useFallback, ownerKey, recipientId, nextRoomId, nextRecipientId }) => {
    fallback = useFallback;
    const statusProbe = vi.fn(() => Response.json(enabled));
    const { render, content } = await mount({ ownerKey, recipientId, statusProbe });
    let resolve!: (response: Response) => void;
    send.mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      })
    );
    await click('AI edit');
    await click('Run');
    expect(find('Cancel')).toBeDefined();
    const signal = send.mock.calls.at(-1)?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await render(nextRoomId, false, nextRecipientId);
    expect(statusProbe).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
    expect(find('Cancel')).toBeUndefined();
    await act(async () => resolve(answer('Never apply this')));
    expect(content()).toBe('A rough sentence.');
  }
);

it('keeps an over-limit prompt mounted and focused so it can be shortened and run', async () => {
  const { content } = await mount({
    status: Response.json({ ...enabled, max_instruction_chars: 10 }),
  });
  await click('AI edit');
  const input = host.querySelector<HTMLInputElement>('input')!;
  input.value = 'Please make it more formal';
  await key(input, 'Enter');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('instruction is too long');
  expect(host.querySelector('input')).toBe(input);
  expect(input.value).toBe('Please make it more formal');
  expect(document.activeElement).toBe(input);
  expect(send).toHaveBeenCalledTimes(1);
  input.value = 'Formal';
  send.mockResolvedValueOnce(answer('A sentence.'));
  await key(input, 'Enter');
  expect(body()).toMatchObject({ mode: 'prompt', instruction: 'Formal' });
  expect(content()).toBe('A sentence.');
});

it('does not send or strip a marked draft and keeps the prompt available', async () => {
  const initialDraft = [
    { type: BlockType.Paragraph, children: [{ text: 'Keep the emphasis', bold: true }] },
  ];
  const { editor } = await mount({ initialDraft });
  await click('AI edit');
  const input = host.querySelector<HTMLInputElement>('input')!;
  input.value = 'Make it shorter';
  await key(input, 'Enter');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'Select a plain-text passage'
  );
  expect(host.querySelector('input')).toBe(input);
  expect(input.value).toBe('Make it shorter');
  expect(send).toHaveBeenCalledTimes(1);
  expect(editor.children).toEqual(initialDraft);
});

it.each(['Cancel via Enter', 'room switch', 'parking the window'])(
  'releases the mic before pending permission resolves on %s',
  async (reason) => {
    let resolve!: (handle: DictationCaptureHandle) => void;
    capture.mockReturnValue(
      new Promise<DictationCaptureHandle>((complete) => {
        resolve = complete;
      })
    );
    const transcribe = vi.fn<DictationTranscriber['transcribe']>();
    const { store, select, render } = await mount({ voice: { transcribe } });
    await select(2, 7);
    await click('Voice edit');
    expect(store.get(instructionMicAtom)).toBeDefined();
    if (reason === 'room switch') await render('!another:example.org');
    else if (reason === 'parking the window') await act(async () => parkLiveCapture(store));
    else {
      const cancel = find('Cancel')!;
      await act(async () => cancel.focus());
      expect(document.activeElement).toBe(cancel);
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      // jsdom doesn't synthesize a click for a button's default Enter activation.
      await act(async () => {
        if (cancel.dispatchEvent(enter)) cancel.click();
      });
      expect(enter.defaultPrevented).toBe(false);
      expect(find('Apply')).toBeUndefined();
    }
    expect(find('Apply')).toBeUndefined();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(store.get(instructionMicAtom)).toBeUndefined();
    const allowed = new Error('capture factory reached');
    for (const kind of ['dictation', 'voice'] as const) {
      // eslint-disable-next-line no-await-in-loop
      await expect(
        beginLiveCapture(store, kind, () => {
          throw allowed;
        })
      ).rejects.toThrow(allowed);
    }
    const late = { dispose: vi.fn(), stopAndFlush: vi.fn() };
    await act(async () => resolve(late));
    expect(late.dispose).toHaveBeenCalledExactlyOnceWith();
    expect(late.stopAndFlush).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  }
);
