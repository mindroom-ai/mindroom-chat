// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { createEditor, Transforms, type Descendant } from 'slate';
import { withHistory } from 'slate-history';
import { Editable, ReactEditor, Slate, withReact } from 'slate-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usesCommandKey } from '../../shortcuts/shortcuts';
import { toPlainText } from '../../editor/output';
import { BlockType } from '../../editor/types';
import { beginLiveCapture, instructionMicAtom } from '../capture/liveCapture';
import type { DictationCaptureFactory } from '../dictation/dictationAudioCapture';
import type { DictationTranscriber } from '../dictation/dictationSession';
import { AiEditSparkle, ComposerAiEdit } from './ComposerAiEdit';
import { useComposerAiEdit } from './useComposerAiEdit';

const { send, capture } = vi.hoisted(() => ({
  send: vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
  capture: vi.fn<DictationCaptureFactory>(),
}));
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: () => ({ apiUrl: 'https://writer.example.org', pending: false }),
}));
vi.mock('../../computer/useComputerApiUrl', () => ({ useComputerApiUrls: () => ({ urls: [] }) }));
vi.mock('../../computer/clientSessions', async (actual) => {
  const sessions = { send };
  const mx = await actual<typeof import('../../computer/clientSessions')>();
  return { ...mx, clientSessions: () => sessions };
});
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
  capture.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function mount({
  text = 'A rough sentence.',
  status = Response.json(enabled),
  voice,
  phone = true,
}: { text?: string; status?: Response; voice?: DictationTranscriber; phone?: boolean } = {}) {
  const roomId = `!room${++nextRoom}:example.org`;
  send.mockImplementation(async (path) => {
    if (path.includes('/status')) return status.clone();
    throw new Error('Unexpected rewrite');
  });
  const store = createStore();
  const editor = withHistory(withReact(createEditor()));
  const draft: Descendant[] = [{ type: BlockType.Paragraph, children: [{ text }] }];
  const sent = vi.fn<(body: string) => void>();
  function Harness({ id, autocomplete }: { id: string; autocomplete: boolean }) {
    const container = useRef<HTMLDivElement>(null);
    const ai = useComposerAiEdit({
      editor,
      roomId: id,
      ownerKey: id,
      hidden: false,
      autocomplete,
      transcriber: voice ? () => voice : undefined,
    });
    return (
      <div ref={container}>
        <ComposerAiEdit ai={ai} editor={editor} root={container} phone={phone} />
        <Slate editor={editor} initialValue={draft} onChange={ai.onChange}>
          <Editable onKeyDown={ai.onKeyDown} scrollSelectionIntoView={() => undefined} />
        </Slate>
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
  const render = (id = roomId, autocomplete = false) =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <Harness id={id} autocomplete={autocomplete} />
        </Provider>
      )
    );
  await render();
  const select = (start: number, end: number) =>
    act(async () =>
      Transforms.select(editor, {
        anchor: { path: [0, 0], offset: start },
        focus: { path: [0, 0], offset: end },
      })
    );
  const content = () => toPlainText(editor.children);
  const editable = host.querySelector<HTMLElement>('[contenteditable]')!;
  return { editor, content, select, editable, render, store, sent };
}
const find = (name: string) =>
  [...host.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name
  );
const click = (name: string) => act(async () => find(name)!.click());
const key = (target: Element, name: string, options: KeyboardEventInit = {}) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options })
    );
  });
const body = (nth = 0): unknown => {
  const call = send.mock.calls.filter(([path]) => path.endsWith('/rewrite'))[nth];
  return JSON.parse(String(call?.[1]?.body));
};

it('fixes a docked selection, diffs it, retries the original, and undoes losslessly', async () => {
  const { content, select, editable } = await mount();
  expect(find('Fix')).toBeUndefined();
  await select(2, 7);
  const pill = host.querySelector('[aria-label="Selection"]');
  expect(pill?.nextElementSibling).toBe(editable);
  expect(
    find('Fix')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
  ).toBe(false);
  send.mockResolvedValueOnce(answer('clean')).mockResolvedValueOnce(answer('clear'));
  await click('Fix');
  expect(body()).toMatchObject({
    mode: 'fix',
    target_text: 'rough',
    context_before: 'A ',
    context_after: ' sentence.',
  });
  expect(content()).toBe('A clean sentence.');
  expect(host.textContent).toContain('Fix applied to selection');
  await click('Diff');
  expect(host.querySelector('del')?.textContent).toBe('rough');
  expect(host.querySelector('ins')?.textContent).toBe('clean');
  await click('Diff');
  expect(host.querySelector('del')).toBeNull();
  await click('Retry');
  expect(body(1)).toEqual(body(0));
  expect(content()).toBe('A clear sentence.');
  await click('Undo');
  expect(content()).toBe('A rough sentence.');
  expect(host.textContent).not.toContain('applied to selection');
});

it('positions the desktop pill inside the composer above the selection and follows scroll', async () => {
  const { select, editable } = await mount({ phone: false });
  vi.spyOn(editable.parentElement!, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(100, 100, 240, 120)
  );
  const rangeRect = vi.fn(() => new DOMRect(320, 150, 30, 18));
  const toDOMRange = ReactEditor.toDOMRange;
  vi.spyOn(ReactEditor, 'toDOMRange').mockImplementation((editor, range) => {
    const domRange = toDOMRange(editor, range);
    domRange.getBoundingClientRect = rangeRect;
    return domRange;
  });
  await select(2, 7);
  const pill = host.querySelector<HTMLElement>('[aria-label="Selection"]')!;
  Object.defineProperties(pill, { offsetWidth: { value: 100 }, offsetHeight: { value: 30 } });
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.transform).toBe('translate(140px, 16px)');
  rangeRect.mockReturnValue(new DOMRect(110, 180, 30, 18));
  window.dispatchEvent(new Event('scroll'));
  expect(pill.style.transform).toBe('translate(0px, 46px)');
});

it('opens the whole-draft prompt with Sparkle or Mod+K, runs a preset, and keeps the edit', async () => {
  const { editor, content, editable } = await mount();
  await click('AI edit');
  expect(host.textContent).toContain('Whole draft');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  expect(document.activeElement).toBe(prompt);
  await key(prompt, 'Escape');
  expect(document.activeElement).toBe(editable);
  const palette = vi.fn();
  window.addEventListener('keydown', palette, { once: true });
  try {
    await key(editable, 'k', {
      code: 'KeyK',
      keyCode: 75,
      [usesCommandKey() ? 'metaKey' : 'ctrlKey']: true,
    });
    expect(palette).not.toHaveBeenCalled();
    expect(host.querySelector('input')).not.toBeNull();
  } finally {
    window.removeEventListener('keydown', palette);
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

it('keeps the original range through prompt focus and dismisses review on a manual edit or Send', async () => {
  const { editor, content, select, sent, render } = await mount();
  await select(2, 7);
  await render(undefined, true);
  expect(find('Prompt…')).toBeUndefined();
  await render();
  await click('Prompt…');
  const prompt = host.querySelector<HTMLInputElement>('input')!;
  expect(host.textContent).toContain('Selection');
  await select(0, 0); // Slate's current selection need not match the range the prompt captured.
  prompt.value = 'Be precise';
  send.mockResolvedValueOnce(answer('concise')).mockResolvedValueOnce(answer('Ready to send.'));
  await key(prompt, 'Enter');
  expect(body()).toMatchObject({ mode: 'prompt', instruction: 'Be precise', target_text: 'rough' });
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
  await key(find('Apply')!, 'Enter');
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

it('recovers failed rewrites and aborts late results when the composer switches rooms', async () => {
  const { render, content } = await mount();
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  send.mockResolvedValueOnce(new Response(null, { status: 503 })).mockReturnValueOnce(pending);
  await click('AI edit');
  await click('Run');
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(content()).toBe('A rough sentence.');
  await click('Retry');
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
  const { select, editable, editor } = await mount(options);
  await select(0, 2);
  await act(async () => ReactEditor.focus(editor));
  await key(editable, 'k', {
    code: 'KeyK',
    keyCode: 75,
    [usesCommandKey() ? 'metaKey' : 'ctrlKey']: true,
  });
  expect(find('AI edit')).toBeUndefined();
  expect(find('Fix')).toBeUndefined();
  expect(host.querySelector('input')).toBeNull();
  expect(errors).not.toHaveBeenCalled();
});
