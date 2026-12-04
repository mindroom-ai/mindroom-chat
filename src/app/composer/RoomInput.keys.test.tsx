// @vitest-environment jsdom
import type { Editor } from 'slate';
import type { TextMessageDraft } from '../editor/messageOutput';
import React, { createRef, useEffect } from 'react';
import { Provider, createStore, useStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStatus, type IContent, type Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { reloadForNewVersion } from '../config/appUpdate';
import * as markdownEngine from '../rich-text/markdown/loadMarkdownEngine';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { UploadStatus, type TUploadItem, type Upload } from '../matrix/state/upload';
import { UserMentionAutocomplete } from '../editor/autocomplete/UserMentionAutocomplete';
import { ThreadModelPicker } from '../models/ModelPicker';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import {
  ConversationViewContext,
  composerStateKey,
  shownConversationViewsAtom,
} from '../navigation/conversationView';
import { PopOut } from '../ui/directional';
import { hasSendableStagedFiles } from './roomInputAttachmentAccess';
import {
  getRoomInputDraftKey,
  readStoredMsgDraft,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from './roomInputDrafts';
import { RoomInputReplyPreview } from './RoomInputReplyPreview';
import type { SlashCommand } from './commands/useCommands';
import { translateFromEn } from '../../test/utils/i18n';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import { ComposerIconButton } from './ComposerIconButton';
import { ComposerSendButton } from './ComposerSendButton';

type EditorProps = {
  className?: string;
  editableName?: string;
  placeholder?: string;
  onKeyDown?: (event: unknown) => void;
  onKeyUp?: () => void;
  onChange?: () => void;
};

const state = vi.hoisted(() => ({
  editorProps: undefined as EditorProps | undefined,
  mentionHasSuggestions: true,
  startSendSession: vi.fn(async () => undefined),
  hasFailedSendSession: false,
  dismissLostFiles: vi.fn(),
  dismissLostPastes: vi.fn(),
  applyReset: false,
  activeRoomId: undefined as string | undefined,
  commands: {},
  /** The thread the composer last asked for its commands in. */
  commandThread: undefined as string | undefined,
  resetEditor: vi.fn(),
  restoreEditorContent: vi.fn(),
  restoreSentText: vi.fn(),
  plainText: '@zz',
  markdown: false,
  staged: [] as TUploadItem[],
  roomStaged: undefined as TUploadItem[] | undefined,
  protectPasteItems: vi.fn((_items: TUploadItem[]) => () => {}),
  attachmentEditorChange: vi.fn(),
  uploads: [] as Upload[],
  hasVoice: false,
  isPreparing: false,
  sendAtPress: vi.fn(
    (
      _takeText: () => TextMessageDraft | undefined,
      _pastesMissing: boolean,
      _mode?: string,
      _onTextPrepared?: () => void
    ): Promise<void> | undefined => undefined
  ),
}));

vi.mock('../config/appUpdate', () => ({ reloadForNewVersion: vi.fn(async () => undefined) }));

vi.mock('folds', () => {
  const passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Box: passthrough,
    Button: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
    Icon: () => null,
    IconButton: passthrough,
    Icons: {},
    PopOut: () => null,
    Text: passthrough,
    color: { Primary: {}, Warning: {}, Critical: {} },
    config: { space: {}, radii: {}, borderWidth: {} },
  };
});
vi.mock('../editor/utils', () => ({
  getMentions: () => ({ users: new Set<string>(), room: false }),
  getPrevWorldRange: () => ({}),
  isEmptyEditor: () => false,
  resetEditor: state.resetEditor,
  resetEditorHistory: vi.fn(),
  createEmoticonElement: vi.fn(),
  moveCursor: vi.fn(),
  restoreEditorContent: state.restoreEditorContent,
}));
vi.mock('../editor/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/output')>()),
  customHtmlEqualsPlainText: () => true,
  toMatrixCustomHTML: () => state.plainText,
  toPlainText: () => state.plainText,
  trimCustomHtml: (value: string) => value,
}));
vi.mock('../editor/Editor', () => ({
  CustomEditor: (
    props: EditorProps & {
      top?: React.ReactNode;
      before?: React.ReactNode;
      after?: React.ReactNode;
    }
  ) => {
    state.editorProps = props;
    return (
      <>
        {props.top}
        {props.before}
        {props.after}
      </>
    );
  },
}));
vi.mock('../editor/autocomplete/autocompleteQuery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor/autocomplete/autocompleteQuery')>();
  return {
    ...actual,
    AUTOCOMPLETE_PREFIXES: ['@'],
    AutocompletePrefix: { ...actual.AutocompletePrefix, UserMention: '@' },
    getAutocompleteQuery: () => ({ prefix: '@', range: {}, text: 'zz' }),
  };
});
vi.mock('../editor/autocomplete/EmoticonAutocomplete', () => ({}));
vi.mock('../editor/autocomplete/UserMentionAutocomplete', () => ({
  // Reports its suggestions the way the real mention menu does.
  UserMentionAutocomplete: ({
    onSuggestionsChange,
  }: {
    onSuggestionsChange?: (hasSuggestions: boolean) => void;
  }) => {
    useEffect(() => onSuggestionsChange?.(state.mentionHasSuggestions), [onSuggestionsChange]);
    return null;
  },
}));
vi.mock('../emoji/board/LazyEmojiBoard', () => ({ EmojiBoard: () => null }));
vi.mock('../matrix/send/msgContent', () => ({
  getAudioMsgContent: vi.fn(),
  getFileMsgContent: vi.fn(),
  getImageMsgContent: vi.fn(),
  getVideoMsgContent: vi.fn(),
}));
vi.mock('./commands/CommandAutocomplete', () => ({ CommandAutocomplete: () => null }));
vi.mock('./commands/useCommands', () => ({
  useCommands: (_room: Room, threadId?: string) => {
    state.commandThread = threadId;
    return state.commands;
  },
}));
vi.mock('../lib/hooks/useComposingCheck', () => ({ useComposingCheck: () => () => false }));
vi.mock('../emoji/useImagePackRooms', () => ({ useImagePackRooms: () => [] }));
// The room fakes have no event emitter; the composer reads their name as it is.
vi.mock('../matrix/hooks/useRoomMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/useRoomMeta')>()),
  useRoomName: (room: Room) => room.name,
}));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => undefined }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@alice:example.org' }),
}));
vi.mock('./useTypingStatusUpdater', () => ({
  useTypingStatusUpdater: () => vi.fn(),
}));
// Send while an agent replies defaults to Queue here, so its mode shows apart from Steer.
vi.mock('../preferences/useSetting', () => ({
  useSetting: (_atom: unknown, key: string) => [
    key === 'midTurnSend' ? 'queue' : key === 'isMarkdown' && state.markdown,
  ],
}));
// Its hold menu has a test of its own; these read the props the composer gives it.
vi.mock('./ComposerSendButton', () => ({ ComposerSendButton: () => null }));
vi.mock('../event-store/threads/useThreadStreamingState', () => ({
  useThreadStreamingState: () => false,
}));
vi.mock('../lib/user-agent', () => ({
  mobileOrTablet: () => false,
  isMacOS: () => false,
  isIOS: () => false,
}));
vi.mock('../matrix/protocol/pasteAttachmentMarker', () => ({
  withPasteAttachmentMetadata: (content: unknown) => content,
}));
vi.mock('../models/ModelPicker', () => ({ ThreadModelPicker: () => null }));
vi.mock('../ui/IconTooltip', () => ({ IconTooltip: () => null }));
vi.mock('./commands/agentCommandQuery', () => ({ getAgentCommandQuery: () => undefined }));
vi.mock('./RoomInputExtensions', () => ({
  isRoomInputAutocompleteQuery: () => false,
  RoomInputAutocomplete: () => null,
  RoomInputReplyContext: () => null,
}));
vi.mock('./useRoomInputSendSessionController', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useRoomInputSendSessionController')>()),
  useRoomInputSendSessionController: ({
    restoreComposerFallbackForRoom,
  }: {
    restoreComposerFallbackForRoom: (
      roomId: string,
      fragment: Editor['children'],
      threadId?: string
    ) => void;
  }) => ({
    startSendSession: state.startSendSession,
    hasFailedSendSession: () => state.hasFailedSendSession,
    restoreText: (context: { roomId: string; threadId?: string }, fragment: Editor['children']) => {
      state.restoreSentText(context, fragment);
      if (context.roomId !== state.activeRoomId) {
        restoreComposerFallbackForRoom(context.roomId, fragment, context.threadId);
      }
    },
  }),
}));
vi.mock('./useKeptComposerState', () => ({
  useKeptComposerState: () => ({ lostFileNames: [], dismissLostFiles: state.dismissLostFiles }),
}));
vi.mock('./RoomInputReplyPreview', () => ({ RoomInputReplyPreview: () => null }));
vi.mock('../matrix/send/roomInputUploadPreparation', () => ({
  createRoomUploadItems: vi.fn(),
}));
vi.mock('./useRoomInputAttachments', () => ({
  useRoomInputAttachments: () => ({
    access: {
      snapshot: (roomId?: string) => ({
        staged: roomId ? (state.roomStaged ?? state.staged) : state.staged,
        enrolled: [],
        uploads: state.uploads,
      }),
      protectPasteItems: state.protectPasteItems,
    },
    board: state.staged.length > 0 ? <div data-testid="upload-board" /> : null,
    hasSendableFiles: hasSendableStagedFiles({
      staged: state.staged,
      uploads: state.uploads,
    }),
    dropZoneVisible: false,
    onEditorChange: state.attachmentEditorChange,
    onPaste: vi.fn(),
    pickFiles: vi.fn(),
    lostPastes: false,
    dismissLostPastes: state.dismissLostPastes,
    settlePastes: () => true,
    isPreparing: state.isPreparing,
    isPreparingNow: () => state.isPreparing,
    prepareForSend: vi.fn(async (_room: unknown, items: unknown[] = []) => items),
  }),
}));
vi.mock('./useRoomInputDraft', () => ({
  useRoomInputDraft: (editor: Editor, key: string) => {
    const store = useStore();
    return () => store.set(roomIdToMsgDraftAtomFamily(key), structuredClone(editor.children));
  },
}));
vi.mock('./useRoomInputUploadTransport', () => ({
  getVoiceMessageContentOptions: () => ({}),
  useRoomInputUploadTransport: () => ({}),
}));
vi.mock('./useRoomInputVoice', () => ({
  useRoomInputVoice: () => ({
    blocksSubmit: () => false,
    hasVoice: state.hasVoice,
    sendAtPress: state.sendAtPress,
    renderRecorder: () => null,
    microphone: null,
    microphoneLabel: 'Record voice',
    microphoneDisabled: false,
    startRecording: () => false,
  }),
}));
vi.mock('./dictation/useRoomInputDictation', () => ({
  useRoomInputDictation: () => ({
    available: false,
    blocksSubmit: false,
    canSend: false,
    active: false,
    disabled: true,
    label: 'Dictate',
    button: null,
    capsule: null,
    start: () => false,
    getLiveStatus: () => 'idle',
    detachForSend: () => undefined,
  }),
}));

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  state.editorProps = undefined;
  state.startSendSession.mockClear();
  state.resetEditor.mockReset();
  state.hasFailedSendSession = false;
  state.applyReset = false;
  state.activeRoomId = undefined;
  state.dismissLostFiles.mockClear();
  state.dismissLostPastes.mockClear();
  state.restoreEditorContent.mockClear();
  state.restoreSentText.mockClear();
  state.commands = {};
  state.commandThread = undefined;
  state.plainText = '@zz';
  state.markdown = false;
  state.staged = [];
  state.roomStaged = undefined;
  state.protectPasteItems.mockReset();
  state.attachmentEditorChange.mockReset();
  state.uploads = [];
  state.hasVoice = false;
  state.isPreparing = false;
  state.sendAtPress.mockReset();
  state.sendAtPress.mockReturnValue(undefined);
});

/** Another conversation view than the room page, as a plugin's thread view. */
const VIEW = 'thread-view';
const testRoom = (localpart = 'room') =>
  ({
    roomId: `!${localpart}:example.org`,
    name: 'Room',
    getMembers: () => [],
  }) as unknown as Room;
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const textDocument = (text: string) => [{ type: 'paragraph', children: [{ text }] }];
const currentSend = (): (() => Promise<void>) =>
  renderer!.root.findByType(ComposerSendButton).props.onSend;

type ComposerProps = {
  store?: ReturnType<typeof createStore>;
  room?: Room;
  threadId?: string;
  forkFrom?: { roomId?: string; threadId: string; eventId: string };
  threadingEnabled?: boolean;
  /** The key of the conversation view the composer is in, other than the room page. */
  view?: string;
};

/**
 * Mounts the composer holding `document` in `store`, or renders it again with new props, and lets
 * it read the query a key left.
 */
const mountComposer = async (
  document: unknown[] = [],
  { store = createStore(), room = testRoom(), view, ...props }: ComposerProps = {}
) => {
  const { RoomInput } = await import('./RoomInput');
  const editor = { children: document } as unknown as Editor;
  state.activeRoomId = room.roomId;
  if (state.applyReset) {
    state.resetEditor.mockImplementation((target: Editor) => {
      target.children = textDocument('') as Editor['children'];
    });
  }
  const element = (
    <Provider store={store}>
      <ConversationViewContext value={view}>
        <RoomInput
          editor={editor}
          fileDropContainerRef={createRef()}
          roomId={room.roomId}
          room={room}
          {...props}
        />
      </ConversationViewContext>
    </Provider>
  );
  act(() => {
    if (renderer) renderer.update(element);
    else renderer = create(element);
  });
  act(() => state.editorProps?.onKeyUp?.());
  return editor;
};

/** Presses Enter in the mounted composer. */
const pressEnter = async () => {
  await act(async () => {
    state.editorProps?.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
  });
};

/** Mounts the composer holding `document` and presses Enter; resolves with whether it sent. */
const pressEnterAfterMention = async (document: unknown[] = []): Promise<boolean> => {
  await mountComposer(document);
  await pressEnter();
  return state.startSendSession.mock.calls.length > 0;
};

importBeforeTests(() => import('./RoomInput'));

describe('composer', () => {
  it('does not warm Markdown on mount or while typing /plain, and sends /plain without it', async () => {
    const load = vi.fn(() => {
      throw new Error('Unexpected engine load');
    });
    vi.doMock('../rich-text/markdown/markdownEngine', load);
    const text = { text: '' };
    state.markdown = true;
    state.commands = { plain: { name: 'plain', source: 'app', description: 'Send as typed' } };
    try {
      await mountComposer([{ type: 'paragraph', children: [text] }]);
      for (const character of '/plain **literal**') {
        await act(async () => {
          text.text += character;
          state.editorProps?.onChange?.();
        });
      }
      state.plainText = '**literal**';
      await act(async () => {
        await renderer!.root.findByType(ComposerSendButton).props.onSend();
      });
      expect(state.startSendSession).toHaveBeenCalledOnce();
      expect(state.startSendSession).toHaveBeenCalledWith(
        expect.objectContaining({
          textContent: {
            body: '**literal**',
            msgtype: 'm.text',
            'm.mentions': {},
            [MID_TURN_MODE_KEY]: 'queue',
          },
        })
      );
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../rich-text/markdown/markdownEngine');
    }
  });

  it('warms on a Markdown edit, guards a cold send, and keeps the draft through repeated chunk failures', async () => {
    let rejectChunk!: (error: Error) => void;
    const chunk = new Promise<never>((_, reject) => {
      rejectChunk = reject;
    });
    const load = vi.fn(() => chunk);
    vi.doMock('../rich-text/markdown/markdownEngine', load);
    const document = [{ type: 'paragraph', children: [{ text: '__keep me__' }] }];
    state.markdown = true;
    state.plainText = '__keep me__';
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    try {
      await mountComposer(document);
      expect(load).not.toHaveBeenCalled();
      await act(async () => {
        state.editorProps?.onChange?.();
      });
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      const send = renderer!.root.findByType(ComposerSendButton).props
        .onSend as () => Promise<void>;
      let first: Promise<unknown> | undefined;
      await act(async () => {
        first = send().catch((error: unknown) => error);
        await send();
      });
      expect(state.startSendSession).not.toHaveBeenCalled();
      const failure = new Error('Markdown chunk offline');
      await act(async () => {
        rejectChunk(failure);
        expect(await first).toMatchObject({ outcome: 'failed' });
      });
      await act(async () => {
        await expect(send()).rejects.toMatchObject({ outcome: 'offline' });
      });
      expect(JSON.stringify(renderer!.toJSON())).toContain(
        translateFromEn('sharedUi.partUnavailable.failed')
      );
      const reloadLabel = translateFromEn('sharedUi.partUnavailable.reload');
      const reloadButton = () =>
        renderer!.root
          .findAllByType('button')
          .find((button) =>
            button.findAllByType(Text).some((label) => label.props.children === reloadLabel)
          );
      expect(reloadButton()).toBeUndefined();
      vi.stubGlobal('navigator', { ...navigator, onLine: true });
      await act(async () => {
        await expect(send()).rejects.toMatchObject({ outcome: 'reloadNeeded' });
      });
      expect(JSON.stringify(renderer!.toJSON())).toContain(
        translateFromEn('sharedUi.partUnavailable.reloadNeeded')
      );
      expect(state.startSendSession).not.toHaveBeenCalled();
      expect(state.resetEditor).toHaveBeenCalledTimes(3);
      expect(state.restoreSentText).toHaveBeenCalledTimes(3);
      expect(state.restoreSentText).toHaveBeenLastCalledWith(
        { roomId: '!room:example.org', threadId: undefined },
        document
      );
      expect(state.dismissLostFiles).not.toHaveBeenCalled();
      expect(state.dismissLostPastes).not.toHaveBeenCalled();
      expect(reloadForNewVersion).not.toHaveBeenCalled();
      const reload = reloadButton();
      expect(reload).toBeDefined();
      await act(() => {
        reload!.props.onClick();
      });
      expect(reloadForNewVersion).toHaveBeenCalledOnce();
      vi.doUnmock('../rich-text/markdown/markdownEngine');
      await act(() => send());
      expect(state.startSendSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('../rich-text/markdown/markdownEngine');
      vi.unstubAllGlobals();
      logged.mockRestore();
    }
  });

  it.each(['typing', 'navigation'] as const)(
    'sends a cold Markdown message to its pressed room/thread after %s without clearing the next draft',
    async (change) => {
      const { promise, resolve } = deferred<void>();
      const loaded = vi.spyOn(markdownEngine, 'getMarkdownEngine').mockReturnValueOnce(undefined);
      const load = vi.spyOn(markdownEngine, 'requireMarkdownEngine').mockReturnValueOnce(promise);
      const room = testRoom();
      const threadId = '$pressed:example.org';
      const store = createStore();
      const pressed = textDocument('__pressed__');
      const next = textDocument('next draft') as Editor['children'];
      state.markdown = true;
      state.plainText = '__pressed__';
      state.applyReset = true;
      try {
        const editor = await mountComposer(pressed, { room, threadId, store });
        let sending: Promise<void> | undefined;
        await act(() => {
          sending = currentSend()();
        });
        expect(load).toHaveBeenCalledOnce();
        expect(editor.children).toEqual(textDocument(''));
        expect(state.startSendSession).not.toHaveBeenCalled();
        expect(state.dismissLostFiles).not.toHaveBeenCalled();
        expect(state.dismissLostPastes).not.toHaveBeenCalled();
        const nextEditor =
          change === 'navigation'
            ? await mountComposer(next, {
                room: testRoom('other'),
                threadId: '$next:example.org',
                store,
              })
            : editor;
        nextEditor.children = next;
        await act(async () => {
          resolve();
          await sending;
        });
        expect(state.startSendSession).toHaveBeenCalledOnce();
        expect(state.startSendSession).toHaveBeenCalledWith(
          expect.objectContaining({
            textContent: expect.objectContaining({ body: '__pressed__' }),
            context: expect.objectContaining({ room, roomId: room.roomId, threadId }),
            composerContext: { roomId: room.roomId, threadId },
            composerFallback: pressed,
            composerAlreadyReset: true,
            onTextConsumed: expect.any(Function),
          })
        );
        expect(nextEditor.children).toEqual(next);
        expect(state.resetEditor).toHaveBeenCalledOnce();
        expect(state.dismissLostFiles).toHaveBeenCalledOnce();
        expect(state.dismissLostPastes).toHaveBeenCalledTimes(change === 'typing' ? 1 : 0);
      } finally {
        loaded.mockRestore();
        load.mockRestore();
      }
    }
  );

  it.each(['this thread', 'another thread'] as const)(
    'sends only its own staged paste across a cold editor reset (%s)',
    async (owner) => {
      const { promise, resolve } = deferred<void>();
      const loaded = vi.spyOn(markdownEngine, 'getMarkdownEngine').mockReturnValueOnce(undefined);
      const load = vi.spyOn(markdownEngine, 'requireMarkdownEngine').mockReturnValueOnce(promise);
      const file = new File(['paste text'], 'mindroom-paste-a3f19c.txt');
      const paste: TUploadItem = {
        file,
        originalFile: file,
        encInfo: undefined,
        metadata: {
          markedAsSpoiler: false,
          mindroomPasteAttachment: { id: 'paste-a3f19c', chars: 10, fileName: file.name },
        },
      };
      const expected = owner === 'this thread' ? [paste] : [];
      state.staged = expected;
      state.roomStaged = [paste];
      state.markdown = true;
      state.plainText = '**pressed**';
      let leased = false;
      const release = vi.fn(() => {
        leased = false;
      });
      state.protectPasteItems.mockImplementationOnce((items) => {
        leased = items.includes(paste);
        return release;
      });
      // As in onEditorChange, a paste whose marker disappeared on reset is dropped unless leased.
      state.resetEditor.mockImplementation((editor: Editor) => {
        editor.children = textDocument('') as Editor['children'];
        state.editorProps?.onChange?.();
      });
      state.attachmentEditorChange.mockImplementation(() => {
        if (!leased) state.staged = [];
      });
      try {
        await mountComposer(textDocument('**pressed**'), { threadId: '$thread-b' });
        let sending: Promise<void> | undefined;
        await act(() => {
          sending = currentSend()();
        });
        expect(load).toHaveBeenCalledOnce();
        expect(state.staged).toEqual(expected);
        expect(state.startSendSession).not.toHaveBeenCalled();
        await act(async () => {
          resolve();
          await sending;
        });
        expect(state.startSendSession).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ batch: { fileItems: expected } })
        );
        expect(release).toHaveBeenCalledTimes(expected.length);
      } finally {
        loaded.mockRestore();
        load.mockRestore();
      }
    }
  );

  it.each(['beforeunload', 'pagehide'])('keeps a pending cold draft on %s', async (event) => {
    const { promise, resolve } = deferred<void>();
    const loaded = vi.spyOn(markdownEngine, 'getMarkdownEngine').mockReturnValueOnce(undefined);
    const load = vi.spyOn(markdownEngine, 'requireMarkdownEngine').mockReturnValueOnce(promise);
    const room = testRoom('reload');
    const store = createStore();
    const textKey = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const draftAtom = roomIdToMsgDraftAtomFamily(textKey);
    const pressed = textDocument('**pressed**') as Editor['children'];
    const next = textDocument('next draft') as Editor['children'];
    state.markdown = true;
    state.plainText = '**pressed**';
    state.resetEditor.mockImplementation((editor: Editor) => {
      editor.children = [];
      state.editorProps?.onChange?.();
    });
    store.set(draftAtom, pressed);
    expect(readStoredMsgDraft(textKey)).toEqual(pressed);
    try {
      const editor = await mountComposer(readStoredMsgDraft(textKey), { room, store });
      let sending: Promise<void> | undefined;
      await act(() => {
        sending = currentSend()();
      });
      expect(load).toHaveBeenCalledOnce();
      expect(readStoredMsgDraft(textKey)).toEqual([]);
      await act(() => {
        editor.children = next;
        state.editorProps?.onChange?.();
      });
      expect(readStoredMsgDraft(textKey)).toEqual(next);
      window.dispatchEvent(new Event(event));
      expect(readStoredMsgDraft(textKey)).toEqual([...next, ...pressed]);
      window.dispatchEvent(new Event(event === 'beforeunload' ? 'pagehide' : 'beforeunload'));
      expect(readStoredMsgDraft(textKey)).toEqual([...next, ...pressed]);
      await act(async () => {
        resolve();
        await sending;
      });
      expect(state.startSendSession).not.toHaveBeenCalled();
    } finally {
      store.set(draftAtom, []);
      loaded.mockRestore();
      load.mockRestore();
    }
  });

  it('restores a failed cold send to the original stored draft without dismissing lost notices', async () => {
    const { promise, reject } = deferred<never>();
    const loaded = vi.spyOn(markdownEngine, 'getMarkdownEngine').mockReturnValueOnce(undefined);
    const load = vi.spyOn(markdownEngine, 'requireMarkdownEngine').mockReturnValueOnce(promise);
    const room = testRoom();
    const threadId = '$pressed:example.org';
    const store = createStore();
    const pressed = textDocument('__pressed__');
    const next = textDocument('next draft');
    state.markdown = true;
    state.plainText = '__pressed__';
    state.applyReset = true;
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await mountComposer(pressed, { room, threadId, store });
      let sending: Promise<unknown> | undefined;
      await act(() => {
        sending = currentSend()().catch((error: unknown) => error);
      });
      expect(load).toHaveBeenCalledOnce();
      const editor = await mountComposer(next, { room: testRoom('other'), store });
      await act(async () => {
        reject(new markdownEngine.MarkdownLoadError('failed'));
        expect(await sending).toMatchObject({ outcome: 'failed' });
      });
      const originKey = getRoomInputDraftKey('@alice:example.org', room.roomId, threadId);
      expect(store.get(roomIdToMsgDraftAtomFamily(originKey))).toEqual(pressed);
      expect(editor.children).toEqual(next);
      expect(state.startSendSession).not.toHaveBeenCalled();
      expect(state.dismissLostFiles).not.toHaveBeenCalled();
      expect(state.dismissLostPastes).not.toHaveBeenCalled();
    } finally {
      loaded.mockRestore();
      load.mockRestore();
      logged.mockRestore();
    }
  });

  it('retries failed attachments without touching the text or loading Markdown', async () => {
    const load = vi.fn(() => {
      throw new Error('Unexpected engine load');
    });
    vi.doMock('../rich-text/markdown/markdownEngine', load);
    state.markdown = true;
    state.plainText = '__next message__';
    state.hasFailedSendSession = true;
    try {
      await mountComposer(textDocument('__next message__'));
      await act(() => currentSend()());
      expect(state.startSendSession).toHaveBeenCalledExactlyOnceWith({
        midTurnMode: 'queue',
        explicitMidTurnMode: false,
      });
      expect(state.resetEditor).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../rich-text/markdown/markdownEngine');
    }
  });

  describe('the mid-turn mode of a text message', () => {
    const text = [{ type: 'paragraph', children: [{ text: 'Tide times?' }] }];
    const sentMode = () =>
      (
        state.startSendSession.mock.calls[0] as unknown as [{ textContent: IContent }] | undefined
      )?.[0].textContent[MID_TURN_MODE_KEY];

    it('is the default from the Chats settings for Enter and a tap on Send', async () => {
      state.mentionHasSuggestions = false;
      await mountComposer(text, { threadId: '$root:example.org' });
      await pressEnter();
      expect(sentMode()).toBe('queue');
      state.startSendSession.mockClear();
      await act(async () => {
        await renderer!.root.findByType(ComposerSendButton).props.onSend();
      });
      expect(sentMode()).toBe('queue');
    });

    it("is the one picked from the Send button's menu", async () => {
      state.mentionHasSuggestions = false;
      await mountComposer(text, { threadId: '$root:example.org' });
      await act(async () => {
        await renderer!.root.findByType(ComposerSendButton).props.onSend('auto');
      });
      expect(sentMode()).toBe('auto');
    });

    it('enables the Send button menu for staged files and distinguishes explicit picks from taps', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      const file = new File(['chart'], 'chart.png', { type: 'image/png' });
      state.staged = [
        { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
      ];
      state.uploads = [{ file, status: UploadStatus.Success, mxc: 'mxc://example.org/chart' }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(false);
      expect(sendButtonProps.hasContent()).toBe(true);
      await act(async () => {
        await sendButtonProps.onSend('steer');
      });
      expect(state.startSendSession).toHaveBeenCalledWith(
        expect.objectContaining({
          textContent: undefined,
          midTurnMode: 'steer',
          explicitMidTurnMode: true,
        })
      );
      state.startSendSession.mockClear();
      await act(async () => {
        await sendButtonProps.onSend();
      });
      expect(state.startSendSession).toHaveBeenCalledWith(
        expect.objectContaining({
          textContent: undefined,
          midTurnMode: 'queue',
          explicitMidTurnMode: false,
        })
      );
    });

    it('disables the Send button menu when staged files all have upload errors', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      const file = new File(['huge'], 'huge.bin', { type: 'application/octet-stream' });
      state.staged = [
        { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
      ];
      state.uploads = [{ file, status: UploadStatus.Error, error: new Error('too large') }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(true);
      expect(sendButtonProps.hasContent()).toBe(false);
    });

    it('enables the Send button menu for an active voice recording and passes explicit mode only when picked', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      state.hasVoice = true;
      state.sendAtPress.mockReturnValue(Promise.resolve());
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(false);
      expect(sendButtonProps.hasContent()).toBe(true);
      await act(async () => {
        await sendButtonProps.onSend('steer');
      });
      expect(state.sendAtPress).toHaveBeenCalledWith(
        expect.any(Function),
        false,
        'steer',
        expect.any(Function)
      );
      state.sendAtPress.mockClear();
      await act(async () => {
        await sendButtonProps.onSend();
      });
      expect(state.sendAtPress).toHaveBeenCalledWith(
        expect.any(Function),
        false,
        undefined,
        expect.any(Function)
      );
      expect(state.startSendSession).not.toHaveBeenCalled();
    });

    it('marks the Send button empty when there is no text, staged file, or voice recording', async () => {
      state.mentionHasSuggestions = false;
      state.plainText = '';
      const emptyDoc = [{ type: 'paragraph', children: [{ text: '' }] }];
      await mountComposer(emptyDoc, { threadId: '$root:example.org' });
      const sendButtonProps = renderer!.root.findByType(ComposerSendButton).props;
      expect(sendButtonProps.empty).toBe(true);
      expect(sendButtonProps.hasContent()).toBe(false);
    });
  });

  it('names its text box RoomInput for the timeline shortcuts', async () => {
    state.mentionHasSuggestions = true;
    await pressEnterAfterMention();
    expect(state.editorProps?.editableName).toBe('RoomInput');
    expect(state.editorProps?.placeholder).toBeTruthy();
  });

  it('closes the mention menu and the model picker as a side panel hides the conversation', async () => {
    const store = createStore();
    await mountComposer([], { store });
    const mentionMenus = () => renderer!.root.findAllByType(UserMentionAutocomplete).length;
    const pickerHidden = () =>
      renderer!.root.findByType(ThreadModelPicker).props.conversationHidden;
    expect(mentionMenus()).toBe(1);
    expect(pickerHidden()).toBe(false);
    act(() => store.set(conversationBehindPanelAtom, true));
    // Its Tab would pick a completion into the hidden draft.
    expect(mentionMenus()).toBe(0);
    expect(pickerHidden()).toBe(true);
  });

  it("keeps the mention menu and the model picker of another conversation view open as a side panel hides the room's page", async () => {
    const store = createStore();
    store.set(shownConversationViewsAtom, [{ view: VIEW, roomId: '!room:example.org' }]);
    await mountComposer([], { store, view: VIEW });
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(renderer!.root.findAllByType(UserMentionAutocomplete)).toHaveLength(1);
    expect(renderer!.root.findByType(ThreadModelPicker).props.conversationHidden).toBe(false);
  });

  it('keeps @ mention autocomplete and the emoji picker open in a cross-room fork draft registered by view only', async () => {
    const store = createStore();
    // Cross-room fork drafts register their view without roomId/threadId so they do not claim the
    // source thread exists in the target room.
    store.set(shownConversationViewsAtom, [{ view: VIEW }]);
    await mountComposer([], {
      store,
      view: VIEW,
      forkFrom: { roomId: '!source:example.org', threadId: '$root', eventId: '$point' },
    });
    const { ComposerForkDraft } = await import('./RoomInput.css');
    expect(
      renderer!.root.findAll((node) => node.props['data-fork-draft-composer'] === 'true')
    ).toHaveLength(1);
    expect(state.editorProps?.className).toContain(ComposerForkDraft);
    expect(state.editorProps?.placeholder).toBe('Send first message to create fork in Room…');

    const emojiButton = renderer!.root
      .findAllByType(ComposerIconButton)
      .find((button) => String(button.props.label).toLowerCase().includes('emoji'));
    expect(emojiButton).toBeDefined();
    const rect = { x: 10, y: 20, width: 32, height: 32 };
    act(() => {
      emojiButton!.props.onPress({
        currentTarget: { getBoundingClientRect: () => rect },
      });
    });

    expect(renderer!.root.findAllByType(UserMentionAutocomplete)).toHaveLength(1);
    expect(renderer!.root.findByType(PopOut).props.anchor).toEqual(rect);
    expect(renderer!.root.findByType(ThreadModelPicker).props.conversationHidden).toBe(false);

    // Unregistering the view (e.g. hiding or folding the draft) clears both autocomplete and picker.
    act(() => store.set(shownConversationViewsAtom, []));
    expect(renderer!.root.findAllByType(UserMentionAutocomplete)).toHaveLength(0);
    expect(renderer!.root.findByType(PopOut).props.anchor).toBeUndefined();
    expect(renderer!.root.findByType(ThreadModelPicker).props.conversationHidden).toBe(true);
  });

  it("shows the reply of its own conversation view, not the room page's", async () => {
    const store = createStore();
    const reply = { userId: '@bob:example.org', eventId: '$page', body: 'On the page' };
    store.set(roomIdToReplyDraftAtomFamily('!room:example.org'), reply);
    await mountComposer([], { store, view: VIEW });
    expect(renderer!.root.findAllByType(RoomInputReplyPreview)).toHaveLength(0);
    act(() =>
      store.set(roomIdToReplyDraftAtomFamily(composerStateKey('!room:example.org', VIEW)), {
        ...reply,
        eventId: '$view',
      })
    );
    expect(renderer!.root.findByType(RoomInputReplyPreview).props.replyDraft.eventId).toBe('$view');
  });

  it('leaves Enter to the mention menu while it shows suggestions', async () => {
    state.mentionHasSuggestions = true;
    expect(await pressEnterAfterMention()).toBe(false);
  });

  it('sends on Enter when an @ mention matches nobody', async () => {
    state.mentionHasSuggestions = false;
    expect(await pressEnterAfterMention()).toBe(true);
  });

  describe('slash commands', () => {
    const typed = [
      { type: 'paragraph', children: [{ text: '/invite @bob:example.org -r come in' }] },
    ];
    const withInvite = (run: SlashCommand['run']) => {
      state.mentionHasSuggestions = false;
      state.commands = {
        invite: { name: 'invite', source: 'app', description: 'Invite user to room.', run },
      };
    };
    const alerts = () =>
      renderer?.root.findAll((node) => node.props.role === 'alert').map((node) => node.props);

    it('runs an acting command with its arguments instead of sending a message', async () => {
      const run = vi.fn(async () => undefined);
      withInvite(run);
      expect(await pressEnterAfterMention(typed)).toBe(false);
      expect(run).toHaveBeenCalledWith('@bob:example.org -r come in');
      expect(state.resetEditor).toHaveBeenCalled();
      expect(state.restoreSentText).not.toHaveBeenCalled();
      expect(alerts()).toEqual([]);
    });

    it('gives the text back with the reason when the command fails', async () => {
      withInvite(vi.fn(async () => Promise.reject(new Error('You are not allowed to invite'))));
      expect(await pressEnterAfterMention(typed)).toBe(false);
      // Through the send controller, which puts it in the editor only while that still shows the
      // conversation the command was typed in.
      expect(state.restoreSentText).toHaveBeenCalledWith(
        { roomId: expect.any(String), threadId: undefined },
        typed
      );
      expect(JSON.stringify(alerts())).toContain('You are not allowed to invite');
    });

    it('sends an unknown /word as a message', async () => {
      withInvite(vi.fn(async () => undefined));
      const path = [{ type: 'paragraph', children: [{ text: '/usr/bin is on the path' }] }];
      expect(await pressEnterAfterMention(path)).toBe(true);
    });

    it("sends a MindRoom command, which the room's agents answer, as a message", async () => {
      state.mentionHasSuggestions = false;
      state.commands = {
        schedule: {
          name: 'schedule',
          source: 'mindroom',
          description: 'Schedule a task for later execution.',
        },
        list_schedules: {
          name: 'list_schedules',
          source: 'mindroom',
          description: 'List all scheduled tasks.',
        },
      };
      const schedule = [{ type: 'paragraph', children: [{ text: '/schedule in 5 min do x' }] }];
      expect(await pressEnterAfterMention(schedule)).toBe(true);
      expect(alerts()).toEqual([]);
      state.startSendSession.mockClear();
      const list = [{ type: 'paragraph', children: [{ text: '/list_schedules' }] }];
      expect(await pressEnterAfterMention(list)).toBe(true);
    });

    it('sends a MindRoom command a phone keyboard capitalized, as typed', async () => {
      state.mentionHasSuggestions = false;
      state.commands = {
        schedule: {
          name: 'schedule',
          source: 'mindroom',
          description: 'Schedule a task for later execution.',
        },
      };
      const typedSchedule = [{ type: 'paragraph', children: [{ text: '/Schedule in 5 min x' }] }];
      expect(await pressEnterAfterMention(typedSchedule)).toBe(true);
      expect(alerts()).toEqual([]);
    });

    it('sends another spelling MindRoom reads of a command, as typed', async () => {
      state.mentionHasSuggestions = false;
      state.commands = {
        auto_approve: {
          name: 'auto_approve',
          source: 'mindroom',
          description: 'Auto-approve tool calls.',
        },
      };
      const autoApprove = [{ type: 'paragraph', children: [{ text: '/auto-approve off' }] }];
      expect(await pressEnterAfterMention(autoApprove)).toBe(true);
      expect(alerts()).toEqual([]);
    });

    it('keeps a /word that is no command unsent, with a notice', async () => {
      withInvite(vi.fn(async () => undefined));
      for (const text of ['/zz', '/list_jobs']) {
        expect(
          await pressEnterAfterMention([{ type: 'paragraph', children: [{ text }] }]),
          text
        ).toBe(false);
        expect(JSON.stringify(alerts()), text).toContain(`${text} is not a command`);
      }
    });

    describe("a plugin's command in a thread", () => {
      const greeting = [{ type: 'paragraph', children: [{ text: '/greet Hi' }] }];
      const LOCAL_ROOT = '~!room:example.org:txn-root';
      /** The threads `/greet` ran in, as the composer's commands knew them when it ran. */
      let ranIn: Array<string | undefined>;
      const invite = vi.fn(async () => undefined);
      beforeEach(() => {
        ranIn = [];
        invite.mockClear();
        state.mentionHasSuggestions = false;
        const greet = async () => {
          ranIn.push(state.commandThread);
        };
        state.commands = {
          greet: {
            name: 'greet',
            source: 'app',
            description: 'Greets.',
            run: greet,
            inThread: true,
          },
          invite: {
            name: 'invite',
            source: 'app',
            description: 'Invite user to room.',
            run: invite,
          },
        };
      });
      /** A room whose message `LOCAL_ROOT` waits for the server, which gives it `$root`. */
      const roomWithPendingRoot = () => {
        let rootId = LOCAL_ROOT;
        const root = { status: EventStatus.SENDING, getId: () => rootId };
        const room = {
          roomId: '!room:example.org',
          name: 'Room',
          findEventById: (eventId: string) => (eventId === rootId ? root : undefined),
        } as unknown as Room;
        const confirm = () => {
          rootId = '$root:example.org';
        };
        return { room, confirm };
      };

      it('runs in the thread the composer writes to, and outside it in a classic timeline', async () => {
        await mountComposer(greeting, { threadId: '$root:example.org' });
        await pressEnter();
        await mountComposer(greeting, { threadId: '$root:example.org', threadingEnabled: false });
        await pressEnter();
        expect(ranIn).toEqual(['$root:example.org', undefined]);
        expect(state.startSendSession).not.toHaveBeenCalled();
      });

      it("waits for a root the server has not confirmed, then runs once in the root's own ID", async () => {
        const { room, confirm } = roomWithPendingRoot();
        const store = createStore();
        await mountComposer(greeting, { store, room, threadId: LOCAL_ROOT });
        await pressEnter();
        await pressEnter();
        expect(ranIn).toEqual([]);
        // The text stays in the composer while it waits, as a message's does.
        expect(state.resetEditor).not.toHaveBeenCalled();

        confirm();
        await mountComposer(greeting, { store, room, threadId: '$root:example.org' });
        expect(ranIn).toEqual(['$root:example.org']);
      });

      it('leaves a built-in command that acts to run at once there', async () => {
        const { room } = roomWithPendingRoot();
        const typed = [{ type: 'paragraph', children: [{ text: '/invite @bob:example.org' }] }];
        await mountComposer(typed, { room, threadId: LOCAL_ROOT });
        await pressEnter();
        expect(invite).toHaveBeenCalledWith('@bob:example.org');
      });
    });
  });

  it('blocks Enter submit while attachments are preparing and resumes once ready', async () => {
    state.mentionHasSuggestions = false;
    state.isPreparing = true;
    const text = [{ type: 'paragraph', children: [{ text: 'Caption' }] }];
    await mountComposer(text);
    await pressEnter();
    expect(state.startSendSession).not.toHaveBeenCalled();

    state.isPreparing = false;
    await mountComposer(text);
    await pressEnter();
    expect(state.startSendSession).toHaveBeenCalledTimes(1);
  });
});
