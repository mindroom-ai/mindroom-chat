import React, { createRef } from 'react';
import { Provider, atom, createStore, useAtomValue, useStore } from 'jotai';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { createEditor, Editor, Transforms } from 'slate';
import { withHistory } from 'slate-history';
import { afterEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import { MsgType, Room } from 'matrix-js-sdk';
import { createLinkElement, resetEditor, withInlineElements } from '../editor/utils';
import { withWordUndo } from '../editor/history';
import { toPlainText } from '../editor/output';
import { MINDROOM_PASTE_EVENT_CONTENT_BUDGET_BYTES } from './pasteAttachment';
import { contentBytes } from '../matrix/protocol/longText';
import * as dom from '../lib/dom';
import { DEFAULT_SETTINGS, settingsAtom } from '../preferences/settings';
import {
  composerReplyDraftAtom,
  composerUploadItemsAtom,
  forgetConversationComposerDraft,
  getRoomInputDraftKey,
  clearRoomInputDrafts,
  forgetComposerStateOfSession,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  parkedUploadAtomFamily,
} from './roomInputDrafts';
import { roomUploadAtomFamily } from './roomInputAttachmentState';
import { parkUploadDraft } from './uploadDraftOffers';
import {
  ConversationDraftViewContext,
  createComposerWorkSignal,
  composerStateKey,
  ConversationViewContext,
  HOME_ASK_VIEW,
} from '../navigation/conversationView';
import * as uploadPreparation from '../matrix/send/roomInputUploadPreparation';
import { TUploadItem, UploadStatus } from '../matrix/state/upload';
import { toMatrixUploadError } from '../matrix/matrix';
import type { PasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import { UploadBoardHeader } from './upload/UploadBoard';
import { useRoomInputUploadTransport } from './useRoomInputUploadTransport';
import type { AttachmentBatch } from './roomInputAttachmentAccess';
import { claimPendingUpload, pendingUploadSendsAtom } from './pendingUploadSend';
import { UploadCardRenderer } from './upload/UploadCardRenderer';
import {
  createRoomInputPasteMarkerElement,
  getRoomInputPasteMarkerFileNames,
} from './RoomInputExtensions';
import { useRoomInputAttachments } from './useRoomInputAttachments';
import { useRoomInputDraft } from './useRoomInputDraft';
import { composeTextMessage } from './composeTextMessage';
import type { SlashCommand } from './commands/useCommands';
import { readActingCommand } from './slashCommandQuery';

const diagnostics = vi.hoisted(() => ({ buildDiagnosticsExport: vi.fn() }));
const mediaCompressMocks = vi.hoisted(() => ({
  compressImage: vi.fn(),
  compressVideo: vi.fn(),
}));
const memoCache = vi.hoisted(() => ({ revision: 0 }));
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  // Discard memoized values like Fast Refresh, without remounting or replacing state.
  const useMemo: typeof react.useMemo = (factory, deps) =>
    react.useMemo(factory, deps && [...deps, memoCache.revision]);
  return { ...react, useMemo };
});
vi.mock('../lib/media/compressImage', () => ({
  compressImage: (...args: unknown[]) => mediaCompressMocks.compressImage(...args),
}));
vi.mock('../lib/media/compressVideo', () => ({
  compressVideo: (...args: unknown[]) => mediaCompressMocks.compressVideo(...args),
}));
vi.mock('../diagnostics/diagnosticsExport', () => diagnostics);
vi.mock('./commands/CommandAutocomplete', () => ({
  AgentCommandAutocomplete: () => null,
}));
vi.mock('../ui/PendingSendIndicator', () => ({ PendingSendIndicator: () => null }));
vi.mock('../messages/ThreadIndicator', () => ({ ThreadIndicator: () => null }));
vi.mock('./voice/VoiceRecorderDialog', () => ({ VoiceRecorderComposer: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./upload/UploadCardRenderer', () => ({ UploadCardRenderer: () => null }));
vi.mock('./upload/UploadBoard', () => ({
  UploadBoard: ({ children, header }: { children: React.ReactNode; header: React.ReactNode }) =>
    React.createElement(React.Fragment, null, header, children),
  UploadBoardContent: ({ children }: { children: React.ReactNode }) => children,
  UploadBoardHeader: () => null,
}));
vi.mock('folds', () => {
  const Wrapper = ({ children }: { children: React.ReactNode }) => children;
  return {
    Box: Wrapper,
    Dialog: Wrapper,
    Icon: () => null,
    IconButton: Wrapper,
    config: { space: {} },
    Icons: {},
    Overlay: () => null,
    OverlayBackdrop: () => null,
    OverlayCenter: Wrapper,
    Scroll: Wrapper,
    Text: Wrapper,
    toRem: String,
  };
});

const ROOM_ID = '!attachments:example.org';
const OTHER_ROOM = '!other:example.org';
const DIAGNOSTICS_FILE = 'mindroom-diagnostics-example.json';
const SAMPLE_LOGS = `{"sample":"${'x'.repeat(8192)}"}`;
const diagnosticsExport = (text: string) => ({
  fileName: DIAGNOSTICS_FILE,
  blob: new Blob([text], { type: 'application/json' }),
});
const createUploadItem = (name: string): TUploadItem => {
  const file = new File(['content'], name, { type: 'text/plain' });
  return { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } };
};
const pasteMarker = {
  id: 'paste-a3f19c',
  chars: 11,
  fileName: 'mindroom-paste-a3f19c.txt',
} as PasteMarker;
const createPasteItem = (): TUploadItem => ({
  ...createUploadItem(pasteMarker.fileName),
  metadata: { markedAsSpoiler: false, mindroomPasteAttachment: pasteMarker },
});
const renderers: ReactTestRenderer[] = [];
afterEach(() => {
  act(() => {
    renderers.splice(0).forEach((renderer) => renderer.unmount());
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const makeTestRoom = (roomId: string, encrypted = false) =>
  ({
    roomId,
    name: roomId,
    hasEncryptionStateEvent: () => encrypted,
    getMembers: () => [],
  }) as unknown as Room;

const preparePlainFiles = (files: File[]) =>
  uploadPreparation.createRoomUploadItems(files, makeTestRoom(ROOM_ID));

const renderHarness = (
  prepare: Parameters<typeof useRoomInputAttachments>[0]['createUploadItems'] = async () => [],
  options?: {
    stagedListKey?: string;
    view?: string;
    durable?: boolean;
    draftKey?: string;
    uploadContent?: ReturnType<typeof vi.fn>;
    isMarkdown?: boolean;
    linkSchemes?: readonly string[];
    parseCommands?: boolean;
  }
) => {
  const store = createStore();
  const editor = withWordUndo(withHistory(createEditor()));
  editor.children = [{ type: 'paragraph', children: [{ text: '' }] }];
  const mx = {
    cancelUpload: vi.fn(),
    ...(options?.uploadContent ? { uploadContent: options.uploadContent } : {}),
  };
  const initialRoom = makeTestRoom(ROOM_ID);
  let feature!: ReturnType<typeof useRoomInputAttachments>;
  let saveDraft!: () => void;
  const Harness = ({
    threadId,
    roomId = ROOM_ID,
    room = initialRoom,
  }: {
    threadId?: string;
    roomId?: string;
    room?: Room;
  }) => {
    ({ saveDraft } = useRoomInputDraft(
      editor,
      getRoomInputDraftKey('@tester:example.org', roomId, threadId)
    ));
    const activeStore = useStore();
    const transport = useRoomInputUploadTransport(mx as never, activeStore, room);
    const pendingUpload = useAtomValue(pendingUploadSendsAtom).get(options?.stagedListKey ?? '');
    feature = useRoomInputAttachments({
      mx: mx as never,
      userId: '@tester:example.org',
      room,
      roomId,
      draftKey:
        options?.draftKey ??
        (threadId ? getRoomInputDraftKey('@tester:example.org', roomId, threadId) : undefined),
      editor,
      isMarkdown: options?.isMarkdown ?? true,
      linkSchemes: options?.linkSchemes,
      parseCommands: options?.parseCommands,
      fileDropContainerRef: createRef<HTMLElement>(),
      createUploadItems: prepare,
      stagedListKey: options?.stagedListKey,
      pendingUpload,
      uploadItem: transport.uploadItem,
    });
    return feature.board;
  };
  const draftView = options?.durable
    ? { view: options.view, composerWork: createComposerWorkSignal() }
    : undefined;
  const wrap = (
    props: { threadId?: string; roomId?: string; room?: Room } = {},
    activeStore = store
  ) =>
    React.createElement(
      Provider,
      { store: activeStore },
      options?.view !== undefined
        ? React.createElement(
            ConversationViewContext,
            { value: options.view },
            React.createElement(
              ConversationDraftViewContext,
              { value: draftView },
              React.createElement(Harness, props)
            )
          )
        : React.createElement(Harness, props)
    );
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(wrap());
  });
  renderers.push(renderer);
  return {
    get feature() {
      return feature;
    },
    store,
    editor,
    renderer,
    mx,
    rerender: (activeStore = store) => act(() => renderer.update(wrap({}, activeStore))),
    changeThread: (threadId: string) => act(() => renderer.update(wrap({ threadId }))),
    changeRoom: (roomId: string, room?: Room) =>
      act(() => renderer.update(wrap({ roomId, room: room ?? initialRoom }))),
    onEditorChange: () => {
      saveDraft();
      feature.onEditorChange();
    },
  };
};

describe('smart paste routing', () => {
  const paste = (text: string, isTrusted = true) => ({
    clipboardData: { files: [], items: [], getData: vi.fn(() => text) },
    nativeEvent: { isTrusted },
    preventDefault: vi.fn(),
  });

  afterEach(() => vi.unstubAllGlobals());

  const actingCommands = {
    join: { name: 'join', source: 'app', description: '', run: vi.fn() },
    kick: { name: 'kick', source: 'app', description: '', run: vi.fn() },
    leave: { name: 'leave', source: 'app', description: '', runBare: vi.fn() },
  } satisfies Record<string, SlashCommand>;

  it.each([true, false])(
    'pastes a web URL onto the selected label (Markdown: %s)',
    (isMarkdown) => {
      const getPasteSource = vi.fn(() => 'code');
      vi.stubGlobal('window', isMarkdown ? {} : { mindroomDesktop: { getPasteSource } });
      const harness = renderHarness(undefined, { isMarkdown });
      if (!isMarkdown) harness.changeThread('$thread');
      const { editor, feature } = harness;
      withInlineElements(editor);
      const text = 'Read the guide (v2), please.';
      editor.insertText(text);
      Transforms.select(editor, {
        anchor: { path: [0, 0], offset: text.indexOf(',') },
        focus: { path: [0, 0], offset: text.indexOf('guide') },
      });
      const url = 'https://example.org/Guide_(v2)?source=chat&lang=en';
      const event = paste(`  ${url}\n`);
      act(() => feature.onPaste(event as never));

      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(getPasteSource).not.toHaveBeenCalled();
      const html =
        'Read the <a href="https://example.org/Guide_(v2)?source=chat&amp;lang=en">guide (v2)</a>, please.';
      expect(composeTextMessage(editor, isMarkdown, undefined)).toMatchObject({
        body: isMarkdown ? `Read the [guide (v2)](${url}), please.` : text,
        formatted_body: isMarkdown ? `<p>${html}</p>` : html,
      });
      editor.insertText('!');
      expect(toPlainText(editor.children)).toContain('!, please.');
      editor.undo();
      editor.undo();
      expect(toPlainText(editor.children)).toBe(text);
      editor.redo();
      editor.insertText('!');
      expect(toPlainText(editor.children)).toContain('!, please.');
    }
  );

  it.each([
    { isMarkdown: true, bold: false },
    { isMarkdown: false, bold: false },
    { isMarkdown: true, bold: true },
    { isMarkdown: false, bold: true },
  ])('types after link redo (Markdown: $isMarkdown, bold: $bold)', ({ isMarkdown, bold }) => {
    vi.stubGlobal('window', {});
    const { editor, feature } = renderHarness(undefined, { isMarkdown });
    withInlineElements(editor);
    const text = 'Read the guide';
    editor.insertText(text);
    if (bold) {
      Transforms.select(editor, Editor.range(editor, []));
      Editor.addMark(editor, 'bold', true);
    }
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: text.indexOf('guide') },
      focus: Editor.end(editor, []),
    });
    const url = 'https://example.org/docs';
    const event = paste(url);
    Object.assign(event.clipboardData, {
      types: ['text/plain', 'text/html'],
      getData: (type: string) => (type === 'text/html' ? `<a href="${url}">${url}</a>` : url),
    });
    act(() => feature.onPaste(event as never));
    expect(event.preventDefault).toHaveBeenCalledOnce();

    editor.undo();
    expect(toPlainText(editor.children)).toBe(text);
    editor.redo();
    editor.insertText('.');
    const prefix = bold ? '<strong>Read the </strong>' : 'Read the ';
    const label = bold ? '<strong>guide</strong>' : 'guide';
    const html = `${prefix}<a href="${url}">${label}</a>.`;
    expect(composeTextMessage(editor, isMarkdown, undefined)).toMatchObject({
      body: isMarkdown ? `Read the [guide](${url}).` : `${text}.`,
      formatted_body: isMarkdown ? `<p>${html}</p>` : html,
    });
  });

  it.each([
    { surface: 'All Threads', prefix: 'Read ', parseCommands: true },
    { surface: 'Home Ask', prefix: '/plain ', parseCommands: false },
  ])('links a selection in the staged $surface draft', ({ surface, prefix, parseCommands }) => {
    const getPasteSource = vi.fn(() => 'code');
    vi.stubGlobal('window', { mindroomDesktop: { getPasteSource } });
    const { editor, feature } = renderHarness(undefined, { stagedListKey: surface, parseCommands });
    editor.insertText(`${prefix}the guide`);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: prefix.length },
      focus: Editor.end(editor, []),
    });
    const url = 'https://example.org/docs';
    const event = paste(url);
    act(() => feature.onPaste(event as never));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(getPasteSource).not.toHaveBeenCalled();
    expect(composeTextMessage(editor, true, undefined, undefined, parseCommands)).toMatchObject({
      body: `${prefix}[the guide](${url})`,
      formatted_body: `<p>${prefix}<a href="${url}">the guide</a></p>`,
    });
  });

  it.each([
    {
      name: 'a word plus its trailing space',
      draft: 'Read the guide ',
      start: 9,
      prefix: 'Read the ',
    },
    {
      name: 'a word plus its space before the next word',
      draft: 'Read the guide please',
      start: 9,
      end: 15,
      prefix: 'Read the ',
    },
    { name: 'select-all with surrounding spaces', draft: '  guide  ', start: 0, prefix: '  ' },
  ])('links $name without wrapping its spaces', ({ draft, start, end = draft.length, prefix }) => {
    vi.stubGlobal('window', {});
    const { editor, feature } = renderHarness();
    editor.insertText(draft);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: end },
      focus: { path: [0, 0], offset: start },
    });
    const url = 'https://example.org/docs';
    const event = paste(url);
    act(() => feature.onPaste(event as never));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    const throughLink = `${prefix}[guide](${url})`;
    const following = draft.slice(prefix.length + 'guide'.length);
    expect(composeTextMessage(editor, true, undefined)).toMatchObject({
      body: throughLink + following,
      formatted_body: `<p>${prefix.trimStart()}<a href="${url}">guide</a>${following.trimEnd()}</p>`,
    });
    const caret = { path: [0, 0], offset: throughLink.length };
    expect(editor.selection).toEqual({ anchor: caret, focus: caret });
    editor.undo();
    expect(toPlainText(editor.children)).toBe(draft);
    editor.redo();
    editor.insertText('.');
    expect(toPlainText(editor.children)).toBe(`${throughLink}.${following}`);
  });

  it.each([
    {
      draft: 'See [site][docs]\n\n[docs]: https://old.example/docs',
      selected: 'site',
      html: '<p>See <a href="https://old.example/docs">site</a></p>',
    },
    {
      draft: 'See [site][docs]\n\n[docs]: obsidian://open?vault=docs',
      selected: 'site',
      linkSchemes: ['obsidian'],
      html: '<p>See <a href="obsidian://open?vault=docs">site</a></p>',
    },
    {
      draft: 'Read **the guide** today.',
      selected: 'guide** today',
      html: '<p>Read <strong>the guide</strong> today.</p>',
    },
    { draft: 'See !guide', selected: 'guide', html: undefined },
  ])(
    'leaves the selection in $draft to ordinary paste',
    ({ draft, selected, html, linkSchemes }) => {
      vi.stubGlobal('window', {});
      const { editor, feature } = renderHarness(undefined, { linkSchemes });
      for (const [index, line] of draft.split('\n').entries()) {
        if (index) Editor.insertBreak(editor);
        Editor.insertText(editor, line);
      }
      const offset = draft.indexOf(selected);
      Transforms.select(editor, {
        anchor: { path: [0, 0], offset },
        focus: { path: [0, 0], offset: offset + selected.length },
      });
      const event = paste('https://example.org');
      act(() => feature.onPaste(event as never));

      expect(event.preventDefault).not.toHaveBeenCalled();
      const content = composeTextMessage(editor, true, undefined, linkSchemes);
      expect(content?.body).toBe(draft);
      expect(content?.formatted_body).toBe(html);
    }
  );

  it('keeps a Markdown spoiler hidden when pasting into an italicized leaf', () => {
    vi.stubGlobal('window', {});
    const { editor, feature } = renderHarness();
    const draft = '||secret release date||';
    editor.insertText(draft);
    Transforms.select(editor, Editor.range(editor, []));
    Editor.addMark(editor, 'italic', true);
    expect(composeTextMessage(editor, true, undefined)?.formatted_body).toBe(
      '<p><i><span data-mx-spoiler>secret release date</span></i></p>'
    );
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: draft.indexOf('release') },
      focus: { path: [0, 0], offset: draft.lastIndexOf('||') },
    });
    const url = 'https://example.org/docs';
    const event = paste(url);
    act(() => {
      feature.onPaste(event as never);
      if (!event.preventDefault.mock.calls.length) editor.insertText(url);
    });

    const composed = composeTextMessage(editor, true, undefined);
    expect(composed).toMatchObject({
      body: `||secret ${url}||`,
      formatted_body: `<p><i><span data-mx-spoiler>secret ${url}</span></i></p>`,
    });
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('keeps a Markdown spoiler spanning marked and unmarked leaves hidden', () => {
    vi.stubGlobal('window', {});
    const { editor, feature } = renderHarness();
    const draft = '||secret Q4 ||';
    editor.insertText(draft);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: draft.indexOf('Q4') },
      focus: { path: [0, 0], offset: draft.lastIndexOf('||') },
    });
    Editor.addMark(editor, 'italic', true);
    const html = '<p><span data-mx-spoiler>secret <i>Q4 </i></span></p>';
    expect(composeTextMessage(editor, true, undefined)?.formatted_body).toBe(html);
    Transforms.select(editor, {
      anchor: Editor.start(editor, []),
      focus: { path: [0, 1], offset: 2 },
    });
    const event = paste('https://example.org/docs');
    act(() => feature.onPaste(event as never));

    expect(composeTextMessage(editor, true, undefined)).toMatchObject({
      body: draft,
      formatted_body: html,
    });
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('links a Markdown table cell to a URL containing a pipe without losing its neighbor', () => {
    vi.stubGlobal('window', {});
    const { editor, feature } = renderHarness();
    editor.insertText('| Label | Neighbor |');
    editor.insertBreak();
    editor.insertText('| --- | --- |');
    editor.insertBreak();
    editor.insertText('| guide | Keep |');
    Transforms.select(editor, {
      anchor: { path: [2, 0], offset: 2 },
      focus: { path: [2, 0], offset: 7 },
    });
    const event = paste('https://example.org/search?q=a|b');
    act(() => feature.onPaste(event as never));

    const html = composeTextMessage(editor, true, undefined)?.formatted_body?.replaceAll('\n', '');
    expect(html).toContain('<td><a href="https://example.org/search?q=a%7Cb">guide</a></td>');
    expect(html).toContain('<td>Keep</td>');
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it.each([
    ['/notice', 'm.notice', true],
    ['/me', 'm.emote', true],
    ['/notice', 'm.notice', false],
    ['/me', 'm.emote', false],
  ])('links text after %s (message type: %s, Markdown: %s)', (command, msgtype, isMarkdown) => {
    vi.stubGlobal('window', {});
    const { editor, feature } = renderHarness(undefined, { isMarkdown });
    withInlineElements(editor);
    editor.insertText(`${command} Read the guide.`);
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: command.length + 6 },
      focus: { path: [0, 0], offset: command.length + 15 },
    });
    const url = 'https://example.org/docs';
    const event = paste(url);
    act(() => feature.onPaste(event as never));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    const html = `Read <a href="${url}">the guide</a>.`;
    expect(composeTextMessage(editor, isMarkdown, undefined)).toMatchObject({
      msgtype,
      body: isMarkdown ? `Read [the guide](${url}).` : 'Read the guide.',
      formatted_body: isMarkdown ? `<p>${html}</p>` : html,
    });
  });

  it.each([
    ['file', 'docs'],
    ['oversized URL', 'x'.repeat(MINDROOM_PASTE_EVENT_CONTENT_BUDGET_BYTES)],
    ['URL that exceeds budget only when escaped', '|'.repeat(10_000)],
  ])('gives attachment handling priority for a pasted %s', async (kind, path) => {
    const prepare = vi.fn<Parameters<typeof useRoomInputAttachments>[0]['createUploadItems']>(
      async () => []
    );
    const { editor, feature } = renderHarness(prepare);
    editor.insertText('label');
    Transforms.select(editor, Editor.range(editor, []));
    const url = `https://example.org/${path}`;
    const event = paste(url);
    const file = new File(['content'], 'notes.txt');
    if (kind === 'file') Object.assign(event.clipboardData, { files: [file] });
    await act(async () => feature.onPaste(event as never));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    const attached = prepare.mock.calls[0]?.[0][0];
    if (kind === 'file') expect(attached).toBe(file);
    else expect(await attached?.text()).toBe(url);
    expect(toPlainText(editor.children)).toBe('label');
  });

  it.each([undefined, '$thread'])(
    'handles native code paste in room and thread drafts (%s)',
    (thread) => {
      const getPasteSource = vi.fn(() => 'code');
      vi.stubGlobal('window', { ...globalThis.window, mindroomDesktop: { getPasteSource } });
      const harness = renderHarness();
      if (thread) harness.changeThread(thread);
      Transforms.select(harness.editor, Editor.start(harness.editor, []));
      const event = paste('git status');
      act(() => harness.feature.onPaste(event as never));
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(getPasteSource).toHaveBeenCalledOnce();
      expect(toPlainText(harness.editor.children)).toBe('`git status`');
    }
  );

  it.each([
    ['/join', ' #engineering:example.org', true, '#engineering:example.org', ''],
    [
      '/kick ',
      '@one:example.org\n@two:example.org',
      false,
      '@one:example.org\n@two:example.org',
      '',
    ],
    ['/leave', '/tmp/script\n', false, undefined, ''],
    ['/leave', '/tmp/script\n', false, undefined, 'old'],
    ['/notice', ' hello', true, undefined, ''],
  ])(
    'uses ordinary paste (%s, %j, markdown=%s, args=%s, replacing %s)',
    (prefix, text, isMarkdown, args, suffix) => {
      vi.stubGlobal('window', {
        ...globalThis.window,
        mindroomDesktop: { getPasteSource: () => 'code' },
      });
      const { editor, feature } = renderHarness(undefined, { isMarkdown });
      Transforms.select(editor, Editor.start(editor, []));
      Editor.insertText(editor, prefix + suffix);
      if (suffix) {
        const end = Editor.end(editor, []);
        Transforms.select(editor, { anchor: end, focus: { ...end, offset: prefix.length } });
      }
      const event = paste(text);
      act(() => {
        feature.onPaste(event as never);
        if (!event.preventDefault.mock.calls.length) {
          for (const [index, line] of text.split('\n').entries()) {
            if (index) Editor.insertBreak(editor);
            Editor.insertText(editor, line);
          }
        }
      });
      expect(readActingCommand(editor.children, actingCommands)?.args).toBe(args);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(toPlainText(editor.children)).toBe(prefix + text);
    }
  );

  it('still smart-pastes when replacing the command word itself', () => {
    vi.stubGlobal('window', {
      ...globalThis.window,
      mindroomDesktop: { getPasteSource: () => 'code' },
    });
    const { editor, feature } = renderHarness();
    Transforms.select(editor, Editor.start(editor, []));
    Editor.insertText(editor, '/join ');
    Transforms.select(editor, { anchor: Editor.end(editor, []), focus: Editor.start(editor, []) });
    const event = paste('/kick @user:example.org');
    act(() => feature.onPaste(event as never));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(toPlainText(editor.children)).toBe('`/kick @user:example.org`');
  });

  it('sends a literal command when Terminal paste replaces a whole Markdown code draft', () => {
    vi.stubGlobal('window', {
      ...globalThis.window,
      mindroomDesktop: { getPasteSource: () => 'code' },
    });
    const { editor, feature } = renderHarness();
    Transforms.select(editor, Editor.start(editor, []));
    act(() => feature.onPaste(paste('git status') as never));
    Transforms.select(editor, { anchor: Editor.start(editor, []), focus: Editor.end(editor, []) });
    const text = '/notice hello';
    const event = paste(text);
    act(() => {
      feature.onPaste(event as never);
      if (!event.preventDefault.mock.calls.length) Editor.insertText(editor, text);
    });
    expect(composeTextMessage(editor, true, undefined)).toMatchObject({
      body: '`/notice hello`',
      formatted_body: expect.stringContaining('<code>/notice hello</code>'),
    });
  });

  it.each([
    [['    echo '], 'hi', 'echo hi'],
    [['    echo hi', '    '], 'git status', 'echo hi\ngit status'],
    [['    echo hi', '  \t'], 'git status', 'echo hi\ngit status'],
  ] as const)(
    'sends a Terminal paste inside indented Markdown code literally (%j)',
    (lines, text, code) => {
      vi.stubGlobal('window', {
        ...globalThis.window,
        mindroomDesktop: { getPasteSource: () => 'code' },
      });
      const { editor, feature } = renderHarness();
      Transforms.select(editor, Editor.start(editor, []));
      for (const [index, line] of lines.entries()) {
        if (index) Editor.insertBreak(editor);
        Editor.insertText(editor, line);
      }
      const event = paste(text);
      act(() => {
        feature.onPaste(event as never);
        if (!event.preventDefault.mock.calls.length) Editor.insertText(editor, text);
      });
      expect(composeTextMessage(editor, true, undefined)).toMatchObject({
        body: lines.join('\n') + text,
        formatted_body: `<pre><code>${code}\n</code></pre>`,
      });
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
  );

  it('does not send smart-pasted code in a rich link as a bare command', () => {
    vi.stubGlobal('window', {
      ...globalThis.window,
      mindroomDesktop: { getPasteSource: () => 'code' },
    });
    const { editor, feature } = renderHarness(undefined, { isMarkdown: false });
    withInlineElements(editor);
    Transforms.insertNodes(editor, createLinkElement('https://example.org', ' linked text'), {
      at: Editor.start(editor, []),
    });
    Transforms.select(editor, Editor.start(editor, [0, 1]));
    const event = paste('/compact');
    act(() => feature.onPaste(event as never));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(composeTextMessage(editor, false, undefined)).toMatchObject({
      body: '`/compact` linked text',
      formatted_body: '<a href="https://example.org"><code>/compact</code> linked text</a>',
    });
  });

  it.each([
    { stagedListKey: 'staged-list', trusted: true, text: 'git status' },
    { stagedListKey: undefined, trusted: false, text: 'git status' },
    { stagedListKey: undefined, trusted: true, text: '  \n' },
  ])(
    'does not intercept staged, untrusted, or whitespace-only pastes (%j)',
    ({ stagedListKey, trusted, text }) => {
      const getPasteSource = vi.fn(() => 'code');
      vi.stubGlobal('window', { ...globalThis.window, mindroomDesktop: { getPasteSource } });
      const harness = renderHarness(undefined, { stagedListKey });
      const event = paste(text, trusted);
      act(() => harness.feature.onPaste(event as never));
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(getPasteSource).not.toHaveBeenCalled();
    }
  );

  it('attaches the original text if only the smart wrapper goes over budget', async () => {
    const getPasteSource = vi.fn(() => 'code');
    vi.stubGlobal('window', { ...globalThis.window, mindroomDesktop: { getPasteSource } });
    const prepare = vi.fn<Parameters<typeof useRoomInputAttachments>[0]['createUploadItems']>(
      async () => []
    );
    const harness = renderHarness(prepare);
    Transforms.select(harness.editor, Editor.start(harness.editor, []));
    const overhead = contentBytes({
      msgtype: MsgType.Text,
      body: '',
      format: 'org.matrix.custom.html',
      formatted_body: '',
    });
    const text = 'x'.repeat(Math.floor((MINDROOM_PASTE_EVENT_CONTENT_BUDGET_BYTES - overhead) / 2));
    const event = paste(text);
    await act(async () => harness.feature.onPaste(event as never));
    expect(getPasteSource).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(await prepare.mock.calls[0]?.[0][0]?.text()).toBe(text);
    expect(toPlainText(harness.editor.children)).toBe('');
  });
});

describe('attachment staging ownership', () => {
  it('keeps a parked batch behind independently typed text with the same caption', async () => {
    const harness = renderHarness(undefined, { view: 'parked-batch', durable: true });
    const { store, editor } = harness;
    const threadId = '$parked-batch';
    harness.changeThread(threadId);
    editor.onChange = harness.onEditorChange;
    const caption = 'Caption for the undelivered file';
    await act(async () => Transforms.insertText(editor, caption));
    const key = getRoomInputDraftKey('@tester:example.org', ROOM_ID, threadId);
    const recovery = parkedUploadAtomFamily(key);
    const file = createUploadItem('undelivered.txt');
    const laterFile = createUploadItem('also-undelivered.txt');
    const sourceReply = composerReplyDraftAtom(ROOM_ID, 'retiring-board');
    const receivingReply = composerReplyDraftAtom(ROOM_ID, 'parked-batch');
    const reply = { userId: '@other:example.org', eventId: '$reply', body: 'Question' };
    act(() => {
      store.set(sourceReply, reply);
      parkUploadDraft(store, {
        key,
        items: [file],
        fragment: [{ type: 'paragraph', children: [{ text: caption }] }],
        reply: { atom: sourceReply, value: reply, view: 'retiring-board' },
      });
      // Adding files without text must not break the earlier caption's Reply selection.
      parkUploadDraft(store, { key, items: [laterFile], fragment: [] });
    });
    expect(harness.feature.access.snapshot().staged).toEqual([]);
    expect(toPlainText(editor.children)).toBe(caption);
    expect(store.get(receivingReply)).toBeUndefined();

    act(() => forgetConversationComposerDraft(store, ROOM_ID, 'retiring-board'));
    await act(async () => Transforms.delete(editor, { at: Editor.range(editor, []) }));
    expect(harness.feature.access.snapshot().staged).toEqual([file, laterFile]);
    expect(toPlainText(editor.children)).toBe(caption);
    expect(store.get(receivingReply)).toBe(reply);
    expect([...roomIdToReplyDraftAtomFamily.getParams()]).not.toContain(
      composerStateKey(ROOM_ID, 'retiring-board')
    );

    act(() => harness.renderer.update(React.createElement(React.Fragment)));
    harness.changeThread(threadId);
    expect(toPlainText(editor.children)).toBe(caption);
    expect(harness.feature.access.snapshot().staged).toEqual([file, laterFile]);
    expect(store.get(recovery)).toBeUndefined();
  });

  it.each(['unmount', 'session ends'] as const)(
    'finishes file preparation only for a surviving draft: %s',
    async (exit) => {
      let finish!: (items: TUploadItem[]) => void;
      const prepare = vi.fn(
        () =>
          new Promise<TUploadItem[]>((resolve) => {
            finish = resolve;
          })
      );
      const harness = renderHarness(prepare, { view: 'stable-orchard-draft', durable: true });
      const item = createUploadItem('notes.txt');
      const files = harness.feature.itemsAtom;
      act(() =>
        harness.feature.onPaste({
          clipboardData: { files: [item.file] },
          preventDefault: vi.fn(),
        } as never)
      );
      expect(harness.store.get(files.pendingStaging)).toBe(1);
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith([item.file]));
      act(() => harness.renderer.unmount());
      if (exit === 'session ends') forgetComposerStateOfSession(harness.store);
      await act(async () => finish([item]));
      expect(harness.store.get(files.pendingStaging)).toBe(0);
      expect(harness.store.get(files)).toEqual(exit === 'unmount' ? [item] : []);
    }
  );

  it.each([false, true])(
    'does not recover a delayed paste after logout (preparation failure: %s)',
    async (fails) => {
      let finish!: (items: TUploadItem[]) => void;
      let prepared!: TUploadItem[];
      const harness = renderHarness((files, getMetadata) => {
        prepared = files.map((file, index) => ({
          file,
          originalFile: file,
          encInfo: undefined,
          metadata: getMetadata!(file, index),
          prepError: fails
            ? toMatrixUploadError(new Error('Preparation failed'), 'create')
            : undefined,
        }));
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      harness.changeThread('$logout');
      act(() => {
        harness.feature.onPaste({
          clipboardData: {
            files: [],
            types: ['text/plain'],
            getData: (type: string) => (type === 'text/plain' ? 'large paste\n'.repeat(6000) : ''),
          },
          preventDefault: vi.fn(),
        } as never);
        harness.renderer.unmount();
        clearRoomInputDrafts('@tester:example.org');
      });
      await act(async () => {
        finish(prepared);
        await Promise.resolve();
      });
      expect(
        harness.store.get(
          roomIdToMsgDraftAtomFamily(
            getRoomInputDraftKey('@tester:example.org', ROOM_ID, '$logout')
          )
        )
      ).toEqual([]);
      expect(harness.feature.access.snapshot(ROOM_ID).staged).toHaveLength(0);
    }
  );

  it.each([false, true])(
    'returns a delayed paste to its starting thread (preparation failure: %s)',
    async (fails) => {
      let finish!: (items: TUploadItem[]) => void;
      let prepared!: TUploadItem[];
      const harness = renderHarness((files, getMetadata) => {
        prepared = files.map((file, index) => ({
          file,
          originalFile: file,
          encInfo: undefined,
          metadata: getMetadata!(file, index),
          prepError: fails
            ? toMatrixUploadError(new Error('Preparation failed'), 'create')
            : undefined,
        }));
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      withInlineElements(harness.editor);
      harness.changeThread('$paste-source');
      const text = 'large paste\n'.repeat(6000);
      act(() => {
        harness.feature.onPaste({
          clipboardData: {
            files: [],
            types: ['text/plain'],
            getData: (type: string) => (type === 'text/plain' ? text : ''),
          },
          preventDefault: vi.fn(),
        } as never);
      });
      expect(harness.feature.isPreparingNow()).toBe(true);
      expect(harness.feature.isPreparing).toBe(true);
      harness.changeThread('$paste-other');
      await act(async () => {
        Transforms.insertText(harness.editor, 'Keep this draft');
        harness.onEditorChange();
        finish(prepared);
        await Promise.resolve();
      });
      expect(harness.feature.isPreparing).toBe(false);
      expect(harness.editor.children).toEqual([
        { type: 'paragraph', children: [{ text: 'Keep this draft' }] },
      ]);
      expect(harness.feature.access.snapshot().staged).toHaveLength(0);
      const fileName = prepared[0]!.file.name;
      const marker = expect.objectContaining({ type: 'paste-marker', fileName });
      const sourceDraft = roomIdToMsgDraftAtomFamily(
        getRoomInputDraftKey('@tester:example.org', ROOM_ID, '$paste-source')
      );
      // Check the stored draft before Slate can normalize it when switching back.
      expect(harness.store.get(sourceDraft)).toEqual([
        { type: 'paragraph', children: fails ? [{ text }] : [{ text: '' }, marker, { text: '' }] },
      ]);
      harness.changeThread('$paste-source');
      expect(harness.feature.access.snapshot().staged.map((item) => item.file)).toEqual(
        prepared.map((item) => item.file)
      );
      const restored = toPlainText(harness.editor.children);
      expect(restored).toContain(fails ? text : fileName);
      if (!fails) {
        act(() => harness.editor.insertText('x'));
        expect(toPlainText(harness.editor.children)).toBe(`${restored}x`);
      }
    }
  );

  it('preserves paste files with their thread draft and excludes them from another thread', async () => {
    const harness = renderHarness();
    harness.changeThread('$first');
    const item = createPasteItem();
    await act(async () => {
      Transforms.insertNodes(harness.editor, createRoomInputPasteMarkerElement(pasteMarker));
      harness.feature.access.append(ROOM_ID, [item]);
      harness.onEditorChange();
    });
    harness.changeThread('$second');
    await act(async () => {
      Transforms.insertText(harness.editor, 'Another draft');
      harness.onEditorChange();
    });
    expect(harness.feature.access.snapshot().staged).toHaveLength(0);
    expect(harness.feature.access.snapshot(ROOM_ID).staged.map((entry) => entry.file)).toEqual([
      item.file,
    ]);
    expect(harness.renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    harness.changeThread('$first');
    expect(JSON.stringify(harness.editor.children)).toContain(pasteMarker.fileName);
    expect(harness.feature.access.snapshot().staged.map((entry) => entry.file)).toEqual([
      item.file,
    ]);
    expect(harness.renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(1);
    await act(async () => {
      resetEditor(harness.editor);
      harness.onEditorChange();
    });
    expect(harness.feature.access.snapshot(ROOM_ID).staged).toHaveLength(0);
  });

  it('auto-zips sub-1-MB app logs even with the general auto-zip setting off', async () => {
    diagnostics.buildDiagnosticsExport.mockResolvedValue(diagnosticsExport(SAMPLE_LOGS));
    const harness = renderHarness(preparePlainFiles);
    const staged = () => harness.feature.access.snapshot().staged;
    expect(harness.store.get(settingsAtom).autoZipLargeFiles).toBe(false);

    await act(async () => {
      harness.feature.attachAppLogs();
      await vi.waitFor(() =>
        expect(staged()).toMatchObject([
          {
            file: { name: `${DIAGNOSTICS_FILE}.zip`, type: 'application/zip' },
            compression: {
              status: 'compressed',
              sourceFile: { name: DIAGNOSTICS_FILE, type: 'application/json' },
            },
          },
        ])
      );
    });
    const compression = staged()[0]!.compression;
    expect(compression?.status === 'compressed' && (await compression.sourceFile?.text())).toBe(
      SAMPLE_LOGS
    );
  });

  it.each(['no-savings', 'no CompressionStream'])('stages raw app logs with %s', async (reason) => {
    const unsupported = reason === 'no CompressionStream';
    if (unsupported) vi.stubGlobal('CompressionStream', undefined);
    const text = unsupported ? SAMPLE_LOGS : '{}';
    diagnostics.buildDiagnosticsExport.mockResolvedValue(diagnosticsExport(text));
    const prepare = vi.fn(preparePlainFiles);
    const harness = renderHarness(prepare);
    const staged = () => harness.feature.access.snapshot().staged;

    await act(async () => {
      harness.feature.attachAppLogs();
      await vi.waitFor(() => {
        expect(staged()).toMatchObject([
          { file: { name: DIAGNOSTICS_FILE, type: 'application/json' } },
        ]);
        expect(staged()[0]!.compression).toBeUndefined();
      });
    });
    await expect(staged()[0]!.file.text()).resolves.toBe(text);
    expect(prepare).toHaveBeenCalledTimes(unsupported ? 1 : 0);
  });

  it.each([false, true])('stages a picked 1.024 MB file with auto-zip %s', async (enabled) => {
    const file = new File([`"${'x'.repeat(1_024_000 - 2)}"`], 'example.json', {
      type: 'application/json',
    });
    vi.spyOn(dom, 'selectFile').mockResolvedValueOnce([file]);
    const harness = renderHarness(preparePlainFiles);
    harness.store.set(settingsAtom, { ...DEFAULT_SETTINGS, autoZipLargeFiles: enabled });

    await act(async () => {
      harness.feature.pickFiles();
      await vi.waitFor(() => {
        const staged = harness.feature.access.snapshot().staged;
        expect(staged).toHaveLength(1);
        expect(staged[0]!.compression?.status).toBe(enabled ? 'compressed' : undefined);
        expect(staged[0]!.file.name).toBe(enabled ? `${file.name}.zip` : file.name);
        if (!enabled) expect(staged[0]!.file).toBe(file);
      });
    });
  });

  it('drops app logs whose file is still being prepared as the composer moves to another thread', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    diagnostics.buildDiagnosticsExport.mockResolvedValue({
      fileName: 'mindroom-diagnostics-x.json',
      blob: new Blob(['{}']),
    });
    let finishPreparing!: () => void;
    const prepare = vi.fn(
      (files: File[]) =>
        new Promise<TUploadItem[]>((resolve) => {
          finishPreparing = () =>
            resolve(
              files.map((file) => ({
                file,
                originalFile: file,
                encInfo: undefined,
                metadata: { markedAsSpoiler: false },
              }))
            );
        })
    );
    const harness = renderHarness(prepare);
    harness.changeThread('$asked');

    act(() => harness.feature.attachAppLogs());
    await act(async () => {
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    });
    harness.changeThread('$other');
    await act(async () => {
      finishPreparing();
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    });

    expect(harness.feature.access.snapshot(ROOM_ID).staged).toHaveLength(0);
    warn.mockRestore();
  });

  it('attaches app logs only in the room they were asked for in, never in another', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    let finishExport!: (built: { fileName: string; blob: Blob }) => void;
    diagnostics.buildDiagnosticsExport.mockReturnValue(
      new Promise((resolve) => {
        finishExport = resolve;
      })
    );
    let finishPreparing!: () => void;
    const prepare = vi.fn(
      (files: File[]) =>
        new Promise<TUploadItem[]>((resolve) => {
          finishPreparing = () =>
            resolve(
              files.map((file) => ({
                file,
                originalFile: file,
                encInfo: undefined,
                metadata: { markedAsSpoiler: false },
              }))
            );
        })
    );
    const harness = renderHarness(prepare);

    // Asked in A, the composer moves to B while the export runs, then back to A while the file
    // is prepared.
    act(() => harness.feature.attachAppLogs());
    expect(harness.feature.isPreparingNow()).toBe(true);
    expect(harness.feature.access.snapshot().staged).toHaveLength(0);
    harness.changeRoom(OTHER_ROOM);
    expect(harness.feature.isPreparingNow()).toBe(false);
    await act(async () => {
      finishExport({ fileName: 'mindroom-diagnostics-x.json', blob: new Blob(['{}']) });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    });
    harness.changeRoom(ROOM_ID);
    await act(async () => {
      finishPreparing();
      await vi.waitFor(() =>
        expect(harness.feature.access.snapshot(ROOM_ID).staged).toHaveLength(1)
      );
    });

    expect(harness.feature.isPreparingNow()).toBe(false);
    expect(harness.feature.access.snapshot(OTHER_ROOM).staged).toHaveLength(0);
    expect(harness.feature.access.snapshot(ROOM_ID).staged[0]!.file.name).toBe(
      'mindroom-diagnostics-x.json'
    );
  });

  it.each(['room', 'thread'])(
    'cancels app log auto-zip when the %s changes during export',
    async (scope) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let finishExport!: (built: ReturnType<typeof diagnosticsExport>) => void;
      diagnostics.buildDiagnosticsExport.mockReturnValue(new Promise((r) => (finishExport = r)));
      const harness = renderHarness(preparePlainFiles);
      act(() => harness.feature.attachAppLogs());
      if (scope === 'room') harness.changeRoom(OTHER_ROOM);
      else harness.changeThread('$other');
      const abort = vi.spyOn(AbortController.prototype, 'abort');
      await act(async () => {
        finishExport(diagnosticsExport(SAMPLE_LOGS));
        await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
      });
      expect(warn).toHaveBeenCalledWith('[composer] files not attached: the conversation changed');
      expect(harness.store.get(composerUploadItemsAtom(ROOM_ID, undefined))).toEqual([]);
      expect(harness.store.get(composerUploadItemsAtom(OTHER_ROOM, undefined))).toEqual([]);
    }
  );

  it('stages nothing when the app logs cannot be built', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    diagnostics.buildDiagnosticsExport.mockRejectedValue(new Error('storage gone'));
    const prepare = vi.fn(async () => []);
    const harness = renderHarness(prepare);

    await act(async () => {
      harness.feature.attachAppLogs();
      expect(harness.feature.isPreparingNow()).toBe(true);
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    });

    expect(harness.feature.isPreparingNow()).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
    expect(harness.feature.access.snapshot().staged).toHaveLength(0);
    warn.mockRestore();
  });

  it('defers change listeners until publication completes and honors unsubscribe', async () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const item = {
      ...createUploadItem('failed.txt'),
      prepError: toMatrixUploadError(new Error('preparation failed'), 'create'),
    };
    const listener = vi.fn(() => access.snapshot().staged.map(({ file }) => access.upload(file)));
    const unsubscribe = access.subscribe(listener);
    act(() => {
      access.append(ROOM_ID, [item]);
    });
    expect(listener).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
    });
    expect(listener.mock.results.at(-1)?.value).toEqual([
      { file: item.file, status: UploadStatus.Error, error: item.prepError },
    ]);
    listener.mockClear();
    act(() => {
      access.remove(ROOM_ID, [item.file]);
    });
    unsubscribe();
    await act(async () => {
      await Promise.resolve();
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it('publishes append, metadata replacement, and removal synchronously', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const item = createUploadItem('report.txt');
    act(() => {
      access.append(ROOM_ID, [item]);
      expect(access.snapshot().staged).toEqual([item]);
    });
    const card = harness.renderer.root.findByType(UploadCardRenderer);
    act(() => {
      card.props.setMetadata(item, { markedAsSpoiler: true });
      expect(access.snapshot().staged[0]!.metadata).toEqual({ markedAsSpoiler: true });
      access.remove(ROOM_ID, [item.file]);
      expect(access.snapshot().staged).toEqual([]);
    });
  });

  it('rebases ordinary pastes on transfer without changing explicitly scoped peers', () => {
    const store = createStore();
    const room = composerUploadItemsAtom(ROOM_ID, undefined);
    const thread = composerUploadItemsAtom(ROOM_ID, 'app-thread');
    const ordinary = createPasteItem();
    const scoped = createPasteItem();
    const key = getRoomInputDraftKey('@tester:example.org', ROOM_ID, '$sdk-origin');
    const items = [ordinary, scoped];
    const affinities = (board: typeof room) => store.get(board.rows).map((row) => row.key);
    store.set(room, { type: 'PUT', item: ordinary, pasteKey: null });
    store.set(room, { type: 'PUT', item: scoped, pasteKey: key });
    store.set(thread, { type: 'PUT', item: items, from: room.rows });
    expect(affinities(thread)).toEqual([undefined, key]);
    store.set(room, { type: 'DETACH', files: items.map(({ file }) => file) });
    store.set(room, { type: 'PUT', item: items, from: thread.rows, pasteKey: null });
    expect(affinities(room)).toEqual([null, key]);
  });

  it('transfers without withdrawing a claim, but explicit removal reaches detached sends', () => {
    const holder = renderHarness();
    const detached = renderHarness();
    const other = renderHarness();
    const item = createPasteItem();
    const fragment = () => [
      {
        type: 'paragraph' as const,
        children: [{ text: 'Words' }, createRoomInputPasteMarkerElement(pasteMarker)],
      },
    ];
    const original = fragment();
    const card = () => holder.renderer.root.findByType(UploadCardRenderer);
    let first!: AttachmentBatch;
    let second!: AttachmentBatch;
    act(() => {
      holder.feature.access.append(ROOM_ID, [item]);
      first = holder.feature.access.claim([item]);
      second = detached.feature.access.claim([item]);
      holder.feature.access.release(ROOM_ID, [item.file]);
    });
    expect(first.items).toEqual([item]);
    first.pruneWithdrawnPastes(original);
    expect(getRoomInputPasteMarkerFileNames(original)).toEqual(new Set([item.file.name]));
    expect(holder.feature.access.snapshot(ROOM_ID).staged).toEqual([]);
    expect(holder.mx.cancelUpload).not.toHaveBeenCalled();
    act(() => holder.feature.access.append(ROOM_ID, [item]));
    holder.rerender(other.store);
    expect(holder.feature.access.snapshot(ROOM_ID).staged).toEqual([]);
    holder.rerender();
    expect(card().props.canUseOriginal).toBe(false);
    act(() => detached.renderer.unmount());
    expect(second.items).toEqual([item]);

    act(() => other.feature.access.remove(ROOM_ID, [item.file]));
    expect(second.items).toEqual([]);
    expect(first.items).toEqual([]);
    expect(first.pastes).toEqual([item]);
    second.pruneWithdrawnPastes(original);
    expect(getRoomInputPasteMarkerFileNames(original)).toEqual(new Set());
    expect(toPlainText(original)).toBe('Words');
    const retried = first.reclaim(item.file);
    const retryDraft = fragment();
    retried.pruneWithdrawnPastes(retryDraft);
    expect(getRoomInputPasteMarkerFileNames(retryDraft)).toEqual(new Set());
    retried.settle();
    expect(holder.feature.access.snapshot().staged).toEqual([item]);
    expect(card().props.canUseOriginal).toBe(true);
    first.settle();
    second.settle();
  });

  it('removes the exact live paste chip on Cancel and the remaining one on Remove All', async () => {
    const harness = renderHarness(undefined, { stagedListKey: 'hidden-staged-key' });
    withInlineElements(harness.editor);
    const { access } = harness.feature;
    const first = createPasteItem();
    const otherMarker = {
      ...pasteMarker,
      id: 'paste-dce427',
      fileName: 'mindroom-paste-dce427.txt',
    };
    const other = {
      ...createUploadItem(otherMarker.fileName),
      metadata: { markedAsSpoiler: false, mindroomPasteAttachment: otherMarker },
    };
    act(() => {
      Transforms.insertText(harness.editor, 'Words');
      Transforms.insertNodes(harness.editor, [
        createRoomInputPasteMarkerElement(pasteMarker),
        { text: '' },
        createRoomInputPasteMarkerElement(otherMarker),
      ]);
      access.append(ROOM_ID, [first, other]);
    });
    expect(getRoomInputPasteMarkerFileNames(harness.editor.children)).toEqual(
      new Set([first.file.name, other.file.name])
    );
    const card = harness.renderer.root
      .findAllByType(UploadCardRenderer)
      .find(({ props }) => props.fileItem.file === first.file)!;
    await act(async () => card.props.onRemove(first.file));
    expect(getRoomInputPasteMarkerFileNames(harness.editor.children)).toEqual(
      new Set([other.file.name])
    );
    expect(access.snapshot().staged).toEqual([other]);

    const header = harness.renderer.root.findByType(UploadBoardHeader);
    await act(async () => header.props.onCancel([access.upload(other.file)]));
    expect(getRoomInputPasteMarkerFileNames(harness.editor.children)).toEqual(new Set());
    expect(toPlainText(harness.editor.children)).toBe('Words');
    expect(access.snapshot().staged).toEqual([]);
  });

  it('does not release a reacquired replacement when the old attempt settles late', async () => {
    const harness = renderHarness(undefined, { stagedListKey: 'reacquire' });
    const { access } = harness.feature;
    const detached = renderHarness();
    const item = createUploadItem('report.txt');
    const file = new File(['prepared bytes'], item.file.name);
    vi.spyOn(uploadPreparation, 'createRoomUploadItems').mockResolvedValueOnce([
      { ...item, file, encInfo: { v: 'v2' } as never },
    ]);
    let old!: AttachmentBatch;
    let next!: AttachmentBatch;
    act(() => {
      access.append(ROOM_ID, [item]);
      old = detached.feature.access.claim([item]);
    });
    let duringReplacement: TUploadItem[] | undefined;
    const listen = detached.store.sub(old.members, () => {
      if (old.items[0]?.file === file) duringReplacement = access.snapshot().staged;
    });
    onTestFinished(listen);
    let replacement!: TUploadItem;
    await act(async () => {
      replacement = (
        await harness.feature.prepareForSend(makeTestRoom(ROOM_ID, true), [item], { batch: old })
      )[0]!;
    });
    expect(replacement.file).toBe(file);
    expect(duringReplacement).toEqual([]);
    act(() => {
      access.remove(ROOM_ID, [file]);
      access.append(ROOM_ID, [replacement]);
      next = access.claim([replacement]);
      old.settle();
    });
    expect(access.snapshot().staged).not.toContain(replacement);
    act(() => next.settle());
    expect(access.snapshot().staged).toEqual([replacement]);
  });

  it('keeps a captured send and the board in sync when React drops memo caches', async () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const sourceFile = new File(['original'], 'photo.png', { type: 'image/png' });
    const item: TUploadItem = {
      ...createUploadItem('photo.webp'),
      compression: { status: 'compressed', sourceFile, originalSize: sourceFile.size },
    };
    const card = () => harness.renderer.root.findByType(UploadCardRenderer);
    let batch!: AttachmentBatch;
    act(() => {
      access.append(ROOM_ID, [item]);
      batch = access.claim([item]);
    });

    memoCache.revision += 1;
    harness.rerender();
    expect(harness.feature.access).not.toBe(access);
    expect(card().props.canUseOriginal).toBe(false);
    await act(() => card().props.onUseOriginal(item));
    expect(harness.feature.access.snapshot(ROOM_ID).staged).toEqual([item]);
    expect(harness.feature.access.snapshot().staged).toEqual([]);

    await act(() => card().props.setMetadata(item, { markedAsSpoiler: true }));
    expect(batch.items.map((entry) => entry.metadata)).toEqual([{ markedAsSpoiler: true }]);
    act(() => batch.settle());
    expect(harness.feature.access.snapshot().staged.map(({ file }) => file)).toEqual([item.file]);
    expect(card().props.canUseOriginal).toBe(true);
  });

  it('keeps a recorder upload when canceling only board uploads', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const selected = createUploadItem('selected.txt');
    const recording = createUploadItem('recording.ogg');
    let picked!: AttachmentBatch;
    let voice!: AttachmentBatch;
    act(() => {
      access.append(ROOM_ID, [selected]);
      picked = access.claim([selected]);
      voice = access.claim([recording]);
      harness.store.set(roomUploadAtomFamily(recording.file), { mxc: 'mxc://example.org/voice' });
    });
    const header = harness.renderer.root.findByType(UploadBoardHeader);
    act(() => {
      header.props.onCancel([access.upload(selected.file), access.upload(recording.file)]);
      expect(access.snapshot(ROOM_ID).staged).toEqual([]);
      expect(picked.items).toEqual([]);
      picked.settle();
      expect(voice.items).toEqual([recording]);
      expect(access.upload(recording.file)).toEqual({
        file: recording.file,
        status: UploadStatus.Success,
        mxc: 'mxc://example.org/voice',
      });
      voice.settle();
    });
  });

  it('does not expose or prune an unthreaded paste when the same board shows a thread draft', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const paste = createPasteItem();
    const picked = createUploadItem('shared.txt');
    act(() => access.append(ROOM_ID, [paste, picked]));
    harness.changeThread('$thread');
    act(() => {
      Transforms.insertText(harness.editor, 'Thread text');
      harness.onEditorChange();
    });
    expect(harness.feature.access.snapshot().staged).toEqual([picked]);
    harness.rerender();
    expect(harness.feature.access.snapshot().staged).toEqual([paste, picked]);
  });

  it('protects paste companions across editor reset but permits explicit removal', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const item = createPasteItem();
    harness.editor.children = [createRoomInputPasteMarkerElement(pasteMarker)];
    act(() => {
      access.append(ROOM_ID, [item]);
      const release = access.protectPasteItems([item]);
      resetEditor(harness.editor);
      harness.feature.onEditorChange();
      expect(access.snapshot(ROOM_ID).staged).toEqual([item]);
      expect(access.snapshot().staged).toEqual([]);
      access.remove(ROOM_ID, [item.file]);
      expect(access.snapshot().staged).toEqual([]);
      release();
    });
  });

  it('leaves an enrolled paste on the shared board when a reopened composer edits text', async () => {
    const harness = renderHarness(undefined, { view: 'stable-draft', durable: true });
    const { access } = harness.feature;
    const item = createPasteItem();
    let batch!: AttachmentBatch;
    act(() => {
      access.append(ROOM_ID, [item]);
      batch = access.claim([item]);
    });
    act(() => harness.renderer.update(React.createElement(React.Fragment)));
    harness.changeThread('$thread');

    await act(async () => {
      Transforms.insertText(harness.editor, 'Draft for the next message');
      harness.onEditorChange();
    });
    expect(harness.feature.access.snapshot(ROOM_ID).staged).toEqual([item]);
    expect(harness.feature.access.snapshot().staged).toEqual([]);
    act(() => batch.settle());
    act(harness.onEditorChange);
    expect(harness.feature.access.snapshot(ROOM_ID).staged).toEqual([]);
  });

  it('protects the replacement file until the original paste lease is released', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const item = createPasteItem();
    const replacement = { ...item, file: new File(['prepared bytes'], item.file.name) };
    act(() => {
      const release = access.protectPasteItems([item]);
      access.append(ROOM_ID, [replacement]);
      harness.feature.onEditorChange();
      expect(access.snapshot(ROOM_ID).staged).toEqual([replacement]);
      release();
      harness.feature.onEditorChange();
      expect(access.snapshot().staged).toEqual([]);
    });
  });

  it('keeps overlapping paste protection until every lease releases', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const item = createPasteItem();
    act(() => {
      access.append(ROOM_ID, [item]);
      const releaseFirst = access.protectPasteItems([item]);
      const releaseSecond = access.protectPasteItems([item]);
      releaseFirst();
      releaseFirst();
      harness.feature.onEditorChange();
      expect(access.snapshot(ROOM_ID).staged).toEqual([item]);
      releaseSecond();
      harness.feature.onEditorChange();
      expect(access.snapshot().staged).toEqual([]);
    });
  });

  it('cleans the owning room after unmount without disturbing another room', () => {
    const harness = renderHarness();
    const { access } = harness.feature;
    const first = createUploadItem('first.txt');
    const second = createUploadItem('second.txt');
    act(() => {
      access.append(ROOM_ID, [first]);
      access.append('!other:example.org', [second]);
      const batch = access.claim([first]);
      harness.renderer.unmount();
      access.remove(ROOM_ID, [first.file]);
      expect(access.snapshot(ROOM_ID).staged).toEqual([]);
      expect(batch.items).toEqual([]);
      batch.settle();
      expect(access.snapshot('!other:example.org').staged).toEqual([second]);
    });
  });

  it('tracks hasSendableFiles reactively as staged uploads fail and recover', () => {
    const harness = renderHarness();
    const item = createUploadItem('oversized.bin');
    expect(harness.feature.hasSendableFiles).toBe(false);

    act(() => harness.feature.access.append(ROOM_ID, [item]));
    expect(harness.feature.hasSendableFiles).toBe(true);

    act(() =>
      harness.store.set(roomUploadAtomFamily(item.file), { error: new Error('too large') })
    );
    expect(harness.feature.hasSendableFiles).toBe(false);

    act(() => harness.store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://example.org/ok' }));
    expect(harness.feature.hasSendableFiles).toBe(true);
  });

  it('keeps deferred Home staged files in one Home list across room switches and prepares/encrypts only on prepareForSend', async () => {
    const createSpy = vi.fn(async () => []);
    const homeKey = 'home-draft';
    const harness = renderHarness(createSpy, {
      stagedListKey: homeKey,
      view: HOME_ASK_VIEW,
      draftKey: homeKey,
    });
    const encRoom = makeTestRoom('!enc:example.org', true);
    const plainRoom = makeTestRoom('!plain:example.org', false);
    const stagedPaste = createPasteItem();

    // Staging via paste stays local/unencrypted without calling createUploadItems.
    act(() => harness.feature.access.append(ROOM_ID, [stagedPaste]));
    expect(createSpy).not.toHaveBeenCalled();

    // Switching rooms keeps the exact same Home-scoped list without modifying items.
    harness.changeRoom(encRoom.roomId, encRoom);
    expect(harness.store.get(composerUploadItemsAtom(homeKey, HOME_ASK_VIEW))).toEqual([
      stagedPaste,
    ]);
    expect(harness.feature.hasSendableFiles).toBe(true);

    // prepareForSend on encrypted room encrypts from originalFile, preserves metadata & owner, and replaces in-place.
    const encBlob = new File(['cipher'], stagedPaste.originalFile.name, {
      type: 'application/octet-stream',
    });
    const prepSpy = vi
      .spyOn(uploadPreparation, 'createRoomUploadItems')
      .mockResolvedValueOnce([
        {
          file: encBlob,
          originalFile: stagedPaste.originalFile,
          encInfo: { v: 'v2' } as never,
          metadata: stagedPaste.metadata,
        },
      ])
      .mockResolvedValueOnce([
        {
          file: stagedPaste.originalFile,
          originalFile: stagedPaste.originalFile,
          encInfo: undefined,
          metadata: stagedPaste.metadata,
        },
      ]);
    try {
      let preparedEnc!: TUploadItem[];
      await act(async () => {
        preparedEnc = await harness.feature.prepareForSend(encRoom);
      });
      expect(preparedEnc).toHaveLength(1);
      expect(preparedEnc[0]!.file).toBe(encBlob);
      expect(preparedEnc[0]!.encInfo).toBeTruthy();
      expect(harness.feature.access.snapshot().staged).toEqual(preparedEnc);

      // A transient upload error stays retryable via hasSendableFiles and re-prepares cleanly for an unencrypted room.
      act(() => harness.store.set(roomUploadAtomFamily(encBlob), { error: new Error('offline') }));
      expect(harness.feature.hasSendableFiles).toBe(true);
      harness.changeRoom(plainRoom.roomId, plainRoom);
      let preparedPlain!: TUploadItem[];
      await act(async () => {
        preparedPlain = await harness.feature.prepareForSend(plainRoom);
      });
      expect(preparedPlain[0]).toMatchObject({
        file: stagedPaste.originalFile,
        encInfo: undefined,
        metadata: stagedPaste.metadata,
      });
      expect(harness.store.get(roomUploadAtomFamily(stagedPaste.originalFile)).status).toBe(
        UploadStatus.Idle
      );
    } finally {
      prepSpy.mockRestore();
    }
  });

  it('compresses images inline, tracks isPreparing and ready-only hasSendableFiles, skips compressing items in prepareForSend, cancels on remove, and updates canUseOriginal reactively', async () => {
    vi.stubGlobal('VideoEncoder', class {});
    vi.stubGlobal('VideoDecoder', class {});
    mediaCompressMocks.compressImage.mockReset();
    mediaCompressMocks.compressVideo.mockReset();

    const makeSized = (name: string, type: string, size: number) => {
      const f = new File(['x'], name, { type });
      Object.defineProperty(f, 'size', { value: size });
      return f;
    };

    try {
      // 1. Inline image compression sets isPreparing / isPreparingNow until staging completes.
      const rawImg = makeSized('shot.png', 'image/png', 200 * 1024);
      const compressedImg = makeSized('shot.webp', 'image/webp', 40 * 1024);
      let resolveImg!: (val: unknown) => void;
      mediaCompressMocks.compressImage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveImg = resolve;
          })
      );

      const harness = renderHarness(async () => [], {
        stagedListKey: 'home-ask-key',
      });
      act(() => {
        harness.feature.onPaste({
          clipboardData: { files: [rawImg], items: [], getData: () => '' },
          preventDefault: vi.fn(),
        } as never);
      });
      expect(harness.feature.isPreparingNow()).toBe(true);
      expect(harness.feature.isPreparing).toBe(true);
      expect(harness.feature.hasSendableFiles).toBe(false);

      await vi.waitFor(() => expect(resolveImg).toBeTypeOf('function'));
      await act(async () => {
        resolveImg({
          file: compressedImg,
          originalSize: rawImg.size,
          compressedSize: compressedImg.size,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(harness.feature.isPreparingNow()).toBe(false);
      expect(harness.feature.isPreparing).toBe(false);
      expect(harness.feature.hasSendableFiles).toBe(true);
      const stagedImg = harness.feature.access.snapshot().staged[0];
      expect(stagedImg).toMatchObject({
        file: compressedImg,
        originalFile: compressedImg,
        compression: {
          status: 'compressed',
          sourceFile: rawImg,
          originalSize: rawImg.size,
        },
      });

      // Only the owning send can retry a failed deferred upload until it releases the card.
      const card = () => harness.renderer.root.findByType(UploadCardRenderer);
      expect(card().props.canUseOriginal).toBe(true);
      let batch!: AttachmentBatch;
      act(() => {
        batch = harness.feature.access.claim([stagedImg!]);
        harness.store.set(roomUploadAtomFamily(stagedImg!.file), {
          error: new Error('Temporary upload failure'),
        });
      });
      expect(card().props.canUseOriginal).toBe(false);
      expect.soft(card().props.onPrepareRetry).toBeUndefined();
      act(() => batch.settle());
      expect(card().props.canUseOriginal).toBe(true);
      expect(card().props.onPrepareRetry).toBeTypeOf('function');
      act(() => harness.feature.access.remove(ROOM_ID, [stagedImg!.file]));

      // 2. Async video compression keeps isPreparing true, hasSendableFiles false, and prepareForSend skips unready placeholders.
      const rawVideo = makeSized('screen.mov', 'video/quicktime', 4 * 1024 * 1024);
      const compressedVideo = makeSized('screen.mp4', 'video/mp4', 700 * 1024);
      const encVideo = makeSized('screen.mp4', 'application/octet-stream', 700 * 1024);
      let resolveVideo!: (val: unknown) => void;
      mediaCompressMocks.compressVideo.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveVideo = resolve;
          })
      );

      await act(async () => {
        harness.feature.onPaste({
          clipboardData: { files: [rawVideo], items: [], getData: () => '' },
          preventDefault: vi.fn(),
        } as never);
        await Promise.resolve();
      });

      expect(harness.feature.access.snapshot().staged[0]?.compression?.status).toBe('compressing');
      expect(harness.feature.isPreparing).toBe(true);
      expect(harness.feature.isPreparingNow()).toBe(true);
      expect(harness.feature.hasSendableFiles).toBe(false);
      expect(harness.renderer.root.findByType(UploadBoardHeader).props.compressingCount).toBe(1);

      const encRoom = makeTestRoom('!enc-home:example.org', true);
      expect(await harness.feature.prepareForSend(encRoom)).toEqual([]);

      const prepSpy = vi.spyOn(uploadPreparation, 'createRoomUploadItems').mockResolvedValueOnce([
        {
          file: encVideo,
          originalFile: compressedVideo,
          encInfo: { v: 'v2' } as never,
          metadata: { markedAsSpoiler: false },
        },
      ]);
      await act(async () => {
        resolveVideo({
          file: compressedVideo,
          originalSize: rawVideo.size,
          compressedSize: compressedVideo.size,
        });
        await new Promise((r) => setTimeout(r, 0));
      });
      await vi.waitFor(() => expect(harness.feature.isPreparing).toBe(false));
      expect(harness.feature.isPreparingNow()).toBe(false);
      expect(harness.feature.hasSendableFiles).toBe(true);
      expect(harness.renderer.root.findByType(UploadBoardHeader).props.compressingCount).toBe(0);

      let prepared!: TUploadItem[];
      await act(async () => {
        prepared = await harness.feature.prepareForSend(encRoom);
      });
      expect(prepared).toEqual([
        expect.objectContaining({
          file: encVideo,
          originalFile: compressedVideo,
          encInfo: { v: 'v2' },
          compression: {
            status: 'compressed',
            sourceFile: rawVideo,
            originalSize: rawVideo.size,
          },
        }),
      ]);
      prepSpy.mockRestore();

      // 3. Removing a compressing placeholder cancels compression and evicts its roomUploadAtomFamily key.
      const cancelSpy = vi.fn();
      const pendingFile = makeSized('cancel.mov', 'video/quicktime', 2 * 1024 * 1024);
      const placeholder: TUploadItem = {
        file: pendingFile,
        originalFile: pendingFile,
        encInfo: undefined,
        metadata: { markedAsSpoiler: false },
        compression: {
          status: 'compressing',
          progressAtom: atom(0.2),
          cancel: cancelSpy,
          useOriginal: vi.fn(),
        },
      };
      const removeAtomSpy = vi.spyOn(roomUploadAtomFamily, 'remove');
      act(() => {
        harness.feature.access.append(ROOM_ID, [placeholder]);
        harness.store.set(roomUploadAtomFamily(pendingFile), { status: UploadStatus.Idle });
        harness.feature.access.remove(ROOM_ID, [pendingFile]);
      });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(removeAtomSpy).toHaveBeenCalledWith(pendingFile);
      removeAtomSpy.mockRestore();
      harness.renderer.unmount();

      // 4. Collapsed board survival: video keeps compressing when cards unmount and auto-uploads when ready.
      const uploadContent = vi.fn(() => new Promise<{ content_uri: string }>(() => {}));
      const normalHarness = renderHarness(async () => [], {
        uploadContent,
      });
      const collapsedVideo = makeSized('collapsed.mov', 'video/quicktime', 3 * 1024 * 1024);
      const compressedCollapsed = makeSized('collapsed.mp4', 'video/mp4', 500 * 1024);
      let resolveCollapsed!: (val: unknown) => void;
      mediaCompressMocks.compressVideo.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCollapsed = resolve;
          })
      );
      const prepCollapsedSpy = vi
        .spyOn(uploadPreparation, 'createRoomUploadItems')
        .mockResolvedValueOnce([
          {
            file: compressedCollapsed,
            originalFile: compressedCollapsed,
            encInfo: undefined,
            metadata: { markedAsSpoiler: false },
          },
        ]);

      await act(async () => {
        normalHarness.feature.onPaste({
          clipboardData: { files: [collapsedVideo], items: [], getData: () => '' },
          preventDefault: vi.fn(),
        } as never);
        await Promise.resolve();
      });
      expect(normalHarness.feature.isPreparing).toBe(true);
      // Collapse the board so UploadCardRenderer unmounts while compression is active.
      act(() => {
        normalHarness.renderer.root.findByType(UploadBoardHeader).props.onToggle();
      });
      expect(normalHarness.renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
      expect(normalHarness.renderer.root.findByType(UploadBoardHeader).props.compressingCount).toBe(
        1
      );
      expect(uploadContent).not.toHaveBeenCalled();

      await act(async () => {
        resolveCollapsed({
          file: compressedCollapsed,
          originalSize: collapsedVideo.size,
          compressedSize: compressedCollapsed.size,
        });
        await new Promise((r) => setTimeout(r, 0));
      });
      await vi.waitFor(() => expect(normalHarness.feature.isPreparing).toBe(false));
      expect(normalHarness.feature.hasSendableFiles).toBe(true);
      expect(uploadContent).toHaveBeenCalledTimes(1);
      expect(uploadContent).toHaveBeenCalledWith(compressedCollapsed, expect.anything());
      prepCollapsedSpy.mockRestore();
      normalHarness.renderer.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides only the claimed files from the editable board and restores them after Cancel', async () => {
    mediaCompressMocks.compressImage.mockReset();
    const rawImg = new File(['raw'], 'shot.png', { type: 'image/png' });
    Object.defineProperty(rawImg, 'size', { value: 120 * 1024 });
    const compressedImg = new File(['cmp'], 'shot.webp', { type: 'image/webp' });
    Object.defineProperty(compressedImg, 'size', { value: 24 * 1024 });
    mediaCompressMocks.compressImage.mockResolvedValueOnce({
      file: compressedImg,
      originalSize: rawImg.size,
      compressedSize: compressedImg.size,
    });

    const homeKey = 'home-sending-deferred';
    const harness = renderHarness(async () => [], {
      stagedListKey: homeKey,
      view: HOME_ASK_VIEW,
      draftKey: homeKey,
    });

    await act(async () => {
      harness.feature.onPaste({
        clipboardData: { files: [rawImg], items: [], getData: () => '' },
        preventDefault: vi.fn(),
      } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    const cardBefore = harness.renderer.root.findByType(UploadCardRenderer);
    expect(cardBefore.props.canUseOriginal).toBe(true);

    const staged = harness.feature.access.snapshot().staged[0]!;
    const extraFile = new File(['another'], 'extra.txt');
    const extra = {
      file: extraFile,
      originalFile: extraFile,
      metadata: { markedAsSpoiler: false },
      encInfo: undefined,
    };
    let pending: ReturnType<typeof claimPendingUpload>;
    act(() => {
      pending = claimPendingUpload(
        harness.store,
        homeKey,
        harness.mx as never,
        {
          room: makeTestRoom(ROOM_ID),
          batch: harness.feature.access.claim([staged]),
        },
        vi.fn()
      );
      harness.feature.access.append(ROOM_ID, [extra]);
    });
    const cardDuring = harness.renderer.root.findByType(UploadCardRenderer);
    expect(cardDuring.props.fileItem).toBe(extra);
    act(() => {
      cardDuring.props.onRemove(extraFile);
    });
    expect(harness.feature.access.snapshot().staged).toEqual([]);
    expect(harness.feature.access.snapshot(ROOM_ID).staged).toEqual([staged]);
    act(() => pending?.cancel());
    expect(harness.renderer.root.findByType(UploadCardRenderer).props.canUseOriginal).toBe(true);
  });
});
