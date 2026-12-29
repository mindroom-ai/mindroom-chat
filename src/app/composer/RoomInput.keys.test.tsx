import React, { createRef, useEffect } from 'react';
import { Provider, atom, createStore, useStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createEditor, Editor, Node, Transforms, type Descendant } from 'slate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  Device,
  EventStatus,
  EventType,
  MatrixEvent,
  RelationType,
  Room,
  RoomMemberEvent,
  createClient,
  type MatrixClient,
  type IContent,
  type UploadResponse,
} from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { markClientClosed, markClientDeactivated } from '../matrix/client/closeClient';
import type { TUploadContent } from '../matrix/matrix';
import { createRoomUploadItems } from '../matrix/send/roomInputUploadPreparation';
import type { EmojiBoard } from '../emoji/board/LazyEmojiBoard';
import { disposeModelController, getModelController } from '../models/modelController';
import {
  MODEL_CONFIRMATION_TIMEOUT,
  MODEL_DISCOVERY_TIMEOUT,
  MODEL_RESPONSE,
  MODEL_RESULT,
} from '../models/modelProtocol';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import {
  isUploadItemReady,
  UploadStatus,
  type TUploadItem,
  type Upload,
} from '../matrix/state/upload';
import { UserMentionAutocomplete } from '../editor/autocomplete/UserMentionAutocomplete';
import { ThreadModelPicker } from '../models/ModelPicker';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import {
  ConversationDraftViewContext,
  ConversationViewContext,
  composerStateKey,
  createComposerWorkSignal,
  shownConversationViewsAtom,
  useConversationDraftView,
} from '../navigation/conversationView';
import { PopOut } from '../ui/directional';
import {
  claimAttachmentBatch,
  hasSendableStagedFiles,
  isAttachmentClaimed,
} from './roomInputAttachmentAccess';
import { pendingUploadSendsAtom, type PendingUploadSend } from './pendingUploadSend';
import { PendingSubmissionPane } from './PendingSubmissionPane';
import { isEmptyEditor } from '../editor/utils';
import {
  composerReplyDraftAtom,
  composersHoldUnsavedWork,
  composerUploadItemsAtom,
  detachedDictationErrorAtom,
  detachedDictationSendsAtom,
  forgetComposerStateOfSession,
  getRoomInputDraftKey,
  restoreKeptReplyDraft,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from './roomInputDrafts';
import { roomUploadAtomFamily } from './roomInputAttachmentState';
import { RoomInputReplyPreview } from './RoomInputReplyPreview';
import type { SlashCommand } from './commands/useCommands';
import type { RoomInputProps } from './RoomInput';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import type { StartRoomInputSendSessionOptions } from './useRoomInputSendSessionController';
import { ComposerActionsMenu } from './ComposerActionsMenu';
import { ComposerIconButton } from './ComposerIconButton';
import { ComposerSendButton } from './ComposerSendButton';
import type { DictationFinishResult, DictationSession } from './dictation/dictationSession';
import { useRoomInputDictation } from './dictation/useRoomInputDictation';

type EditorProps = {
  className?: string;
  editableName?: string;
  placeholder?: string;
  onKeyDown?: (event: unknown) => void;
  onKeyUp?: () => void;
  onChange?: (value: Descendant[]) => void;
};

const state = vi.hoisted(() => ({
  editorProps: undefined as EditorProps | undefined,
  client: undefined as MatrixClient | undefined,
  mentionHasSuggestions: true,
  startSendSession: vi.fn(async (_options?: StartRoomInputSendSessionOptions) => undefined),
  commands: {},
  /** The thread the composer last asked for its commands in. */
  commandThread: undefined as string | undefined,
  resetEditor: vi.fn(),
  restoreEditorContent: vi.fn(),
  restoreSentText: vi.fn(),
  plainText: '@zz',
  staged: [] as TUploadItem[],
  uploads: [] as Upload[],
  hasVoice: false,
  dictating: false,
  detachDictation: vi.fn(),
  isPreparing: false,
  sendAtPress: vi.fn(
    (
      _takeText: () => IContent | undefined,
      _pastesMissing: boolean,
      _mode?: string
    ): Promise<void> | undefined => undefined
  ),
}));

vi.mock('./aiEdit/useComposerAiServer', () => ({ useComposerAiServer: () => undefined }));
vi.mock('./aiEdit/ComposerAiEdit.css', () => ({ Anchor: 'ai-edit-anchor' }));

vi.mock('./polls/CreatePollDialog', () => ({
  CreatePollDialog: ({ threadId }: { threadId?: string }) => <div data-open-poll-for={threadId} />,
}));

vi.mock('./PendingSubmissionPane', () => ({ PendingSubmissionPane: () => null }));

vi.mock('folds', async (importOriginal) => {
  const { DefaultReset, Text, color, config, toRem } =
    await importOriginal<typeof import('folds')>();
  const passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Box: passthrough,
    Icon: () => null,
    IconButton: passthrough,
    Icons: {},
    PopOut: () => null,
    Text: (props: React.ComponentProps<typeof Text>) => {
      if (props.role === 'status') return <Text {...props} />;
      if (props.as === 'span') return <span>{props.children}</span>;
      return <>{props.children}</>;
    },
    DefaultReset,
    color,
    config,
    toRem,
  };
});
vi.mock('../editor/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor/utils')>();
  return {
    ...actual,
    getMentions: () => ({ users: new Set<string>(), room: false }),
    getPrevWorldRange: () => ({}),
    isEmptyEditor: (editor: Pick<Editor, 'children'>) =>
      !!state.client && actual.isEmptyEditor(editor),
    resetEditor: state.resetEditor,
    resetEditorHistory: vi.fn(),
    createEmoticonElement: vi.fn(),
    moveCursor: vi.fn(),
    restoreEditorContent: state.restoreEditorContent,
  };
});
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
vi.mock('../matrix/send/msgContent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/send/msgContent')>()),
  getAudioMsgContent: vi.fn(),
  getImageMsgContent: vi.fn(),
  getVideoMsgContent: vi.fn(),
}));
vi.mock('./commands/CommandAutocomplete', () => ({
  AgentCommandAutocomplete: () => null,
  CommandAutocomplete: () => null,
}));
vi.mock('./commands/useRoomMindroomCommands', async () => {
  const { LEGACY_MINDROOM_COMMANDS } = await import('./commands/agentCommands');
  return { useRoomMindroomCommands: () => LEGACY_MINDROOM_COMMANDS };
});
vi.mock('./commands/useCommands', () => ({
  useCommands: (_room: Room, _catalog: unknown, threadId?: string) => {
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
  useMatrixClient: () => state.client ?? { getUserId: () => '@alice:example.org' },
}));
vi.mock('./useTypingStatusUpdater', () => ({
  useTypingStatusUpdater: () => vi.fn(),
}));
// Send while an agent replies defaults to Queue here, so its mode shows apart from Steer.
vi.mock('../preferences/useSetting', () => ({
  useSetting: (_atom: unknown, key: string) => [key === 'midTurnSend' ? 'queue' : false],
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
vi.mock('../matrix/protocol/pasteAttachmentMarker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/protocol/pasteAttachmentMarker')>()),
  withPasteAttachmentMetadata: (content: unknown) => content,
}));
vi.mock('../models/ModelPicker', () => ({ ThreadModelPicker: () => null }));
vi.mock('../ui/IconTooltip', () => ({ IconTooltip: () => null }));
vi.mock('./commands/agentCommandQuery', () => ({ getAgentCommandQuery: () => undefined }));
vi.mock('../messages/ThreadIndicator', () => ({ ThreadIndicator: () => null }));
vi.mock('./RoomInputExtensions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./RoomInputExtensions')>()),
  isRoomInputAutocompleteQuery: () => false,
}));
vi.mock('./useRoomInputSendSessionController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useRoomInputSendSessionController')>();
  const useMockSessions = () => ({
    startSendSession: state.startSendSession,
    restoreText: state.restoreSentText,
  });
  return {
    ...actual,
    useRoomInputSendSessionController: (
      ...args: Parameters<typeof actual.useRoomInputSendSessionController>
    ) => {
      const useSessions = state.client ? actual.useRoomInputSendSessionController : useMockSessions;
      return useSessions(...args);
    },
  };
});
vi.mock('./RoomInputReplyPreview', () => ({ RoomInputReplyPreview: () => null }));
vi.mock('../matrix/send/roomInputUploadPreparation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/send/roomInputUploadPreparation')>()),
  createRoomUploadItems: vi.fn(),
}));
vi.mock('./useRoomInputAttachments', () => ({
  useRoomInputAttachments: ({ roomId }: { roomId: string }) => {
    const store = useStore();
    return {
      itemsAtom: composerUploadItemsAtom(roomId, useConversationDraftView()),
      access: {
        snapshot: (targetRoomId?: string, unclaimedOnly = targetRoomId === undefined) => ({
          staged: unclaimedOnly
            ? state.staged.filter((item) => !isAttachmentClaimed(item))
            : state.staged,
        }),
        remove: (_roomId: string, files: TUploadContent[]) => {
          state.staged = state.staged.filter((item) => !files.includes(item.file));
        },
        protectPasteItems: () => () => {},
        upload: (file: TUploadContent) => state.uploads.find((upload) => upload.file === file),
        claim: (selection: Parameters<typeof claimAttachmentBatch>[1]) =>
          claimAttachmentBatch(
            store,
            Array.isArray(selection) ? selection : state.staged.filter(isUploadItemReady)
          ),
        release: () => {},
        append: () => {},
        subscribe: () => () => {},
      },
      board: state.staged.length > 0 ? <div data-testid="upload-board" /> : null,
      hasVisibleFiles: () => state.staged.length > 0,
      hasSendableFiles: hasSendableStagedFiles({
        staged: state.staged,
        uploads: state.uploads,
      }),
      dropZoneVisible: false,
      onEditorChange: vi.fn(),
      onPaste: vi.fn(),
      pickFiles: vi.fn(),
      lostPastes: false,
      dismissLostPastes: vi.fn(),
      settlePastes: () => true,
      isPreparing: state.isPreparing,
      isPreparingNow: () => state.isPreparing,
      captionOnAnotherBoard: false,
      captionOnAnotherBoardNow: () => false,
      prepareForSend: vi.fn(async (_room: unknown, items: unknown[] = []) => items),
    };
  },
}));
vi.mock('./useRoomInputDraft', () => ({
  useRoomInputDraft: (editor: Editor, key: string) => {
    const store = useStore();
    const draft = roomIdToMsgDraftAtomFamily(key);
    return {
      initialValue: editor.children,
      saveDraft: () => {
        const nodes = isEmptyEditor(editor) ? [] : editor.children;
        if (JSON.stringify(store.get(draft)) !== JSON.stringify(nodes))
          store.set(draft, structuredClone(nodes));
      },
    };
  },
}));
vi.mock('./useRoomInputUploadTransport', () => ({
  getVoiceMessageContentOptions: () => ({}),
  useRoomInputUploadTransport: () => ({}),
}));
vi.mock('./ComposerActionsMenu', () => ({ ComposerActionsMenu: () => null }));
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
  useRoomInputDictation: vi.fn(() => ({
    available: false,
    blocksSubmit: false,
    canSend: state.dictating,
    voiceFallbackPending: false,
    active: state.dictating,
    disabled: true,
    label: 'Dictate',
    button: null,
    capsule: null,
    start: () => false,
    getLiveStatus: () => (state.dictating ? 'sendable' : 'idle'),
    detachForSend: state.detachDictation,
  })),
}));

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  if (state.client) disposeModelController(state.client);
  state.client = undefined;
  vi.useRealTimers();
  state.editorProps = undefined;
  state.startSendSession.mockClear();
  state.resetEditor.mockReset();
  state.restoreEditorContent.mockReset();
  state.restoreSentText.mockClear();
  state.commands = {};
  state.commandThread = undefined;
  state.plainText = '@zz';
  state.staged = [];
  state.uploads = [];
  state.hasVoice = false;
  state.dictating = false;
  state.detachDictation.mockReset();
  vi.mocked(useRoomInputDictation).mockClear();
  state.isPreparing = false;
  state.sendAtPress.mockReset();
  state.sendAtPress.mockReturnValue(undefined);
  vi.unstubAllGlobals();
});

/** Another conversation view than the room page, as a plugin's thread view. */
const VIEW = 'thread-view';

const createDraftEditor = (document: Descendant[]) => {
  const editor = createEditor();
  editor.children = structuredClone(document);
  editor.onChange = () => state.editorProps?.onChange?.(editor.children);
  return editor;
};

type ComposerProps = {
  editor?: RoomInputProps['editor'];
  store?: ReturnType<typeof createStore>;
  room?: Room;
  threadId?: string;
  forkFrom?: { roomId?: string; threadId: string; eventId: string };
  threadingEnabled?: boolean;
  onPollOpenerChange?: RoomInputProps['onPollOpenerChange'];
  draftView?: React.ContextType<typeof ConversationDraftViewContext>;
  /** The key of the conversation view the composer is in, other than the room page. */
  view?: string;
};

/**
 * Mounts the composer holding `document` in `store`, or renders it again with new props, and lets
 * it read the query a key left.
 */
const mountComposer = async (
  document: unknown[] = [],
  {
    editor = state.client
      ? createDraftEditor(document as Descendant[])
      : ({ children: document } as never),
    store = createStore(),
    room = {
      roomId: '!room:example.org',
      name: 'Room',
      hasEncryptionStateEvent: () => false,
    } as unknown as Room,
    view,
    draftView,
    ...props
  }: ComposerProps = {}
) => {
  const { RoomInput } = await import('./RoomInput');
  const element = (
    <Provider store={store}>
      <ConversationViewContext value={view}>
        <ConversationDraftViewContext value={draftView}>
          <RoomInput
            editor={editor}
            fileDropContainerRef={createRef()}
            roomId={room.roomId}
            room={room}
            {...props}
          />
        </ConversationDraftViewContext>
      </ConversationViewContext>
    </Provider>
  );
  act(() => {
    if (renderer) renderer.update(element);
    else renderer = create(element);
  });
  act(() => state.editorProps?.onKeyUp?.());
};

/** Presses Enter in the mounted composer. */
const pressEnter = async () => {
  await act(async () => {
    state.editorProps?.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
  });
};

const pressSend = async () => {
  await act(async () => {
    void renderer!.root.findByType(ComposerSendButton).props.onSend();
  });
};

/** Mounts the composer holding `document` and presses Enter; resolves with whether it sent. */
const pressEnterAfterMention = async (document: unknown[] = []): Promise<boolean> => {
  await mountComposer(document);
  await pressEnter();
  return state.startSendSession.mock.calls.length > 0;
};

const leaveComposer = () => {
  act(() => renderer!.unmount());
  renderer = undefined;
};

const modelThread = '$model-thread';
const modelRouter = '@mindroom_router:example.org';
const modelFollowUp = 'Summarize the tradeoffs';
const followUpDraft = [
  { type: 'paragraph', children: [{ text: modelFollowUp }] },
] satisfies Descendant[];
const modelDraftAtom = (room: Room, threadId = modelThread) =>
  roomIdToMsgDraftAtomFamily(
    getRoomInputDraftKey(state.client!.getUserId()!, room.roomId, threadId)
  );

const setupModelChange = async (...otherThreads: string[]) => {
  vi.useFakeTimers();
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId, deviceId: 'LOCAL' });
  state.client = mx;
  const { resetEditor, restoreEditorContent } =
    await vi.importActual<typeof import('../editor/utils')>('../editor/utils');
  state.resetEditor.mockImplementation(resetEditor);
  state.restoreEditorContent.mockImplementation(restoreEditorContent);
  const room = new Room('!models:example.org', mx, userId);
  const member = (sender: string, membership: 'join' | 'leave') => {
    const event = new MatrixEvent({
      type: EventType.RoomMember,
      room_id: room.roomId,
      sender,
      state_key: sender,
      content: { membership },
    });
    room.currentState.setStateEvents([event]);
    mx.emit(RoomMemberEvent.Membership, event, room.getMember(sender)!);
  };
  member(userId, 'join');
  member(modelRouter, 'join');
  const device = new Device({
    userId: modelRouter,
    deviceId: 'ROUTER',
    algorithms: [],
    keys: new Map([['curve25519:ROUTER', 'curve']]),
  });
  const devices = new Map([[modelRouter, new Map([['ROUTER', device]])]]);
  const getUserDeviceInfo = vi.fn(async () => devices);
  vi.spyOn(mx, 'getCrypto').mockReturnValue({
    getUserDeviceInfo,
    getDeviceVerificationStatus: async () => ({ signedByOwner: true }),
    encryptToDeviceMessages: async (_type: string, recipients: object[], content: unknown) => ({
      eventType: 'm.room.encrypted',
      batch: recipients.map((recipient) => ({ ...recipient, payload: { encrypted: content } })),
    }),
  } as unknown as CryptoApi);
  vi.spyOn(mx, 'sendToDevice').mockImplementation(async (_type, messages) => {
    const request = messages.get(modelRouter)?.get('ROUTER')?.encrypted as {
      request_id: string;
      thread_id: string;
    };
    mx.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: {
        sender: modelRouter,
        type: MODEL_RESPONSE,
        content: {
          version: 1,
          request_id: request.request_id,
          room_id: room.roomId,
          thread_id: request.thread_id,
          capabilities: ['model_selection'],
          catalog_revision: 'v1',
          agent_user_ids: [modelRouter],
          models: [
            {
              key: 'new',
              provider: 'openai',
              id: 'new',
              reasoning_levels: ['high'],
              reasoning_default: 'high',
            },
          ],
          selection: { override: null, inherited: [] },
        },
      },
      encryptionInfo: {
        sender: modelRouter,
        senderDevice: 'ROUTER',
        senderVerified: true,
        senderCurve25519KeyBase64: 'curve',
      },
    });
    return {};
  });
  const send = vi.spyOn(mx, 'sendMessage').mockImplementation(async (_roomId, threadOrContent) => ({
    event_id:
      typeof threadOrContent === 'string' && otherThreads.includes(threadOrContent)
        ? '$other-command'
        : '$command',
  }));
  const controller = getModelController(mx);
  for (const thread of [modelThread, ...otherThreads]) controller.subscribe(room, thread, () => {});
  await vi.advanceTimersByTimeAsync(MODEL_DISCOVERY_TIMEOUT);
  expect(controller.getSnapshot(room, modelThread).canMutate).toBe(true);
  const ack = (changes: object = {}, threadId = modelThread): void => {
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        event_id: threadId === modelThread ? '$result' : '$other-result',
        room_id: room.roomId,
        type: 'm.room.message',
        sender: modelRouter,
        content: {
          body: 'Model changed',
          msgtype: 'm.notice',
          'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
          [MODEL_RESULT]: {
            version: 1,
            command_event_id: threadId === modelThread ? '$command' : '$other-command',
            room_id: room.roomId,
            thread_id: threadId,
            runtime_user_id: modelRouter,
            runtime_device_id: 'ROUTER',
            operation: 'set',
            model: 'new@high',
            status: 'applied',
            override: 'new@high',
            ...changes,
          },
        },
      })
    );
  };
  state.mentionHasSuggestions = false;
  state.plainText = modelFollowUp;
  return { room, controller, send, getUserDeviceInfo, devices, ack, member };
};

importBeforeTests(() => import('./RoomInput'));

describe('sending after a thread model pick', () => {
  const pendingRows = () => renderer!.root.findAllByType(PendingSubmissionPane);
  const queuedRow = () => pendingRows()[0]!.props.pending as PendingUploadSend;

  it.each(['preflight', 'ack'])('holds one Enter through a delayed %s', async (delay) => {
    const { room, controller, send, getUserDeviceInfo, devices, ack } = await setupModelChange();
    const store = createStore();
    const composerWork = createComposerWorkSignal();
    await mountComposer(followUpDraft, {
      room,
      threadId: modelThread,
      store,
      draftView: { view: 'app-thread', composerWork },
    });
    let finish!: () => void;
    getUserDeviceInfo.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(devices);
      })
    );
    controller.selectModel(room, modelThread, 'new', 'high');
    const finishPreflight = async () => {
      finish();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        room.roomId,
        modelThread,
        expect.objectContaining({ body: '!model new@high' })
      );
    };
    if (delay === 'ack') await finishPreflight();
    expect(pendingRows()).toHaveLength(0);
    expect(store.get(composerWork)).toBe(false);
    await pressEnter();
    expect(pendingRows()).toHaveLength(1);
    expect(store.get(composerWork)).toBe(false);
    expect(queuedRow()).toMatchObject({
      caption: modelFollowUp,
      expectedCount: 0,
      waitsForModel: true,
    });
    expect(send).toHaveBeenCalledTimes(delay === 'ack' ? 1 : 0);
    expect(state.resetEditor).toHaveBeenCalledTimes(1);
    if (delay === 'preflight') await finishPreflight();
    await act(async () => {
      // The acknowledgement arrives 14 seconds after the pick, including preflight.
      if (delay === 'ack') await vi.advanceTimersByTimeAsync(10_000);
      ack({ command_event_id: '$another-command' });
    });
    expect(pendingRows()).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      ack();
      ack();
    });
    expect(pendingRows()).toHaveLength(0);
    expect(store.get(composerWork)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      room.roomId,
      expect.objectContaining({
        body: modelFollowUp,
        'm.relates_to': expect.objectContaining({ event_id: modelThread, rel_type: 'm.thread' }),
      }),
      expect.any(String)
    );
  });

  it.each(['matching', 'other room', 'other thread', 'superseded'])(
    'checks a %s model send at sidecar dispatch',
    async (target) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      const relation = { rel_type: RelationType.Thread, event_id: modelThread };
      store.set(roomIdToReplyDraftAtomFamily(room.roomId), {
        userId: modelRouter,
        eventId: '$reply',
        body: 'Earlier reply',
        relation,
      });
      const text = `${modelFollowUp} `.repeat(2_000);
      state.plainText = text;
      const editor = createDraftEditor([{ type: 'paragraph', children: [{ text }] }]);
      let finishUpload!: (response: UploadResponse) => void;
      const sidecar = new Promise<UploadResponse>((resolve) => {
        finishUpload = resolve;
      });
      const preparation = await vi.importActual<
        typeof import('../matrix/send/roomInputUploadPreparation')
      >('../matrix/send/roomInputUploadPreparation');
      vi.mocked(createRoomUploadItems).mockImplementationOnce(preparation.createRoomUploadItems);
      const upload = vi.spyOn(state.client!, 'uploadContent').mockReturnValueOnce(sidecar);
      const roomId = room.roomId;
      await mountComposer(undefined, { editor, room, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      const change = controller.pendingThreadChange(roomId, modelThread)!;
      await pressEnter();
      if (target === 'other thread') relation.event_id = '$other';
      await act(async () => ack());
      expect(change.isApplied()).toBe(true);
      expect(upload).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(1);
      if (target === 'superseded') controller.resetToRoomDefault(room, modelThread);
      if (target === 'matching') leaveComposer();
      try {
        if (target === 'other room') Object.assign(room, { roomId: '!other:example.org' });
        await act(async () => finishUpload({ content_uri: 'mxc://example.org/long-text' }));
      } finally {
        if (target === 'other room') Object.assign(room, { roomId });
      }
      expect(send).toHaveBeenCalledTimes(target === 'matching' || target === 'superseded' ? 2 : 1);
      if (target === 'matching') {
        expect(send).toHaveBeenLastCalledWith(
          roomId,
          expect.objectContaining({
            'm.relates_to': expect.objectContaining({ event_id: modelThread }),
          }),
          expect.any(String)
        );
        expect(Editor.string(editor, [])).toBe('');
      } else {
        if (target === 'superseded') expect(send.mock.lastCall?.[1]).toBe(modelThread);
        expect(Editor.string(editor, [])).toBe(text);
        expect(renderer!.root.findByProps({ role: 'alert' }).props.children).toContain(
          'wasn’t confirmed'
        );
      }
    }
  );

  it.each(['unmount', 'same composer on another thread'])(
    'sends once to the original thread after %s',
    async (navigation) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      const draft = modelDraftAtom(room);
      await mountComposer(followUpDraft, { room, threadId: modelThread, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      expect(send).toHaveBeenCalledTimes(1);
      const otherDraft = modelDraftAtom(room, '$other');
      const otherDocument = [
        { type: 'paragraph', children: [{ text: 'Other draft' }] },
      ] satisfies Descendant[];
      store.set(otherDraft, otherDocument);
      if (navigation === 'unmount') leaveComposer();
      else {
        await mountComposer(otherDocument, { room, threadId: '$other', store });
        expect(pendingRows()).toHaveLength(0);
      }
      expect(store.get(draft)).toEqual([]);
      expect(composersHoldUnsavedWork(store)).toBe(true);
      await act(async () => {
        ack();
        ack();
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith(
        room.roomId,
        expect.objectContaining({
          body: modelFollowUp,
          'm.relates_to': expect.objectContaining({ event_id: modelThread, rel_type: 'm.thread' }),
        }),
        expect.any(String)
      );
      expect(store.get(draft)).toEqual([]);
      expect(store.get(otherDraft)).toEqual(otherDocument);
      expect(composersHoldUnsavedWork(store)).toBe(false);
    }
  );

  it.each(['applied', 'rejected'])(
    'preserves the next draft when the pick is %s',
    async (status) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      const editor = createDraftEditor(followUpDraft);
      await mountComposer(undefined, { editor, room, threadId: modelThread, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      expect(Editor.string(editor, [])).toBe('');

      const later = 'List who will review the sketch';
      await act(async () => Transforms.insertText(editor, later));
      state.plainText = later;
      await pressEnter();
      expect(send).toHaveBeenCalledTimes(1);
      expect(pendingRows()).toHaveLength(1);
      await act(async () => ack(status === 'applied' ? {} : { status, override: undefined }));

      const expected = status === 'applied' ? [later] : [modelFollowUp, later];
      expect(editor.children.map(Node.string)).toEqual(expected);
      expect(store.get(modelDraftAtom(room)).map(Node.string)).toEqual(expected);
      expect(send).toHaveBeenCalledTimes(status === 'applied' ? 2 : 1);
      if (status === 'applied')
        expect(send.mock.lastCall?.[1]).toMatchObject({ body: modelFollowUp });
      expect(pendingRows()).toHaveLength(0);
    }
  );

  it('restores the unsent text on Cancel and does not deliver it on confirmation', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    const editor = createDraftEditor(followUpDraft);
    await mountComposer(undefined, { editor, room, threadId: modelThread, store });
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    expect(Editor.string(editor, [])).toBe('');
    await act(async () => queuedRow().cancel());
    expect(pendingRows()).toHaveLength(0);
    expect(store.get(modelDraftAtom(room))).toEqual(followUpDraft);
    await act(async () => ack());
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
  });

  it.each(['delivered', 'failed'])(
    'keeps Cancel from duplicating an admitted send (%s)',
    async (result) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      await mountComposer(followUpDraft, { room, threadId: modelThread, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      let complete!: () => void;
      send.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            complete = () => {
              if (result === 'failed') reject(new Error('Network interrupted'));
              else resolve({ event_id: '$follow-up' });
            };
          })
      );
      await act(async () => ack());
      expect(send).toHaveBeenCalledTimes(2);
      expect(queuedRow().cancellable).toBe(false);
      await act(async () => queuedRow().cancel());
      expect(store.get(modelDraftAtom(room))).toEqual([]);
      await act(async () => complete());
      expect(send).toHaveBeenCalledTimes(2);
      expect(store.get(modelDraftAtom(room))).toEqual(result === 'delivered' ? [] : followUpDraft);
      expect(pendingRows()).toHaveLength(0);
    }
  );

  it.each(['rejection', 'timeout'])(
    'restores the draft and reports %s away until the next send',
    async (failure) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      await mountComposer(followUpDraft, { room, threadId: modelThread, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      leaveComposer();
      await act(async () => {
        if (failure === 'rejection') ack({ status: 'rejected', override: undefined });
        else await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
        ack();
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.get(modelDraftAtom(room))).toEqual(followUpDraft);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(store.get(detachedDictationErrorAtom)).toMatchObject({
        kind: 'modelChangeNotConfirmed',
        roomName: room.name,
        target: { kind: 'thread', roomId: room.roomId, threadId: modelThread },
      });
      await mountComposer(store.get(modelDraftAtom(room)), {
        room,
        threadId: modelThread,
        store,
        draftView:
          failure === 'timeout'
            ? { view: 'app-thread', composerWork: createComposerWorkSignal() }
            : undefined,
      });
      await pressEnter();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.lastCall?.[1]).toMatchObject({ body: modelFollowUp });
      expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    }
  );

  it('delivers two queued threads independently when the confirmations arrive out of order', async () => {
    const other = '$second-thread';
    const { room, controller, send, ack } = await setupModelChange(other);
    const store = createStore();
    for (const threadId of [modelThread, other]) {
      controller.selectModel(room, threadId, 'new', 'high');
      await mountComposer(followUpDraft, { room, threadId, store });
      await pressEnter();
    }
    leaveComposer();
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => ack({}, other));
    expect(store.get(modelDraftAtom(room, other))).toEqual([]);
    expect(store.get(pendingUploadSendsAtom).size).toBe(1);
    await act(async () => ack());
    expect(send.mock.calls.slice(2).map(([, content]) => content)).toEqual(
      [other, modelThread].map((threadId) =>
        expect.objectContaining({
          body: modelFollowUp,
          'm.relates_to': expect.objectContaining({ event_id: threadId }),
        })
      )
    );
    expect(store.get(modelDraftAtom(room))).toEqual([]);
  });

  it.each(['stays in the room timeline', 'moves to another thread'])(
    'restores the text and reply on a member change when the composer %s',
    async (where) => {
      const { room, controller, send, ack, member } = await setupModelChange();
      const store = createStore();
      const replyAtom = roomIdToReplyDraftAtomFamily(room.roomId);
      const reply = {
        userId: '@ren:example.org',
        eventId: '$sketch',
        body: 'Review the first sketch',
        relation: { rel_type: RelationType.Thread, event_id: modelThread },
      };
      store.set(replyAtom, reply);
      const draft = roomIdToMsgDraftAtomFamily(
        getRoomInputDraftKey(state.client!.getUserId()!, room.roomId)
      );
      const editor = createDraftEditor(followUpDraft);
      await mountComposer(undefined, { editor, room, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      const change = controller.pendingThreadChange(room.roomId, modelThread);
      expect(change).toBeDefined();
      await pressEnter();
      expect(store.get(pendingUploadSendsAtom).size).toBe(1);
      expect(Editor.string(editor, [])).toBe('');
      expect(send).toHaveBeenCalledTimes(1);

      const moved = where === 'moves to another thread';
      const otherThread = '$other';
      const otherDraft = modelDraftAtom(room, otherThread);
      const otherDocument = [
        { type: 'paragraph', children: [{ text: 'Next sketch' }] },
      ] satisfies Descendant[];
      if (moved) {
        store.set(otherDraft, otherDocument);
        await mountComposer(otherDocument, { room, store, threadId: otherThread, view: VIEW });
      }

      await act(async () => member('@jules:example.org', 'join'));
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      await act(async () => ack());
      expect(change?.isApplied()).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.get(draft)).toEqual(followUpDraft);
      expect(store.get(replyAtom)).toEqual(reply);
      if (moved) {
        expect(store.get(otherDraft)).toEqual(otherDocument);
        expect(store.get(detachedDictationErrorAtom)).toMatchObject({
          kind: 'modelChangeNotConfirmed',
          target: { kind: 'room', roomId: room.roomId },
        });
      } else {
        expect(Editor.string(editor, [])).toBe(modelFollowUp);
        expect(renderer!.root.findByType(RoomInputReplyPreview).props.replyDraft).toEqual(reply);
        expect(renderer!.root.findByProps({ role: 'alert' }).props.children).toContain(
          'wasn’t confirmed'
        );
      }
    }
  );

  it.each(['rejection', 'timeout', 'disposal'])(
    'restores the text and reports inline on %s',
    async (failure) => {
      const { room, controller, send, ack } = await setupModelChange();
      const editor = createDraftEditor(followUpDraft);
      await mountComposer(undefined, { editor, room, threadId: modelThread });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressSend();
      await act(async () => {
        if (failure === 'rejection') ack({ status: 'rejected', override: undefined });
        else if (failure === 'disposal') disposeModelController(state.client!);
        else await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(Editor.string(editor, [])).toBe(modelFollowUp);
      expect(renderer!.root.findByProps({ role: 'alert' }).props.children).toContain(
        'wasn’t confirmed'
      );
      await act(async () => {
        ack();
      });
      expect(send).toHaveBeenCalledTimes(1);
      if (failure === 'rejection') {
        controller.selectModel(room, modelThread, 'new', 'high');
        await pressSend();
        expect(pendingRows()).toHaveLength(1);
        expect(renderer!.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
      }
    }
  );

  it.each(['logout', 'account switch', 'client close'])(
    'cancels the queued send on %s',
    async (exit) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      await mountComposer(followUpDraft, { room, threadId: modelThread, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      leaveComposer();
      await act(async () => {
        if (exit === 'logout') markClientDeactivated(state.client!);
        else if (exit === 'client close') markClientClosed(state.client!);
        else forgetComposerStateOfSession(store);
      });
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      await act(async () => ack());
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    }
  );

  it('clears the model warning after retrying a captionless attachment', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
    const mxc = 'mxc://example.org/notes';
    state.staged = [
      { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
    ];
    state.uploads = [{ file, status: UploadStatus.Success, mxc }];
    state.plainText = '';
    await mountComposer([{ type: 'paragraph', children: [{ text: '' }] }], {
      room,
      threadId: modelThread,
    });
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    expect(send).toHaveBeenCalledTimes(1);
    expect(pendingRows()).toHaveLength(1);
    await act(async () => {
      ack({ status: 'rejected', override: undefined });
    });
    expect(send).toHaveBeenCalledTimes(1);

    expect(renderer!.root.findByProps({ role: 'alert' }).props.children).toContain(
      'wasn’t confirmed'
    );
    await pressEnter();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      room.roomId,
      expect.objectContaining({
        msgtype: 'm.file',
        url: mxc,
        'm.relates_to': expect.objectContaining({ event_id: modelThread }),
      }),
      expect.any(String)
    );
    expect(state.resetEditor).not.toHaveBeenCalled();
    expect(state.staged).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it('finishes a captioned upload submitted before a model pick without waiting for confirmation', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
    const upload = roomUploadAtomFamily(file);
    let finishUpload!: (response: UploadResponse) => void;
    const uploading = new Promise<UploadResponse>((resolve) => {
      finishUpload = resolve;
    });
    store.set(upload, { promise: uploading });
    state.staged = [
      { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
    ];
    state.uploads = [store.get(upload)];

    await mountComposer(followUpDraft, { store, room, threadId: modelThread });
    await pressSend();
    expect(send).not.toHaveBeenCalled();

    controller.selectModel(room, modelThread, 'new', 'high');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishUpload({ content_uri: 'mxc://example.org/notes' });
      await uploading;
      state.uploads = [store.get(upload)];
    });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenNthCalledWith(
      2,
      room.roomId,
      expect.objectContaining({ msgtype: 'm.file', url: 'mxc://example.org/notes' }),
      expect.any(String)
    );
    expect(send).toHaveBeenLastCalledWith(
      room.roomId,
      expect.objectContaining({
        body: modelFollowUp,
        'm.relates_to': expect.objectContaining({ event_id: modelThread }),
      }),
      expect.any(String)
    );
    expect(state.staged).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
    await act(async () => {
      ack();
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('clears the model warning after retrying a sticker', async () => {
    const { room, controller, ack } = await setupModelChange();
    const sendSticker = vi
      .spyOn(state.client!, 'sendEvent')
      .mockResolvedValue({ event_id: '$sticker' });
    const mxc = 'mxc://example.org/wave';
    await mountComposer(followUpDraft, { room, threadId: modelThread });
    const pickSticker = () => {
      const picker = renderer!.root.findByType(PopOut).props.content as React.ReactElement<
        React.ComponentProps<typeof EmojiBoard>
      >;
      act(() => picker.props.onStickerSelect!(mxc, 'wave', 'Wave'));
    };

    controller.selectModel(room, modelThread, 'new', 'high');
    pickSticker();
    expect(sendSticker).not.toHaveBeenCalled();
    expect(renderer!.root.findByProps({ role: 'alert' }).props.children).toContain(
      'Wait for the model change'
    );
    await act(async () => {
      ack();
    });
    expect(sendSticker).not.toHaveBeenCalled();

    pickSticker();
    expect(sendSticker).toHaveBeenCalledExactlyOnceWith(
      room.roomId,
      modelThread,
      EventType.Sticker,
      expect.objectContaining({ body: 'Wave', url: mxc })
    );
    expect(state.resetEditor).not.toHaveBeenCalled();
    expect(renderer!.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it('keeps the room and other threads independent of a pending reset', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    controller.resetToRoomDefault(room, modelThread);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    for (const threadId of ['$other', undefined]) {
      await mountComposer(followUpDraft, { room, threadId });
      await pressEnter();
      expect(send).toHaveBeenLastCalledWith(
        room.roomId,
        expect.objectContaining({
          body: modelFollowUp,
          ...(threadId && { 'm.relates_to': expect.objectContaining({ event_id: threadId }) }),
        }),
        expect.any(String)
      );
    }
    expect(send).toHaveBeenCalledTimes(3);
    // The same room composer now explicitly replies in the picked thread.
    const store = createStore();
    store.set(roomIdToReplyDraftAtomFamily(room.roomId), {
      userId: modelRouter,
      eventId: '$reply',
      body: 'Earlier reply',
      relation: { rel_type: RelationType.Thread, event_id: modelThread },
    });
    await mountComposer(followUpDraft, { room, store });
    await pressEnter();
    expect(send).toHaveBeenCalledTimes(3);
    await act(async () => {
      ack({ operation: 'reset', model: undefined, override: null });
    });
    expect(send).toHaveBeenLastCalledWith(
      room.roomId,
      expect.objectContaining({
        body: modelFollowUp,
        'm.relates_to': expect.objectContaining({ event_id: modelThread }),
      }),
      expect.any(String)
    );
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('sends to captured reply A and leaves the timeline’s next reply B alone', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    const replyAtom = roomIdToReplyDraftAtomFamily(room.roomId);
    const replyA = {
      userId: '@ren:example.org',
      eventId: '$reply-a',
      body: 'Review the first sketch',
      relation: { rel_type: RelationType.Thread, event_id: modelThread },
    };
    const replyB = { ...replyA, eventId: '$reply-b', body: 'Review the second sketch' };
    store.set(replyAtom, replyA);
    await mountComposer(followUpDraft, { room, store });
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    expect(renderer!.root.findByType(RoomInputReplyPreview).props.replyDraft).toEqual(replyA);
    act(() => store.set(replyAtom, replyB));
    await act(async () => ack());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      room.roomId,
      expect.objectContaining({
        body: modelFollowUp,
        'm.relates_to': expect.objectContaining({
          event_id: modelThread,
          'm.in_reply_to': { event_id: replyA.eventId },
        }),
      }),
      expect.any(String)
    );
    expect(renderer!.root.findByType(RoomInputReplyPreview).props.replyDraft).toEqual(replyB);
  });

  it.each([
    ['cancel', 'mounted'],
    ['cancel', 'away'],
    ['rejection', 'mounted'],
    ['rejection', 'away'],
    ['timeout', 'mounted'],
    ['timeout', 'away'],
  ])('restores the room timeline reply on %s while %s', async (outcome, where) => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    const replyAtom = roomIdToReplyDraftAtomFamily(room.roomId);
    const reply = {
      userId: '@ren:example.org',
      eventId: '$reply-a',
      body: 'Review the first sketch',
      relation: { rel_type: RelationType.Thread, event_id: modelThread },
    };
    store.set(replyAtom, reply);
    await mountComposer(followUpDraft, { room, store });
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    const pending = queuedRow();
    if (where === 'away') leaveComposer();
    await act(async () => {
      if (outcome === 'cancel') {
        pending.cancel();
        ack();
      } else if (outcome === 'rejection') {
        ack({ status: 'rejected', override: undefined });
      } else {
        await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
      }
    });
    expect(send).toHaveBeenCalledTimes(1);
    const draft = store.get(
      roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(state.client!.getUserId()!, room.roomId))
    );
    expect(draft).toEqual(followUpDraft);
    expect(store.get(replyAtom)).toEqual(reply);

    if (where === 'away') await mountComposer(draft, { room, store });
    await pressEnter();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.lastCall?.[1]).toMatchObject({
      body: modelFollowUp,
      'm.relates_to': {
        event_id: modelThread,
        'm.in_reply_to': { event_id: reply.eventId },
      },
    });
    expect(store.get(replyAtom)).toBeUndefined();
  });

  it.each(['unmounted', 'moved to another room'])(
    'clears the original reply on delivery when the composer is %s',
    async (where) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      const replyAtom = roomIdToReplyDraftAtomFamily(room.roomId);
      const reply = {
        userId: '@ren:example.org',
        eventId: '$reply-a',
        body: 'Review the first sketch',
        relation: { rel_type: RelationType.Thread, event_id: modelThread },
      };
      store.set(replyAtom, reply);
      await mountComposer(followUpDraft, { room, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      const other = new Room('!sketches:example.org', state.client!, state.client!.getUserId()!);
      const otherAtom = roomIdToReplyDraftAtomFamily(other.roomId);
      const otherReply = { ...reply, eventId: '$other-reply', relation: undefined };
      store.set(otherAtom, otherReply);
      if (where === 'unmounted') leaveComposer();
      else await mountComposer([], { room: other, store });
      expect(store.get(replyAtom)).toEqual(reply);
      await act(async () => ack());
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.lastCall?.[1]).toMatchObject({
        'm.relates_to': {
          event_id: modelThread,
          'm.in_reply_to': { event_id: reply.eventId },
        },
      });
      expect(store.get(replyAtom)).toBeUndefined();
      expect(store.get(otherAtom)).toEqual(otherReply);
    }
  );

  it('clears the detached not-sent notice after a later successful sticker send', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    await mountComposer(followUpDraft, { room, threadId: modelThread, store });
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    leaveComposer();
    await act(async () => ack({ status: 'rejected', override: undefined }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.get(detachedDictationErrorAtom)?.kind).toBe('modelChangeNotConfirmed');
    await mountComposer(followUpDraft, { room, threadId: modelThread, store });
    const sendSticker = vi
      .spyOn(state.client!, 'sendEvent')
      .mockResolvedValue({ event_id: '$wave' });
    const picker = renderer!.root.findByType(PopOut).props.content as React.ReactElement<
      React.ComponentProps<typeof EmojiBoard>
    >;
    await act(async () => picker.props.onStickerSelect!('mxc://example.org/wave', 'wave', 'Wave'));
    expect(sendSticker).toHaveBeenCalledExactlyOnceWith(
      room.roomId,
      modelThread,
      EventType.Sticker,
      expect.objectContaining({ body: 'Wave' })
    );
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
  });

  it.each([
    'transcript first',
    'confirmation first',
    'confirmed after remount',
    'new reply while waiting',
    'account exit before confirmation',
    'account exit before delivery resolves',
    'rejected',
    'rejected away',
    'rejected after remount',
    'superseded',
    'cancelled',
    'cancelled after dismissing the reply',
  ])(
    'finishes dictation at the press and waits for the picked model before delivery (%s)',
    async (order) => {
      const rejected = order.startsWith('rejected');
      const detached = order === 'rejected away' || order === 'rejected after remount';
      const cancelled = order.startsWith('cancelled');
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
      const { room, controller, send, ack } = await setupModelChange();
      vi.spyOn(state.client!, 'getRoom').mockReturnValue(room);
      const store = createStore();
      // Finish from a room composer whose reply goes to the thread with the pending pick.
      const reply = {
        userId: modelRouter,
        eventId: '$reply',
        body: 'Earlier reply',
        relation: { rel_type: RelationType.Thread, event_id: modelThread },
      };
      const nextReply = { ...reply, eventId: '$another-reply' };
      const replyAtom = roomIdToReplyDraftAtomFamily(room.roomId);
      const readKeptReply = () => {
        const reloaded = createStore();
        restoreKeptReplyDraft(reloaded, '@alice:example.org', room.roomId);
        return reloaded.get(roomIdToReplyDraftAtomFamily(room.roomId));
      };
      const leaveAccount = () => {
        act(() => renderer!.unmount());
        renderer = undefined;
        forgetComposerStateOfSession(store);
        // The next account can choose the very same reply in a shared room.
        const incomingReply = roomIdToReplyDraftAtomFamily(room.roomId);
        store.set(incomingReply, reply);
        return incomingReply;
      };
      const editor = createEditor();
      editor.children = structuredClone(followUpDraft);
      const { resetEditor, restoreEditorContent } =
        await vi.importActual<typeof import('../editor/utils')>('../editor/utils');
      state.resetEditor.mockImplementationOnce(resetEditor);
      state.restoreEditorContent.mockImplementationOnce(restoreEditorContent);
      let finish!: (result: DictationFinishResult) => void;
      const transcript = new Promise<DictationFinishResult>((resolve) => {
        finish = resolve;
      });
      const session = {
        finish: vi.fn(() => transcript),
        discard: vi.fn(async () => undefined),
        reset: vi.fn(),
        getSnapshot: () => ({ elapsedMs: 1000 }),
        getJournalId: () => undefined,
      };
      state.dictating = true;
      state.detachDictation.mockImplementationOnce(() => {
        state.dictating = false;
        return { session: session as unknown as DictationSession, savedSelection: null };
      });
      await mountComposer(undefined, { editor, store, room });
      act(() => store.set(replyAtom, reply));
      expect(readKeptReply()).toEqual(reply);
      controller.selectModel(room, modelThread, 'new', 'high');
      expect(renderer!.root.findByType(ComposerSendButton).props.label).toBe('Finish and send');
      await pressSend();

      expect(session.finish).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      const [pending] = store.get(detachedDictationSendsAtom).values();
      expect(pending).toMatchObject({ status: 'sending', canCancel: true });
      const laterText = 'Another draft';
      Transforms.insertText(editor, laterText);
      if (order === 'confirmation first' || order === 'superseded') {
        await act(async () => {
          ack();
        });
        expect(send).toHaveBeenCalledTimes(1);
      }
      if (order === 'superseded') controller.resetToRoomDefault(room, modelThread);
      await act(async () => {
        finish({ status: 'completed', text: 'with examples' });
      });
      if (order === 'account exit before confirmation') {
        const incomingReply = leaveAccount();
        await act(async () => {
          ack();
        });
        expect(send).toHaveBeenCalledTimes(1);
        expect(store.get(incomingReply)).toEqual(reply);
        expect(readKeptReply()).toEqual(reply);
        return;
      }
      if (order === 'account exit before delivery resolves') {
        let deliver!: (event: { event_id: string }) => void;
        send.mockReturnValueOnce(
          new Promise((resolve) => {
            deliver = resolve;
          })
        );
        await act(async () => {
          ack();
        });
        expect(send).toHaveBeenCalledTimes(2);
        const incomingReply = leaveAccount();
        await act(async () => deliver({ event_id: '$sent' }));
        expect(store.get(incomingReply)).toEqual(reply);
        return;
      }
      if (order === 'new reply while waiting') act(() => store.set(replyAtom, nextReply));
      if (order === 'cancelled after dismissing the reply')
        act(() => store.set(replyAtom, undefined));
      if (cancelled) await act(() => pending!.discard());
      if (detached || order === 'confirmed after remount') {
        act(() => renderer!.unmount());
        renderer = undefined;
        if (order === 'rejected after remount') await mountComposer(undefined, { room, store });
        if (order === 'confirmed after remount')
          await mountComposer(undefined, { editor, room, store });
      }
      if (order !== 'confirmation first' && order !== 'superseded') {
        expect(send).toHaveBeenCalledTimes(1);
        await act(async () => {
          if (rejected) ack({ status: 'rejected', override: undefined });
          else ack();
        });
      }
      expect(store.get(detachedDictationSendsAtom).size).toBe(0);
      const merged = `${modelFollowUp} with examples`;
      if (rejected || order === 'superseded' || cancelled) {
        expect(send).toHaveBeenCalledTimes(order === 'superseded' ? 2 : 1);
        expect(store.get(replyAtom)).toEqual(
          order === 'cancelled after dismissing the reply' ? undefined : reply
        );
        if (detached) {
          const draft = store.get(roomIdToMsgDraftAtomFamily(pending!.ownerKey));
          expect(draft.map((node) => Node.string(node))).toEqual([merged]);
          expect(store.get(detachedDictationErrorAtom)).toMatchObject({
            ownerKey: pending!.ownerKey,
            kind: 'modelChangeNotConfirmed',
            target: { kind: 'room', roomId: room.roomId },
          });
          if (order === 'rejected away') {
            await mountComposer(draft, { room, store });
            state.plainText = merged;
            await pressSend();
            expect(send).toHaveBeenCalledTimes(2);
            expect(send.mock.lastCall?.[1]).toMatchObject({
              'm.relates_to': {
                event_id: modelThread,
                'm.in_reply_to': { event_id: reply.eventId },
              },
            });
            expect(readKeptReply()).toBeUndefined();
            expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
          }
          return;
        }
        expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
        expect(editor.children.map((node) => Node.string(node))).toEqual([
          cancelled ? modelFollowUp : merged,
          laterText,
        ]);
        if (!cancelled) {
          expect(renderer!.root.findByProps({ role: 'alert' }).props.children).toContain(
            'wasn’t confirmed'
          );
        }
      } else {
        expect(send).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenLastCalledWith(
          room.roomId,
          expect.objectContaining({
            body: merged,
            'm.relates_to': expect.objectContaining({
              event_id: modelThread,
              'm.in_reply_to': { event_id: reply.eventId },
            }),
          }),
          expect.any(String)
        );
        const expectedReply = order === 'new reply while waiting' ? nextReply : undefined;
        expect(store.get(replyAtom)).toEqual(expectedReply);
        expect(readKeptReply()).toEqual(expectedReply);
        expect(Editor.string(editor, [])).toBe(laterText);
      }
    }
  );

  it.each(['applied', 'rejected', 'encrypted'])(
    'settles a claimed attachment and caption after leaving (%s)',
    async (status) => {
      const { room, controller, send, ack } = await setupModelChange();
      const store = createStore();
      const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
      const mxc = 'mxc://example.org/notes';
      const encInfo: TUploadItem['encInfo'] =
        status === 'encrypted'
          ? {
              v: 'v2',
              iv: 'dGVzdC1pdi1ieXRlcw',
              hashes: { sha256: 'dGVzdC1oYXNo' },
              key: {
                kty: 'oct',
                k: 'dGVzdC1rZXk',
                alg: 'A256CTR',
                ext: true,
                key_ops: ['encrypt', 'decrypt'],
              },
            }
          : undefined;
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(Boolean(encInfo));
      state.staged = [{ file, originalFile: file, encInfo, metadata: { markedAsSpoiler: false } }];
      state.uploads = [{ file, status: UploadStatus.Success, mxc }];
      await mountComposer(followUpDraft, { room, threadId: modelThread, store });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      expect(queuedRow()).toMatchObject({ expectedCount: 1, waitsForModel: true });
      leaveComposer();
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.get(pendingUploadSendsAtom).size).toBe(1);
      expect(store.get(modelDraftAtom(room))).toEqual([]);
      await act(async () => ack(status === 'rejected' ? { status, override: undefined } : {}));
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      if (status === 'rejected') {
        expect(send).toHaveBeenCalledTimes(1);
        expect(store.get(modelDraftAtom(room))).toEqual(followUpDraft);
        expect(state.staged.map((item) => item.file)).toEqual([file]);
        expect(store.get(detachedDictationErrorAtom)?.kind).toBe('modelChangeNotConfirmed');
      } else {
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls.slice(1).map(([, content]) => content)).toEqual(
          [
            { msgtype: 'm.file', ...(encInfo ? { file: { ...encInfo, url: mxc } } : { url: mxc }) },
            { body: modelFollowUp },
          ].map((content) =>
            expect.objectContaining({
              ...content,
              'm.relates_to': expect.objectContaining({ event_id: modelThread }),
            })
          )
        );
        expect(store.get(modelDraftAtom(room))).toEqual([]);
        expect(state.staged).toHaveLength(0);
      }
    }
  );

  it('sends queued text without retrying a previous submission’s stalled file', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    const editor = createDraftEditor([{ type: 'paragraph', children: [{ text: '' }] }]);
    const files = ['plan.txt', 'sketch.txt'].map((name) => new File(['notes'], name));
    state.staged = files.map((file) => ({
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    }));
    state.uploads = files.map((file) => ({
      file,
      status: UploadStatus.Success,
      mxc: `mxc://example.org/${file.name}`,
    }));
    state.plainText = '';
    await mountComposer(undefined, { editor, room, threadId: modelThread, store });
    send.mockResolvedValueOnce({ event_id: '$plan' });
    send.mockRejectedValueOnce(new Error('Could not send sketch'));
    await pressEnter();
    expect(send).toHaveBeenCalledTimes(2);
    expect(state.staged.map(({ file }) => file.name)).toEqual(['sketch.txt']);
    expect(pendingRows()).toHaveLength(0);

    await act(async () =>
      Transforms.insertText(editor, modelFollowUp, { at: Editor.start(editor, []) })
    );
    state.plainText = modelFollowUp;
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    expect(queuedRow().expectedCount).toBe(0);
    expect(send).toHaveBeenCalledTimes(3);
    await act(async () => ack());
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.lastCall?.[1]).toMatchObject({ body: modelFollowUp });
    expect(pendingRows()).toHaveLength(0);
    expect(state.staged.map(({ file }) => file.name)).toEqual(['sketch.txt']);
  });

  it('sends the caption and allows the first manual retry after a later attachment fails', async () => {
    const { room, controller, send, ack } = await setupModelChange();
    const store = createStore();
    const files = ['first.txt', 'second.txt'].map(
      (name) => new File(['notes'], name, { type: 'text/plain' })
    );
    state.staged = files.map((file) => ({
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    }));
    state.uploads = files.map((file) => ({
      file,
      status: UploadStatus.Success,
      mxc: `mxc://example.org/${file.name}`,
    }));
    await mountComposer(followUpDraft, { room, threadId: modelThread, store });
    controller.selectModel(room, modelThread, 'new', 'high');
    await pressEnter();
    send.mockResolvedValueOnce({ event_id: '$first-file' });
    send.mockRejectedValueOnce(new Error('Second file failed to send'));
    await act(async () => ack());

    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    expect(send.mock.calls.slice(1).map(([, content]) => content)).toEqual(
      ['first.txt', 'second.txt', modelFollowUp].map((body) => expect.objectContaining({ body }))
    );
    expect(state.staged.map(({ file }) => file.name)).toEqual(['second.txt']);
    // Model the editor reset when the saved caption is consumed.
    state.plainText = '';
    await pressEnter();
    expect(send).toHaveBeenCalledTimes(5);
    expect(send).toHaveBeenLastCalledWith(
      room.roomId,
      expect.objectContaining({
        body: 'second.txt',
        'm.relates_to': expect.objectContaining({ event_id: modelThread }),
      }),
      expect.any(String)
    );
    expect(state.staged).toHaveLength(0);
  });

  it.each(['voice', 'preparing paste'])(
    'does not queue an unfinished %s during the model switch',
    async (media) => {
      const { room, controller, send, ack } = await setupModelChange();
      state.hasVoice = media === 'voice';
      state.isPreparing = media === 'preparing paste';
      await mountComposer(followUpDraft, { room, threadId: modelThread });
      controller.selectModel(room, modelThread, 'new', 'high');
      await pressEnter();
      await act(async () => ack());
      expect(send).toHaveBeenCalledTimes(1);
      expect(state.resetEditor).not.toHaveBeenCalled();
      expect(state.sendAtPress).not.toHaveBeenCalled();
      expect(state.detachDictation).not.toHaveBeenCalled();
    }
  );
});

const findPollAction = () =>
  renderer?.root.findAllByType(ComposerActionsMenu)[0]?.props.onCreatePoll as
    (() => void) | undefined;

describe('composer', () => {
  it('opens the thread poll editor and hides creation for an unconfirmed root', async () => {
    const store = createStore();
    const room = {
      roomId: '!room:example.org',
      name: 'Room',
      findEventById: () => undefined,
    } as unknown as Room;
    await mountComposer([], { store, room, threadId: '$poll-thread:example.org' });
    const action = findPollAction();
    expect(action).toBeDefined();
    await act(async () => {
      action?.();
    });
    expect(
      renderer?.root.findAllByProps({ 'data-open-poll-for': '$poll-thread:example.org' })
    ).toHaveLength(1);
    await mountComposer([], { store, room, threadId: '~pending-thread' });
    expect(findPollAction()).toBeUndefined();
    expect(
      renderer?.root.findAllByProps({ 'data-open-poll-for': '$poll-thread:example.org' })
    ).toHaveLength(0);
  });

  it('revokes captured poll openers when eligibility or the thread changes', async () => {
    const store = createStore();
    const room = {
      roomId: '!room:example.org',
      name: 'Room',
      findEventById: () => undefined,
    } as unknown as Room;
    const onPollOpenerChange = vi.fn<NonNullable<RoomInputProps['onPollOpenerChange']>>();
    const props = { store, room, onPollOpenerChange };
    const hasDialog = (threadId: string) =>
      renderer?.root.findAllByProps({ 'data-open-poll-for': threadId }).length;

    await mountComposer([], { ...props, threadId: '$first' });
    const first = onPollOpenerChange.mock.lastCall?.[0];
    expect(first).toBeTypeOf('function');
    await mountComposer([], { ...props, threadId: '~pending' });
    expect(onPollOpenerChange).toHaveBeenLastCalledWith(undefined);
    await mountComposer([], { ...props, threadId: '$second' });
    await act(async () => first?.());
    expect(hasDialog('$first')).toBe(0);
    expect(hasDialog('$second')).toBe(0);

    const second = onPollOpenerChange.mock.lastCall?.[0];
    expect(second).toBeTypeOf('function');
    await act(async () => second?.());
    expect(hasDialog('$second')).toBe(1);
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(onPollOpenerChange).toHaveBeenLastCalledWith(undefined);
  });

  it.each([false, true])(
    'clears only the reply consumed by a poll send (changed: %s)',
    async (changed) => {
      const store = createStore();
      const roomId = '!room:example.org';
      const atom = roomIdToReplyDraftAtomFamily(roomId);
      const replyDraft = { eventId: '$original', userId: '@author:example.org', body: 'Original' };
      const next = { ...replyDraft, eventId: '$next' };
      store.set(atom, replyDraft);
      await mountComposer([], { store });
      await act(async () => findPollAction()?.());
      const { CreatePollDialog } = await import('./polls/CreatePollDialog');
      const onReplyConsumed = renderer!.root.findByType(CreatePollDialog).props
        .onReplyConsumed as React.ComponentProps<typeof CreatePollDialog>['onReplyConsumed'];
      expect(onReplyConsumed).toBeDefined();
      act(() => {
        if (changed) store.set(atom, next);
        onReplyConsumed?.({ roomId, replyDraft });
      });
      expect(store.get(atom)).toEqual(changed ? next : undefined);
    }
  );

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

    it.each(['queue', 'steer', 'auto'])(
      'keeps the explicit %s choice when confirming an unknown command after keyboard navigation',
      async (mode) => {
        state.mentionHasSuggestions = false;
        state.plainText = '/bogus';
        await mountComposer([{ type: 'paragraph', children: [{ text: '/bogus' }] }], {
          threadId: '$root:example.org',
        });
        await act(async () => {
          await renderer!.root.findByType(ComposerSendButton).props.onSend(mode);
        });
        expect(state.startSendSession).not.toHaveBeenCalled();
        act(() => state.editorProps?.onKeyDown?.({ key: 'Tab', preventDefault: vi.fn() }));
        const confirm = renderer!.root.find(
          (node) =>
            node.type === 'button' &&
            node
              .findAllByType('span')
              .some((span) => span.children.join('') === 'Send to room anyway')
        );
        await act(async () => confirm.props.onClick());
        expect(state.startSendSession).toHaveBeenCalledWith(
          expect.objectContaining({ midTurnMode: mode, explicitMidTurnMode: true })
        );
        expect(sentMode()).toBe(mode);
      }
    );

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
      const finish = async (options?: StartRoomInputSendSessionOptions) => {
        options?.pending?.finish();
        return undefined;
      };
      state.startSendSession.mockImplementationOnce(finish).mockImplementationOnce(finish);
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
      expect(state.sendAtPress).toHaveBeenCalledWith(expect.any(Function), false, 'steer');
      state.sendAtPress.mockClear();
      await act(async () => {
        await sendButtonProps.onSend();
      });
      expect(state.sendAtPress).toHaveBeenCalledWith(expect.any(Function), false, undefined);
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

  it('keys dictation by pane for plugin composers in the same thread', async () => {
    const threadId = '$shared-thread';
    const textKey = getRoomInputDraftKey('@alice:example.org', '!room:example.org', threadId);
    for (const pane of ['plugin-pane-a', 'plugin-pane-b']) {
      const draftView = {
        pluginThread: { pane, rootId: threadId },
        composerWork: createComposerWorkSignal(),
      };
      await mountComposer([], { threadId, view: pane, draftView });
      expect(vi.mocked(useRoomInputDictation).mock.lastCall?.[0].ownerKey).toBe(
        `${textKey}:${pane}`
      );
    }
  });

  it('leaves Enter to the mention menu while it shows suggestions', async () => {
    state.mentionHasSuggestions = true;
    expect(await pressEnterAfterMention()).toBe(false);
  });

  it('sends on Enter when an @ mention matches nobody', async () => {
    state.mentionHasSuggestions = false;
    expect(await pressEnterAfterMention()).toBe(true);
  });

  it('requires a fresh Enter press to send after focus moves into the composer', async () => {
    state.mentionHasSuggestions = false;
    state.plainText = 'Review draft';
    await mountComposer([{ type: 'paragraph', children: [{ text: state.plainText }] }]);
    const preventDefault = vi.fn();
    await act(async () => {
      state.editorProps?.onKeyDown?.({ key: 'Enter', repeat: true, preventDefault });
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(state.startSendSession).not.toHaveBeenCalled();

    await pressEnter();
    expect(state.startSendSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ textContent: expect.objectContaining({ body: 'Review draft' }) })
    );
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
        cancel_schedule: {
          name: 'cancel_schedule',
          source: 'mindroom',
          description: 'Cancel one schedule by id or all schedules.',
        },
      };
      const cancel = [{ type: 'paragraph', children: [{ text: '/Cancel_schedule abc123' }] }];
      expect(await pressEnterAfterMention(cancel)).toBe(true);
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
      for (const text of ['/zz', '/list_jobs', '/schedule in 5 min']) {
        expect(
          await pressEnterAfterMention([{ type: 'paragraph', children: [{ text }] }]),
          text
        ).toBe(false);
        expect(JSON.stringify(alerts()), text).toContain(`${text.split(' ')[0]} is not a command`);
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

it.each([true, false])('reports only unsafe work for stepping (app draft: %s)', async (durable) => {
  const store = createStore();
  const roomId = '!work:example.org';
  const room = { roomId, name: 'Work' } as Room;
  const composerWork = createComposerWorkSignal();
  const view = durable ? 'app-draft' : undefined;
  await mountComposer([], {
    room,
    threadId: '$root',
    store,
    view: 'view',
    draftView: { view, composerWork },
  });
  const reply = composerReplyDraftAtom(roomId, view ?? 'view');
  const files = composerUploadItemsAtom(roomId, view ?? 'view');
  const file = new File(['notes'], 'notes.txt');
  const item = {
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
  };
  expect(store.get(composerWork)).toBe(false);
  act(() => {
    store.set(reply, { userId: '@guest:example.org', eventId: '$reply', body: 'A reply' });
    expect(store.get(composerWork)).toBe(!durable);
    store.set(files, { type: 'PUT', item });
    expect(store.get(composerWork)).toBe(!durable);
    store.set(files.pendingStaging, 1);
    expect(store.get(composerWork)).toBe(true);
    store.set(files.pendingStaging, 0);
    store.set(files, {
      type: 'REPLACE',
      item,
      replacement: {
        ...item,
        compression: { status: 'compressing', progressAtom: atom(0), cancel: vi.fn() },
      },
    });
    expect(store.get(composerWork)).toBe(true);
    store.set(files, { type: 'RESET' });
    store.set(reply, undefined);
    expect(store.get(composerWork)).toBe(false);
  });
});
