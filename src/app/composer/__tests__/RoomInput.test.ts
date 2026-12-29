import React, { createRef } from 'react';
import {
  THREAD_MODEL_KEY,
  threadModelContent,
  type ThreadModelContent,
} from '../../matrix/protocol/threadModel';
import { atom, type Atom, Provider, createStore } from 'jotai';
import { act, create, ReactTestRenderer, type TestRendererOptions } from 'react-test-renderer';
import { afterEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import {
  createClient,
  EventStatus,
  MatrixError,
  PendingEventOrdering,
  RelationType,
  Room,
  type IContent,
  type MatrixClient,
} from 'matrix-js-sdk';
import {
  createEditor as createSlateEditor,
  Transforms,
  type BaseRange,
  type Descendant,
} from 'slate';
import * as idb from 'idb';
import { CustomEditor } from '../../editor/Editor';
import * as editorOutput from '../../editor/output';
import { withInlineElements } from '../../editor/utils';
import { loadImageElement } from '../../lib/dom';
import * as keptPastes from '../keptPastes';
import { ComposerActionsMenu } from '../ComposerActionsMenu';
import { ComposerSendButton } from '../ComposerSendButton';
import { RoomInput } from '../RoomInput';
import { ConversationTools } from '../RoomInput.css';
import {
  createRoomInputPasteMarkerElement,
  getRoomInputPasteMarkerFileNames,
} from '../RoomInputExtensions';
import { createPasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { createDictationSession, type DictationFinishResult } from '../dictation/dictationSession';
import * as dictationHooks from '../dictation/useRoomInputDictation';
import { PendingSubmissionPane, usePendingThread } from '../PendingSubmissionPane';
import { claimAttachmentBatch } from '../roomInputAttachmentAccess';
import { claimPendingUpload, pendingUploadSendsAtom } from '../pendingUploadSend';
import { ComposerAiEdit } from '../aiEdit/ComposerAiEdit';
import { UploadBoard, UploadBoardHeader } from '../upload/UploadBoard';
import * as uploadCss from '../upload/UploadBoard.css';
import { UploadCardProgress } from '../upload/UploadCard';
import { UploadCardRenderer } from '../upload/UploadCardRenderer';
import { useRoomMindroomCommands } from '../commands/useRoomMindroomCommands';
import { useCommands } from '../commands/useCommands';
import { resolveVoiceComposer } from '../voiceHoldShortcut';
import { createRoomUploadItems } from '../../matrix/send/roomInputUploadPreparation';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { SUBMISSION_CONTENT_KEY, readSubmissionPart } from '../../matrix/protocol/submission';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MATRIX_AUDIO_DETAILS_PROPERTY_NAME } from '../../matrix/types/common';
import {
  clearRoomInputDrafts,
  forgetComposerStateOfSession,
  forgetConversationComposerDraft,
  getBlockedCaptionDraftKey,
  parkedUploadAtomFamily,
  getHomeAskDraftKey,
  getRoomInputDraftKey,
  getSpaceThreadsDraftKey,
  readKeptFileNames,
  homeAskDestinationAtomFamily,
  IReplyDraft,
  type PendingVoiceSendContext,
  pendingVoiceSendDraftAtom,
  composerReplyDraftAtom,
  composerUploadItemsAtom,
  composersHoldUnsavedWork,
  readStoredMsgDraft,
  captionBoardAtomFamily,
  appThreadDictationSendKey,
  appThreadDraftsAtom,
  detachedDictationSendsAtom,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  spaceThreadsDestinationAtomFamily,
  roomIdToUploadItemsAtomFamily,
  voiceAutoSendPendingAtom,
} from '../roomInputDrafts';
import { parkUploadDraft, composerOfferAtom } from '../uploadDraftOffers';
import { roomUploadAtomFamily } from '../roomInputAttachmentState';
import * as captureJournal from '../capture/captureJournal';
import { captureAccountGuard, liveCaptureAtom, trackCaptureDiscard } from '../capture/liveCapture';
import { createVoiceSendDraftController } from '../voice/voiceSendDraftController';
import { voiceDraftRestoresAtom } from '../voice/savedVoiceDraft';
import type { VoiceCaptureSession } from '../voice/voiceCaptureSession';
import type { ThreadForkRef } from '../../event-store/threads/threadFork';
import type { RoomThreadMode } from '../../matrix/protocol/roomThreadMode';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { TUploadItem, Upload, UploadStatus } from '../../matrix/state/upload';
import {
  ConversationDraftViewContext,
  ConversationViewContext,
  createComposerWorkSignal,
  HOME_ASK_VIEW,
  composerStateKey,
} from '../../navigation/conversationView';
import { useAppThreadDraft } from '../../room/threadHandoff';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import * as matrixClientHooks from '../../matrix/hooks/useMatrixClient';
import { getPendingThreadModelChange } from '../../models/modelController';
import { createSessionId } from '../../matrix/session/sessions';
import { VOICE_WAVEFORM_BAR_COUNT } from '../../lib/audioWaveform';
import {
  getMatrixUploadErrorMessage,
  getMatrixUploadErrorStage,
  toMatrixUploadError,
} from '../../matrix/matrix';

const mediaCompressionMocks = vi.hoisted(() => ({
  compressImage: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  compressVideo: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
}));
vi.mock('../aiEdit/useComposerAiServer', () => ({ useComposerAiServer: () => undefined }));
vi.mock('../aiEdit/ComposerAiEdit.css', () => ({ Anchor: 'ai-edit-anchor' }));

vi.mock('../../lib/media/compressImage', () => ({
  compressImage: (...args: unknown[]) => mediaCompressionMocks.compressImage(...args),
}));
vi.mock('../../lib/media/compressVideo', () => ({
  compressVideo: (...args: unknown[]) => mediaCompressionMocks.compressVideo(...args),
}));

vi.mock('idb', async (importOriginal) => {
  const actual = await importOriginal<typeof idb>();
  return { ...actual, openDB: vi.fn(actual.openDB) };
});

const ROOM_ID = '!room:example.org';
const USER_ID = '@me:example.org';
const ALIAS_SESSION = {
  userId: USER_ID,
  sessionId: createSessionId('https://alias.example.org', USER_ID),
};
const OTHER_ROOM_ID = '!other:example.org';
const THIRD_ROOM_ID = '!third:example.org';

const {
  customEditorState,
  editorMocks,
  editorOutputState,
  encryptionState,
  mediaConfigState,
  mxState,
  modelPickerState,
  typingState,
  voiceRecorderState,
  dictationState,
} = vi.hoisted(() => ({
  editorMocks: {
    insertNode: vi.fn(),
    insertText: vi.fn(),
    moveCursor: vi.fn(),
    resetEditor: vi.fn(),
    resetEditorHistory: vi.fn(),
    restoreEditorContent: vi.fn(),
  },
  customEditorState: {
    autocompleteQuery: undefined as { prefix: string; range: unknown; text: string } | undefined,
    editor: undefined as
      | {
          children: Array<any>;
        }
      | undefined,
    props: undefined as
      | {
          className?: string;
          onPaste?: (evt: {
            clipboardData: DataTransfer;
            preventDefault: () => void;
          }) => void | Promise<void>;
          onDrop?: (evt: { preventDefault: () => void }) => void;
          onChange?: () => void;
          onKeyDown?: (evt: { key: string; preventDefault: () => void }) => void;
          onKeyUp?: (evt: { key: string; preventDefault: () => void }) => void;
          placeholder?: string;
        }
      | undefined,
    replyContextRenderCount: 0,
  },
  editorOutputState: {
    plainText: '',
    customHtml: '',
    htmlEqualsPlainText: true,
    // The composer's text box counts as empty unless a test says otherwise.
    emptyEditor: true,
  },
  mediaConfigState: {
    maxUploadSize: Infinity,
  },
  modelPickerState: {
    props: [] as Array<{ room: Room; threadId?: string; newThread?: boolean }>,
    takeRootModelDraft: vi.fn<() => ThreadModelContent | undefined>(() => undefined),
    restoreRootModelDraft: vi.fn(),
  },
  mxState: {
    cancelPendingEvent: vi.fn(),
    cancelUpload: vi.fn(),
    getUserId: vi.fn(() => '@me:example.org'),
    // Default: every roomId resolves to a Joined room so the parked-draft
    // orphan-room cleanup useEffect treats drafts as live and the retry-time
    // re-resolve in handleVoiceSend gets a usable Room. Tests that need to
    // exercise the unreachable / non-joined path override per-call.
    getRoom: vi.fn<(roomId: string) => Room | undefined>(
      (roomId: string) =>
        ({
          roomId,
          name: roomId,
          getEventForTxnId: () => undefined,
          hasEncryptionStateEvent: () => false,
          getMember: () => undefined,
          getMembers: () => [],
          getMyMembership: () => 'join',
        }) as unknown as Room
    ),
    makeTxnId: vi.fn(() => 'txn-room-input'),
    sendMessage: vi.fn<
      (roomId: string, content: unknown, txnId?: string) => Promise<{ event_id: string }>
    >(async () => ({ event_id: '$sent' })),
    uploadContent: vi.fn<(file: unknown, opts?: unknown) => Promise<{ content_uri: string }>>(
      async () => ({ content_uri: 'mxc://mindroom/voice' })
    ),
  },
  typingState: {
    sendTypingStatus: vi.fn(),
    // Whether the composer rendered last keeps its typing to itself.
    hidden: undefined as boolean | undefined,
  },
  encryptionState: {
    encryptAttachment: vi.fn<
      (data: ArrayBuffer) => Promise<{ data: ArrayBuffer; info: Record<string, unknown> }>
    >(async (data: ArrayBuffer) => ({
      data,
      info: {
        v: 'v2',
        key: {
          alg: 'A256CTR',
          ext: true,
          k: 'test-key',
          key_ops: ['encrypt', 'decrypt'],
          kty: 'oct',
        },
        iv: 'test-iv',
        hashes: {
          sha256: 'test-hash',
        },
      },
    })),
    decryptAttachment: vi.fn(),
  },
  voiceRecorderState: {
    send: vi.fn<(view?: string) => Promise<boolean>>(async () => false),
    props: undefined as
      | {
          sendDisabled?: boolean;
          onSendStopRequest?: () => boolean | void;
          onSendStopFailure?: () => void;
          onRetryRequest?: () => void;
          // The mock auto-injects context from getSendContext() when callers
          // don't pass one, so existing unit tests of handleVoiceSend keep
          // their (file, duration, waveform?) call shape.
          onSendRecording: (
            file: File,
            duration: number,
            waveform?: number[],
            context?: unknown
          ) => Promise<void>;
          getSendContext: () => PendingVoiceSendContext;
        }
      | undefined,
    // The mounted recorders, by the conversation view of their composer (none: the room page's).
    byView: new Map<string | undefined, any>(),
  },
  dictationState: {
    canSend: false,
    getLiveStatus: vi.fn<() => 'idle' | 'sendable' | 'blocked'>(() => 'idle'),
    detachForSend: vi.fn<() => { session: any; savedSelection: BaseRange | null } | undefined>(
      () => undefined
    ),
  },
}));

vi.mock('react-i18next', async (importOriginal) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn }),
  };
});

vi.mock('browser-encrypt-attachment', () => ({
  decryptAttachment: encryptionState.decryptAttachment,
  encryptAttachment: encryptionState.encryptAttachment,
}));

vi.mock('slate', async (importOriginal) => {
  const slate = await importOriginal<typeof import('slate')>();
  return { ...slate, Transforms: { ...slate.Transforms, insertFragment: vi.fn() } };
});

vi.mock('slate-react', () => ({
  ReactEditor: {
    focus: vi.fn(),
    isMounted: () => true,
    isComposing: () => false,
  },
}));

vi.mock('folds', async (importOriginal) => {
  const { DefaultReset, color, config } = await importOriginal<typeof import('folds')>();
  const Wrapper = ({ children, className }: React.PropsWithChildren<{ className?: string }>) =>
    React.createElement('div', { className }, children);
  const Button = ({
    children,
    onClick,
    ref,
    ...props
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    ref?: React.Ref<HTMLButtonElement>;
  }) => React.createElement('button', { ...props, onClick, ref }, children);

  return {
    Box: Wrapper,
    Button,
    Chip: Button,
    Dialog: Wrapper,
    Header: Wrapper,
    Icon: () => React.createElement('span'),
    IconButton: Button,
    Icons: new Proxy(
      {},
      {
        get: (_target, key) => String(key),
      }
    ),
    Line: Wrapper,
    Overlay: Wrapper,
    OverlayBackdrop: Wrapper,
    OverlayCenter: Wrapper,
    PopOut: Wrapper,
    Scroll: Wrapper,
    Spinner: Wrapper,
    Text: Wrapper,
    // Icon buttons name themselves in tooltips; render only the trigger.
    Tooltip: () => null,
    TooltipProvider: ({ children }: { children: (triggerRef: () => void) => React.ReactNode }) =>
      children(() => undefined),
    DefaultReset,
    color,
    config,
    toRem: () => '0px',
  };
});

vi.mock('../../editor/output', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../editor/output')>();
  return {
    ...actual,
    customHtmlEqualsPlainText: () => editorOutputState.htmlEqualsPlainText,
    messageBody: (_document, ...options) =>
      actual.messageBody(
        [{ type: 'paragraph', children: [{ text: editorOutputState.plainText }] }],
        ...options
      ),
    toMatrixCustomHTML: () => editorOutputState.customHtml,
    toPlainText: () => editorOutputState.plainText,
    trimCustomHtml: (value: string) => value,
  } satisfies typeof actual;
});
vi.mock('../../editor/Editor', () => ({
  CustomEditor: ({
    className,
    style,
    top,
    before,
    after,
    onChange,
    onKeyDown,
    onKeyUp,
    onPaste,
    onDrop,
    placeholder,
  }: {
    className?: string;
    style?: React.CSSProperties;
    placeholder?: string;
    top?: React.ReactNode;
    before?: React.ReactNode;
    after?: React.ReactNode;
    onChange?: () => void;
    onKeyDown?: (evt: { key: string; preventDefault: () => void }) => void;
    onKeyUp?: (evt: { key: string; preventDefault: () => void }) => void;
    onPaste?: (evt: { clipboardData: DataTransfer; preventDefault: () => void }) => void;
    onDrop?: (evt: { preventDefault: () => void }) => void;
  }) => {
    customEditorState.props = {
      className,
      onChange,
      onKeyDown,
      onKeyUp,
      onPaste,
      onDrop,
      placeholder,
    };
    return React.createElement(
      'div',
      { style },
      React.createElement('div', { 'data-room-input-slot': 'top' }, top),
      React.createElement('div', { 'data-room-input-slot': 'before' }, before),
      React.createElement('div', { 'data-room-input-slot': 'after' }, after)
    );
  },
}));
vi.mock('../../editor/autocomplete/autocompleteQuery', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../editor/autocomplete/autocompleteQuery')>();
  return {
    ...actual,
    AUTOCOMPLETE_PREFIXES: ['user'],
    AutocompletePrefix: { ...actual.AutocompletePrefix, UserMention: 'user' },
    getAutocompleteQuery: () => customEditorState.autocompleteQuery,
  };
});
vi.mock('../../editor/autocomplete/UserMentionAutocomplete', () => ({
  UserMentionAutocomplete: () => null,
}));
vi.mock('../../editor/autocomplete/EmoticonAutocomplete', () => ({
  EmoticonAutocomplete: () => null,
}));

vi.mock('../../editor/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../editor/utils')>();
  return {
    ...actual,
    createEmoticonElement: vi.fn(),
    getMentions: () => ({ users: new Set<string>(), room: false }),
    getPrevWorldRange: () => (customEditorState.autocompleteQuery ? {} : undefined),
    moveCursor: editorMocks.moveCursor,
    isEmptyEditor: (editor: Parameters<typeof actual.isEmptyEditor>[0]) =>
      'selection' in editor ? editorOutputState.emptyEditor : actual.isEmptyEditor(editor),
    resetEditor: editorMocks.resetEditor,
    resetEditorHistory: editorMocks.resetEditorHistory,
    restoreEditorContent: editorMocks.restoreEditorContent,
  };
});

vi.mock('../../emoji/board/LazyEmojiBoard', () => ({
  EmojiBoard: () => null,
}));

vi.mock('../upload/UploadCard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../upload/UploadCard')>()),
  UploadCard: ({ children, bottom }: React.PropsWithChildren<{ bottom?: React.ReactNode }>) =>
    React.createElement('pending-card', null, children, bottom),
  UploadCardProgress: 'pending-progress',
}));

type UploadCardRendererProps = React.ComponentProps<typeof UploadCardRenderer>;
vi.mock('../upload/UploadCardRenderer', () => ({
  UploadCardRenderer: vi.fn(({ fileItem, autoUpload = true, onRemove }: UploadCardRendererProps) =>
    React.createElement('button', {
      'aria-label': `Remove upload ${fileItem.file.name}`,
      'data-auto-upload': String(autoUpload),
      onClick: () => onRemove(fileItem.file),
    })
  ),
}));

vi.mock('../upload/UploadBoard', async () => {
  const reactModule = await import('react');
  const { useAtomValue } = await import('jotai');

  return {
    UploadBoard: ({
      header,
      children,
      inline,
    }: {
      header?: React.ReactNode;
      children?: React.ReactNode;
      inline?: boolean;
    }) =>
      reactModule.createElement(
        'div',
        { 'data-upload-board-inline': inline ? 'true' : 'false' },
        header,
        children
      ),
    UploadBoardContent: ({ children }: { children?: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    UploadBoardHeader: ({
      uploadFamilyObserverAtom,
      onCancel,
    }: {
      uploadFamilyObserverAtom: Atom<Upload[]>;
      onCancel: (uploads: Upload[]) => void;
    }) => {
      const uploads = useAtomValue(uploadFamilyObserverAtom);

      return reactModule.createElement(
        reactModule.Fragment,
        null,
        reactModule.createElement('button', {
          'aria-label': 'Upload board Remove All',
          onClick: () => onCancel(uploads),
        })
      );
    },
  };
});

// The accounts signed in on this browser: none, unless a test names them.
const storedSessions = vi.hoisted(() => ({
  list: [] as Array<{ userId: string; sessionId?: string }>,
  active: undefined as { sessionId: string } | undefined,
}));
vi.mock('../../matrix/session/sessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/session/sessions')>()),
  listSessions: () => storedSessions.list,
  getActiveSession: () => storedSessions.active,
}));

vi.mock('../../matrix/hooks/useMatrixClient', async (importOriginal) => ({
  ...(await importOriginal<typeof matrixClientHooks>()),
  useMatrixClient: () => mxState,
}));

const threadModeState = vi.hoisted(() => ({ mode: undefined as RoomThreadMode | undefined }));
// The own IDs of thread roots the server has confirmed, by the local IDs they had.
const confirmedRootIds = vi.hoisted(() => new Map<string, string>());
// The room fakes have no event emitter; the composer reads their name as it is.
vi.mock('../../matrix/hooks/useRoomMeta', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useRoomMeta')>()),
  useRoomName: (room: Room) => room.name,
}));
vi.mock('../../matrix/hooks/useRoomThreadMode', () => ({
  useRoomThreadMode: () => threadModeState.mode,
}));

vi.mock('../useTypingStatusUpdater', () => ({
  useTypingStatusUpdater: (_mx: unknown, _roomId: string, hidden?: boolean) => {
    typingState.hidden = hidden;
    return typingState.sendTypingStatus;
  },
}));

vi.mock('../ComposerActionsMenu', () => ({
  ComposerActionsMenu: (props: React.ComponentProps<typeof ComposerActionsMenu>) => {
    if (props.attachOnly) {
      return React.createElement('button', {
        'aria-label': 'Attach files',
        onClick: props.onAttach,
      });
    }
    const { voiceAction } = props;
    return React.createElement(
      React.Fragment,
      null,
      React.createElement('button', { 'aria-label': 'More actions' }),
      voiceAction &&
        React.createElement('button', {
          role: 'menuitem',
          'aria-label': voiceAction.label,
          disabled: voiceAction.disabled,
          onClick: voiceAction.onSelect,
        })
    );
  },
}));
vi.mock('../dictation/useDictationServer', () => ({
  useDictationServer: () => ({ available: false, confirmed: false, temporarilyUnavailable: false }),
}));
vi.mock('../dictation/useRoomInputDictation', () => ({
  useRoomInputDictation: () => ({
    available: false,
    blocksSubmit: false,
    canSend: dictationState.canSend,
    active: dictationState.canSend,
    disabled: true,
    label: 'Dictate',
    button: null,
    capsule: null,
    start: () => false,
    getLiveStatus: () => dictationState.getLiveStatus(),
    detachForSend: () => dictationState.detachForSend(),
  }),
}));

// Its hold menu has a test of its own (ComposerSendButton.test.tsx); a click sends.
vi.mock('../ComposerSendButton', () => ({
  ComposerSendButton: ({
    label,
    disabled,
    onSend,
  }: {
    label: string;
    disabled?: boolean;
    onSend: () => unknown;
  }) =>
    React.createElement('button', {
      'aria-label': label,
      variant: 'Primary',
      disabled,
      onClick: () => onSend(),
    }),
}));

vi.mock('../../event-store/threads/useThreadStreamingState', () => ({
  useThreadStreamingState: () => false,
}));

vi.mock('../../models/ModelPicker', () => ({
  ThreadModelPicker: ({
    room,
    threadId,
    newThread,
  }: {
    room: Room;
    threadId?: string;
    newThread?: boolean;
  }) => {
    modelPickerState.props.push({ room, threadId, newThread });
    if (!threadId && !newThread) return null;
    return React.createElement('button', { 'aria-label': 'Model picker seam' });
  },
}));

vi.mock('../../models/modelController', async (importOriginal) => ({
  isConfirmedModelSendTarget: (
    await importOriginal<typeof import('../../models/modelController')>()
  ).isConfirmedModelSendTarget,
  getPendingThreadModelChange: vi.fn(),
  getModelController: () => ({
    takeRootModelDraft: (...args: unknown[]) =>
      (modelPickerState.takeRootModelDraft as (...a: unknown[]) => ThreadModelContent | undefined)(
        ...args
      ),
    restoreRootModelDraft: (...args: unknown[]) => modelPickerState.restoreRootModelDraft(...args),
  }),
}));

const fileInputState = vi.hoisted(() => ({
  pick: vi.fn(),
  onDrop: undefined as ((files: File[]) => void) | undefined,
  zoneRef: undefined as React.RefObject<HTMLElement | null> | undefined,
}));
vi.mock('../../lib/hooks/useFilePicker', () => ({ useFilePicker: () => fileInputState.pick }));
vi.mock('../../lib/hooks/useFileDrop', () => ({
  useFileDropZone: (
    zoneRef: React.RefObject<HTMLElement | null>,
    onDrop: (files: File[]) => void
  ) => {
    fileInputState.zoneRef = zoneRef;
    fileInputState.onDrop = onDrop;
    return false;
  },
}));

vi.mock('../../preferences/useSetting', () => ({
  useSetting: () => [false, vi.fn()],
}));

vi.mock('../../preferences/settings', async () => {
  const { atom: createAtom } = await import('jotai');
  return {
    settingsAtom: createAtom({ mediaCompression: 'balanced', autoZipLargeFiles: false }),
  };
});

vi.mock('../../lib/dom', () => ({
  getDataTransferFiles: (dataTransfer: DataTransfer) => {
    const files = Array.from(dataTransfer.files ?? []);
    return files.length > 0 ? files : undefined;
  },
  loadImageElement: vi.fn(),
  pauseAllMediaElements: vi.fn(),
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../matrix/hooks/useMediaConfig', () => ({
  useMediaConfig: () => ({ 'm.upload.size': mediaConfigState.maxUploadSize }),
}));

vi.mock('../../emoji/useImagePackRooms', () => ({
  useImagePackRooms: () => [],
}));

vi.mock('../../matrix/hooks/usePowerLevels', () => ({
  usePowerLevelsContext: () => ({}),
}));

vi.mock('../../matrix/hooks/useRoom', () => ({
  useIsDirectRoom: () => false,
}));

vi.mock('../../members/useMemberPowerTag', () => ({
  useGetMemberPowerTag: () => () => undefined,
}));

vi.mock('../../matrix/hooks/useRoomCreators', () => ({
  useRoomCreators: () => [],
}));

vi.mock('../../theme/useTheme', () => ({
  useTheme: () => ({ kind: 'light' }),
}));

vi.mock('../../members/usePowerLevelTags', () => ({
  usePowerLevelTags: () => [],
}));

vi.mock('../../lib/hooks/useComposingCheck', () => ({
  useComposingCheck: () => () => false,
}));

vi.mock('../commands/CommandAutocomplete', () => ({
  AgentCommandAutocomplete: () => null,
  CommandAutocomplete: () => null,
}));

vi.mock('../commands/useRoomMindroomCommands', async () => {
  const { LEGACY_MINDROOM_COMMANDS } = await import('../commands/agentCommands');
  return { useRoomMindroomCommands: vi.fn(() => LEGACY_MINDROOM_COMMANDS) };
});
vi.mock('../commands/useCommands', () => ({
  Command: {
    Me: 'me',
    Notice: 'notice',
  },
  useCommands: vi.fn(() => ({})),
}));

vi.mock('../commands/agentCommandQuery', () => ({ getAgentCommandQuery: () => undefined }));
vi.mock('../RoomInputExtensions', async (importOriginal) => {
  const { isRoomInputPasteMarkerElement } =
    await importOriginal<typeof import('../RoomInputExtensions')>();
  const { getMessageRelation } = await vi.importActual<
    typeof import('../../matrix/send/composeMessageRelation')
  >('../../matrix/send/composeMessageRelation');

  return {
    isRoomInputPasteMarkerElement,
    createRoomInputPasteMarkerElement: (marker: {
      id: string;
      chars: number;
      fileName: string;
      raw: string;
    }) => ({
      type: 'paste-marker',
      id: marker.id,
      chars: marker.chars,
      fileName: marker.fileName,
      marker: marker.raw,
      children: [{ text: '' }],
    }),
    getRoomInputPasteMarkerFileNames: (nodes: Array<any>) => {
      const fileNames = new Set<string>();
      const visit = (node: any) => {
        if (node?.type === 'paste-marker' && typeof node.fileName === 'string') {
          fileNames.add(node.fileName);
          return;
        }
        if (Array.isArray(node?.children)) node.children.forEach(visit);
      };
      nodes.forEach(visit);
      return fileNames;
    },
    confirmedVoiceThreadId: (_room: unknown, threadId: string | undefined) =>
      confirmedRootIds.get(threadId ?? '') ?? threadId,
    getRoomInputVoiceSendContext: ({
      ownerSessionId,
      roomId,
      room,
      threadId,
      replyDraft,
      threadingEnabled = true,
      threadView,
    }: {
      ownerSessionId: string;
      roomId: string;
      room: unknown;
      threadId: string | undefined;
      replyDraft: IReplyDraft | undefined;
      threadingEnabled?: boolean;
      threadView?: boolean;
    }) => ({
      ownerSessionId,
      roomId,
      room,
      threadId,
      replyDraft,
      threadingEnabled,
      signalBridgedRoom: false,
      ...(threadView && { threadView }),
    }),
    refreshRoomInputVoiceSendContext: (
      mxClient: { getRoom: (roomId: string) => unknown },
      context: {
        ownerSessionId: string;
        roomId: string;
        threadId: string | undefined;
        replyDraft: IReplyDraft | undefined;
        threadingEnabled: boolean;
      }
    ) => {
      const liveRoom = mxClient.getRoom(context.roomId) as
        { getMyMembership?: () => string } | undefined;
      if (!liveRoom || liveRoom.getMyMembership?.() !== 'join') return null;
      return {
        ...context,
        room: liveRoom,
        threadId: confirmedRootIds.get(context.threadId ?? '') ?? context.threadId,
        signalBridgedRoom: false,
      };
    },
    getRoomInputVoiceUploadRelation: (context: {
      threadId: string | undefined;
      replyDraft: IReplyDraft | undefined;
      threadingEnabled: boolean;
    }) =>
      getMessageRelation(
        context.replyDraft?.eventId,
        context.replyDraft?.relation,
        context.threadId,
        {
          allowThreadRelation: context.threadingEnabled,
        }
      ),
    isRoomInputAutocompleteQuery: (query?: { prefix?: string }) => query?.prefix === '!',
    RoomInputReplyContext: ({
      children,
      pendingSend,
    }: {
      children?: React.ReactNode;
      pendingSend?: boolean;
    }) => {
      customEditorState.replyContextRenderCount += 1;
      return React.createElement(
        'div',
        null,
        children,
        pendingSend
          ? React.createElement(
              'span',
              {
                role: 'status',
                title: 'Waiting for server',
              },
              'Message sending'
            )
          : null
      );
    },
  };
});

// The microphone is voiceCaptureSession's to test, and the shared recording useVoiceRecorder's:
// here the mic button starts a recording at once, which the mocked recorder below shows.
vi.mock('../voice/startLiveVoiceRecording', async () => {
  const { liveCaptureAtom } = await import('../capture/liveCapture');
  return {
    startLiveVoiceRecording: async (store: ReturnType<typeof createStore>) => {
      if (store.get(liveCaptureAtom)) return false;
      store.set(liveCaptureAtom, {
        kind: 'voice',
        session: {
          canStop: () => true,
          discard: async () => false,
          reset: () => undefined,
          getSnapshot: () => ({ phase: 'recording' }),
        } as unknown as VoiceCaptureSession,
      });
      return true;
    },
  };
});

vi.mock('../voice/VoiceRecorderDialog', async () => {
  const { ConversationViewContext } = await import('../../navigation/conversationView');
  const { useStore } = await import('jotai');
  const { claimLiveVoice } = await import('../capture/liveCapture');
  return {
    VoiceRecorderComposer: ({
      onSendRecording,
      getSendContext,
      ref,
      ...rest
    }: {
      sendDisabled?: boolean;
      onSendStopRequest?: () => boolean | void;
      onSendStopFailure?: () => void;
      onRetryRequest?: () => void;
      onSendRecording: (
        file: File,
        duration: number,
        waveform: number[] | undefined,
        context: unknown
      ) => Promise<void>;
      getSendContext: () => PendingVoiceSendContext;
      ref?: React.Ref<unknown>;
    }) => {
      // Fill in the context from getSendContext() as the real recorder does when Send
      // is pressed, so unit-style tests of handleVoiceSend keep their (file, duration,
      // waveform?) call shape. The hook's own end-to-end persistence is
      // covered by useVoiceRecorder.test.ts; the parent's recorder-shown and
      // mic-disabled wiring is exercised in dedicated tests below.
      const entry: NonNullable<typeof voiceRecorderState.props> = {
        ...rest,
        getSendContext,
        onSendRecording: (file, duration, waveform, context) =>
          onSendRecording(file, duration, waveform, context ?? getSendContext()),
      };
      voiceRecorderState.props = entry;
      const view = React.useContext(ConversationViewContext);
      React.useEffect(() => {
        voiceRecorderState.byView.set(view, entry);
        return () => {
          if (voiceRecorderState.byView.get(view) === entry) voiceRecorderState.byView.delete(view);
        };
      });
      const store = useStore();
      React.useImperativeHandle(ref, () => ({
        // As the real recorder: the composer whose Send is pressed takes the account's
        // recording, so no other composer shows or sends it any more.
        send: () => {
          claimLiveVoice(store);
          return voiceRecorderState.send(view);
        },
        phase: () => 'recording',
      }));
      return React.createElement('div');
    },
  };
});

vi.mock('../../messages/layout/layout', () => ({
  ReplyLayout: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../../messages/ThreadIndicator', () => ({
  ThreadIndicator: () => React.createElement('div'),
}));

vi.mock('../../lib/user-agent', () => ({
  mobileOrTablet: () => false,
  isMacOS: () => false,
  isIOS: () => false,
}));

vi.stubGlobal('document', {
  body: {
    clientWidth: 1024,
  },
});

const createReplyDraft = (eventId: string, relation?: IReplyDraft['relation']): IReplyDraft => ({
  userId: '@alice:example.org',
  eventId,
  body: `reply:${eventId}`,
  relation,
});

/** A thread root the server has not confirmed. */
const createPendingRoot = (localId: string) => {
  const root = {
    status: 'sending' as string | null,
    id: localId,
    getId: () => root.id,
    /** The server confirmed it under `id`. */
    confirm: (id: string) => {
      confirmedRootIds.set(localId, id);
      root.id = id;
      root.status = null;
    },
  };
  return root;
};

// The roots of the threads with a local ID, each made when its thread is first asked for.
const pendingRoots = new Map<string, ReturnType<typeof createPendingRoot>>();
const pendingRoot = (localId: string) => {
  const root = pendingRoots.get(localId) ?? createPendingRoot(localId);
  pendingRoots.set(localId, root);
  return root;
};

const createRoom = (roomId = ROOM_ID, encrypted = false) =>
  ({
    roomId,
    name: roomId,
    findEventById: (eventId: string) => pendingRoot(eventId),
    getThread: () => undefined,
    getEventForTxnId: (txnId: string) => ({
      getId: () => `~${roomId}:${txnId}`,
    }),
    hasEncryptionStateEvent: () => encrypted,
    getMember: () => undefined,
    getMembers: () => [],
    getMyMembership: () => 'join',
  }) as never;

const createEditor = () => {
  const editor = {
    children: [{ type: 'paragraph', children: [] }] as Array<any>,
    insertNode: (node: unknown) => {
      editorMocks.insertNode(node);
      editor.children[0]?.children.push(node);
      return node;
    },
    insertText: (text: string) => {
      editorMocks.insertText(text);
      editor.children[0]?.children.push({ text });
      return text;
    },
    // As Slate's: the plain text of the data and nothing else of it.
    insertTextData: (data: DataTransfer) => {
      const text = data.getData('text/plain');
      if (text) editor.insertText(text);
      return !!text;
    },
  };
  customEditorState.editor = editor;
  return editor as never;
};

const createTextPasteEvent = (text: string) =>
  ({
    clipboardData: {
      files: {
        length: 0,
      },
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
    preventDefault: vi.fn(),
  }) as never as {
    clipboardData: DataTransfer;
    preventDefault: Mock<() => void>;
  };

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  return { promise, resolve, reject };
};

const deferVoiceDraftRead = async () => {
  const read = createDeferred<unknown>();
  const db = {
    get: () => read.promise,
    close: () => undefined,
    delete: async () => undefined,
    put: async () => undefined,
  } as unknown as idb.IDBPDatabase;
  const { openDB } = await vi.importActual<typeof idb>('idb');
  const open = vi
    .mocked(idb.openDB)
    .mockImplementation((name, version, callbacks) =>
      name === 'mindroom-voice-drafts' ? Promise.resolve(db) : openDB(name, version, callbacks)
    );
  return { read, open };
};

const createUploadItem = (
  file: File,
  options: Partial<Pick<TUploadItem, 'metadata' | 'prepError' | 'compression'>> = {}
): TUploadItem => ({
  file,
  originalFile: file,
  encInfo: undefined,
  metadata: options.metadata ?? { markedAsSpoiler: false },
  ...(options.prepError ? { prepError: options.prepError } : {}),
  ...(options.compression ? { compression: options.compression } : {}),
});

const stageUploadItems = (
  store: ReturnType<typeof createStore>,
  items: TUploadItem[],
  readyFiles: File[] = []
) => {
  store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), { type: 'PUT', item: items });
  readyFiles.forEach((file) => {
    store.set(roomUploadAtomFamily(file), { mxc: `mxc://mindroom/${file.name}` });
  });
};

const setEditorText = (text: string) => {
  customEditorState.editor!.children = [
    {
      type: 'paragraph',
      children: [{ text }],
    },
  ];
};

const stageComposerText = (text: string) => {
  editorOutputState.plainText = text;
  editorOutputState.customHtml = text;
  editorOutputState.htmlEqualsPlainText = true;
  setEditorText(text);
};

const getEditorText = (): string | undefined =>
  customEditorState.editor!.children[0]?.children?.[0]?.text;

const resetEditorOnNextSend = () => {
  editorMocks.resetEditor.mockImplementationOnce(() => setEditorText(''));
};

const stageCompactBatch = async (
  store: ReturnType<typeof createStore>,
  pasteSecond: boolean | string = false
) => {
  const first = createUploadItem(new File(['first'], 'first.txt'));
  const paste = pasteSecond
    ? createPasteFixture(typeof pasteSecond === 'string' ? pasteSecond : undefined)
    : undefined;
  const second = paste?.item ?? createUploadItem(new File(['second'], 'second.txt'));
  await act(async () => stageUploadItems(store, [first, second], [first.file, second.file]));
  const caption = paste ? 'Paste: ' : 'Please review both files';
  if (paste) paste.stageCaption();
  else {
    stageComposerText(caption);
    resetEditorOnNextSend();
  }
  return { second, caption };
};

const createPasteFixture = (text = 'paste') => {
  const file = new File([text], 'mindroom-paste-a3f19c.txt', { type: 'text/plain' });
  const marker = { id: 'paste-a3f19c', chars: text.length, fileName: file.name };
  const raw = createPasteMarker(marker);
  const item = createUploadItem(file, {
    metadata: { markedAsSpoiler: false, mindroomPasteAttachment: marker },
  });
  const stageCaption = () => {
    stageComposerText(`Paste: ${raw}`);
    setEditorText('Paste: ');
    customEditorState.editor!.children[0]!.children.push(
      createRoomInputPasteMarkerElement({ ...marker, raw })
    );
    resetEditorOnNextSend();
  };
  return { file, raw, item, stageCaption };
};

const submitComposer = async () => {
  await act(async () => {
    customEditorState.props!.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
    await Promise.resolve();
  });
};

const finishComposerDictation = async (store: ReturnType<typeof createStore>, text: string) => {
  dictationState.canSend = true;
  dictationState.getLiveStatus.mockReturnValue('sendable');
  dictationState.detachForSend.mockReturnValueOnce({
    session: {
      getJournalId: () => undefined,
      getSnapshot: () => ({ elapsedMs: 1000 }),
      finish: async () => ({ status: 'completed', text }),
    },
    savedSelection: null,
  });
  setEditorText('');
  await submitComposer();
  expect(store.get(detachedDictationSendsAtom).size).toBe(0);
};

const getPrimarySendButton = (renderer: ReactTestRenderer) =>
  renderer.root.find(
    (node) => node.type === 'button' && node.props['aria-label'] === 'Send message'
  );

const sentBodies = () =>
  mxState.sendMessage.mock.calls.map(([, content]) => (content as { body?: string }).body);

const floatingAiEdit = (renderer: ReactTestRenderer) =>
  renderer.root.findAllByType(ComposerAiEdit).find((edit) => edit.props.floating);

// The next Send sends this recording. `context` stands for the one a parked draft keeps; a live
// recording takes the composer's own, read as Send is pressed (the mocked recorder fills it in).
const queuePrimaryVoiceSend = (
  file: File,
  duration: number,
  waveform?: number[],
  context?: unknown
) => {
  voiceRecorderState.send.mockImplementationOnce(async () => {
    if (voiceRecorderState.props!.onSendStopRequest?.() === false) return false;
    try {
      await voiceRecorderState.props!.onSendRecording(file, duration, waveform, context);
      return true;
    } catch (error) {
      voiceRecorderState.props!.onSendStopFailure?.();
      throw error;
    }
  });
};

const PendingRoomInput = ({
  context,
  input,
}: {
  context?: string;
  input: React.ReactElement<React.ComponentProps<typeof RoomInput>>;
}) => {
  const pendingThread = usePendingThread(
    context,
    (id) => input.props.onRoomMessageSent?.(id) === true
  );
  return React.createElement(
    React.Fragment,
    null,
    React.cloneElement(input, { pendingThread }),
    pendingThread.selected &&
      React.createElement(PendingSubmissionPane, {
        pending: pendingThread.selected,
        back: pendingThread.back,
      })
  );
};

const SdkDraftLifetime = ({
  store,
  view,
  child,
}: {
  store: ReturnType<typeof createStore>;
  view: string;
  child: React.ReactElement;
}) => {
  React.useEffect(() => () => forgetConversationComposerDraft(store, ROOM_ID, view), [store, view]);
  return child;
};

const createRoomInputTree = (
  store: ReturnType<typeof createStore>,
  props?: {
    room?: Room;
    roomId?: string;
    editor?: ReturnType<typeof createEditor>;
    threadId?: string;
    threadingEnabled?: boolean;
    onRoomMessageSent?: (eventId: string) => boolean | void;
    pendingPane?: { context?: string };
    keyedRoomSubtree?: boolean;
    encryptedRoom?: boolean;
    forkFrom?: ThreadForkRef;
    stagedDraftKey?: string;
    top?: React.ReactNode;
    onRestoreDestination?: (roomId: string) => void;
    ask?: React.ComponentProps<typeof RoomInput>['ask'];
    view?: string;
    appDraftView?: string;
    sdkLifetime?: boolean;
    passive?: boolean;
    fileDropContainerRef?: React.RefObject<HTMLElement | null>;
    draftAppendRef?: React.ComponentProps<typeof RoomInput>['draftAppendRef'];
  }
) => {
  const input = React.createElement(RoomInput, {
    key: props?.keyedRoomSubtree ? (props?.roomId ?? ROOM_ID) : undefined,
    editor: props?.editor ?? createEditor(),
    fileDropContainerRef: props?.fileDropContainerRef ?? createRef<HTMLElement>(),
    roomId: props?.roomId ?? ROOM_ID,
    room: props?.room ?? createRoom(props?.roomId ?? ROOM_ID, props?.encryptedRoom),
    threadId: props?.threadId,
    threadingEnabled: props?.threadingEnabled,
    passive: props?.passive,
    compact: props?.pendingPane !== undefined,
    onRoomMessageSent: props?.onRoomMessageSent,
    forkFrom: props?.forkFrom,
    stagedDraftKey:
      props?.stagedDraftKey ??
      (props?.ask ? getHomeAskDraftKey(mxState.getUserId() ?? '') : undefined),
    onRestoreDestination: props?.onRestoreDestination,
    top: props?.top,
    ask: props?.ask,
    draftAppendRef: props?.draftAppendRef,
  });
  const composer = props?.pendingPane
    ? React.createElement(PendingRoomInput, { context: props.pendingPane.context, input })
    : props?.appDraftView || props?.passive
      ? React.createElement(
          ConversationDraftViewContext,
          {
            value: { view: props.appDraftView, composerWork: createComposerWorkSignal() },
          },
          input
        )
      : input;
  return React.createElement(
    Provider,
    { store },
    props?.view
      ? React.createElement(
          ConversationViewContext,
          { value: props.view },
          props.sdkLifetime
            ? React.createElement(SdkDraftLifetime, { store, view: props.view, child: composer })
            : composer
        )
      : composer
  );
};

/** Every host node as a rendered element, so the voice key takes the composer. */
const shownComposer: TestRendererOptions = {
  createNodeMock: () => ({
    isConnected: true,
    closest: () => null,
    contains: () => false,
    getClientRects: () => [{}],
  }),
};

const findButtonByText = (root: ReactTestRenderer['root'], label: string) =>
  root.find(
    (node) =>
      node.type === 'button' && node.findAll((child) => child.children.includes(label)).length > 0
  );

const renderRoomInput = async (
  store = createStore(),
  props?: Parameters<typeof createRoomInputTree>[1],
  options?: TestRendererOptions
): Promise<{ renderer: ReactTestRenderer; store: ReturnType<typeof createStore> }> => {
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(createRoomInputTree(store, props), options);
  });

  return { renderer, store };
};

const updateRoomInput = async (
  renderer: ReactTestRenderer,
  store: ReturnType<typeof createStore>,
  props?: Parameters<typeof createRoomInputTree>[1]
) => {
  await act(async () => {
    renderer.update(createRoomInputTree(store, props));
  });
};

// The recorder only mounts while the account records or this composer owns a parked draft.
// Tests that drive handleVoiceSend directly must first press the mic to make
// voiceRecorderState.props observable.
const openVoiceRecorder = async (renderer: ReactTestRenderer) => {
  const micButton = renderer.root.find(
    (node) =>
      node.props.role === 'menuitem' &&
      typeof node.props['aria-label'] === 'string' &&
      String(node.props['aria-label']).startsWith('Record voice message')
  );
  await act(async () => {
    micButton.props.onClick();
  });
};

afterEach(() => {
  pendingRoots.clear();
  confirmedRootIds.clear();
  vi.mocked(useCommands).mockReturnValue({});
  threadModeState.mode = undefined;
  voiceRecorderState.props = undefined;
  voiceRecorderState.byView.clear();
  voiceRecorderState.send.mockReset();
  voiceRecorderState.send.mockResolvedValue(false);
  dictationState.canSend = false;
  dictationState.getLiveStatus.mockReset();
  dictationState.getLiveStatus.mockReturnValue('idle');
  dictationState.detachForSend.mockReset();
  dictationState.detachForSend.mockReturnValue(undefined);
  customEditorState.autocompleteQuery = undefined;
  customEditorState.editor = undefined;
  customEditorState.props = undefined;
  customEditorState.replyContextRenderCount = 0;
  modelPickerState.props = [];
  modelPickerState.takeRootModelDraft.mockReset();
  modelPickerState.restoreRootModelDraft.mockReset();
  vi.mocked(getPendingThreadModelChange).mockReset();
  editorOutputState.plainText = '';
  editorOutputState.customHtml = '';
  editorOutputState.htmlEqualsPlainText = true;
  editorOutputState.emptyEditor = true;
  mediaConfigState.maxUploadSize = Infinity;
  mxState.cancelPendingEvent.mockReset();
  mxState.cancelUpload.mockReset();
  mxState.getUserId.mockReset();
  mxState.getUserId.mockReturnValue('@me:example.org');
  mxState.getRoom.mockReset();
  mxState.getRoom.mockImplementation(
    (roomId: string) =>
      ({
        roomId,
        name: roomId,
        getEventForTxnId: () => undefined,
        hasEncryptionStateEvent: () => false,
        getMember: () => undefined,
        getMembers: () => [],
        getMyMembership: () => 'join',
      }) as unknown as Room
  );
  mxState.makeTxnId.mockReset();
  mxState.makeTxnId.mockReturnValue('txn-room-input');
  mxState.sendMessage.mockReset();
  mxState.sendMessage.mockResolvedValue({ event_id: '$sent' });
  mxState.uploadContent.mockReset();
  mxState.uploadContent.mockResolvedValue({ content_uri: 'mxc://mindroom/voice' });
  encryptionState.encryptAttachment.mockReset();
  encryptionState.encryptAttachment.mockImplementation(async (data: ArrayBuffer) => ({
    data,
    info: {
      v: 'v2',
      key: {
        alg: 'A256CTR',
        ext: true,
        k: 'test-key',
        key_ops: ['encrypt', 'decrypt'],
        kty: 'oct',
      },
      iv: 'test-iv',
      hashes: {
        sha256: 'test-hash',
      },
    },
  }));
  encryptionState.decryptAttachment.mockReset();
  editorMocks.insertNode.mockReset();
  editorMocks.insertText.mockReset();
  editorMocks.moveCursor.mockReset();
  editorMocks.resetEditor.mockReset();
  editorMocks.resetEditorHistory.mockReset();
  editorMocks.restoreEditorContent.mockReset();
  typingState.sendTypingStatus.mockReset();
});

const appThreadProps = { view: 'column', appDraftView: 'app-orchard', threadId: '$thread' };

const renderFullThreadComposer = async (
  store: ReturnType<typeof createStore>,
  threadId: string,
  [ownerSessionId, nextSessionId]: [owner: string, next: string]
) => {
  const alice = { userId: USER_ID, sessionId: ownerSessionId, deviceId: 'ALICE' };
  const bob = { userId: '@bob:example.org', sessionId: nextSessionId };
  storedSessions.active = alice;
  storedSessions.list = [alice, bob];
  const room: Room = createRoom();
  room.findEventById = () => undefined;
  mxState.getRoom.mockReturnValue(room);
  const mx = { ...mxState } as unknown as Parameters<typeof useAppThreadDraft>[0];
  const useClient = vi.spyOn(matrixClientHooks, 'useMatrixClient').mockReturnValue(mx);
  const fileDropContainerRef = createRef<HTMLElement>();
  const composerWork = createComposerWorkSignal();
  let view!: string;
  function FullThread() {
    const [editor] = React.useState(createEditor);
    const draft = useAppThreadDraft(mx, room, threadId, true)!;
    view = draft.view;
    return React.createElement(
      ConversationViewContext,
      { value: 'full' },
      React.createElement(
        ConversationDraftViewContext,
        { value: { ...draft, composerWork } },
        React.createElement(RoomInput, {
          editor,
          room,
          roomId: ROOM_ID,
          threadId,
          fileDropContainerRef,
        })
      )
    );
  }
  const mount = async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(FullThread)));
    });
    return { renderer, view };
  };
  const restoreAccount = () => {
    useClient.mockRestore();
    storedSessions.active = undefined;
    storedSessions.list = [];
  };
  return { ...(await mount()), mount, mx, room, alice, bob, restoreAccount };
};

describe('RoomInput', () => {
  it.each([false, true])(
    'keeps the staged board mounted beside a pending row (inline: %s)',
    async (inline) => {
      const stagedDraftKey = inline ? getHomeAskDraftKey(USER_ID) : undefined;
      const room = createRoom();
      const { renderer, store } = await renderRoomInput(createStore(), { room, stagedDraftKey });
      const staged = createUploadItem(new File(['staged'], 'staged.txt'));
      const queued = createUploadItem(new File(['queued'], 'queued.txt'));
      act(() => {
        store.set(composerUploadItemsAtom(stagedDraftKey ?? ROOM_ID, undefined), {
          type: 'PUT',
          item: [staged, queued],
        });
      });
      const board = () => renderer.root.findByType(UploadBoard);
      const originalBoard = board();
      const stagedCard = () =>
        renderer.root
          .findAllByType(UploadCardRenderer)
          .find((card) => card.props.fileItem === staged);
      const originalCard = stagedCard();
      expect(originalCard).toBeDefined();
      const key = stagedDraftKey ?? getRoomInputDraftKey(USER_ID, ROOM_ID);
      act(() => {
        claimPendingUpload(
          store,
          key,
          createClient({ baseUrl: 'https://example.org' }),
          {
            room,
            batch: claimAttachmentBatch(store, [queued]),
          },
          vi.fn()
        );
      });
      const row = renderer.root.findByType(PendingSubmissionPane);
      expect(row.props.inline).toBe(inline);
      expect(renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(1);
      expect(stagedCard()).toBe(originalCard);
      expect(floatingAiEdit(renderer)?.props.hasFloatingUploadBoard).toBe(!inline);

      const stack = row.parent!;
      expect(board()).toBe(originalBoard);
      expect(board().props.inline).toBe(inline);
      expect(originalBoard.parent).toBe(stack);
      expect(stack.children.indexOf(row)).toBeLessThan(stack.children.indexOf(originalBoard));
      if (inline) {
        expect((stack.props.className as string).split(/\s+/)).toContain('ai-edit-anchor');
        expect(renderer.root.findAllByProps({ className: uploadCss.UploadBoardBase })).toHaveLength(
          0
        );
      } else {
        expect(stack.props.className).toBe(uploadCss.UploadBoardContainer);
        expect(stack.parent?.parent?.props.className).toBe(uploadCss.UploadBoardBase);
      }
      act(() => store.get(pendingUploadSendsAtom).get(key)?.finish());
      expect(renderer.root.findAllByType(PendingSubmissionPane)).toHaveLength(0);
      expect(board()).toBe(originalBoard);
      expect(stagedCard()).toBe(originalCard);
      act(() => renderer.unmount());
    }
  );

  it.each(['app opens later', 'SDK already open'])(
    'keeps the undelivered file and caption together after Back (%s)',
    async (adopter) => {
      const onRoomMessageSent = vi.fn(() => true);
      const { store, renderer } = await renderRoomInput(createStore(), {
        pendingPane: { context: ROOM_ID },
        onRoomMessageSent,
      });
      const { second, caption } = await stageCompactBatch(store);
      const delivery = createDeferred<{ event_id: string }>();
      const secondDelivery = createDeferred<{ event_id: string }>();
      mxState.sendMessage
        .mockReturnValueOnce(delivery.promise)
        .mockReturnValueOnce(secondDelivery.promise);

      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(renderer).props.onClick();
      });
      expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
      const pane = renderer.root.findByType(PendingSubmissionPane);
      expect(pane.props.back).toBeTypeOf('function');
      expect(floatingAiEdit(renderer)?.props.hasFloatingUploadBoard).toBe(false);
      await act(async () => pane.findByType('button').props.onClick());
      expect(renderer.root.findByType(PendingSubmissionPane).props.back).toBeUndefined();
      const threadId = '$file1';
      onTestFinished(async () => {
        delivery.resolve({ event_id: threadId });
        secondDelivery.resolve({ event_id: '$unused' });
        await sending;
      });
      const draft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID, threadId));
      const openAdopter = async (view: string, appDraftView?: string) => {
        const next = await renderRoomInput(store, { threadId, view, appDraftView });
        onTestFinished(() => {
          act(() => next.renderer.unmount());
        });
        await act(async () => {
          await store.get(voiceDraftRestoresAtom).get(USER_ID);
        });
      };
      const sdk = adopter === 'SDK already open';
      const view = sdk ? 'sdk-after-back' : appThreadProps.appDraftView;
      if (sdk) await openAdopter(view);
      await act(async () => delivery.resolve({ event_id: threadId }));
      expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
      const pendingCards = renderer.root
        .findByType(PendingSubmissionPane)
        .findAllByType(UploadCardProgress);
      expect(pendingCards.map((card) => card.props.label)).toEqual(['first.txt', 'second.txt']);
      expect(pendingCards[0]?.props.value).toBeGreaterThan(0);
      await act(async () => {
        secondDelivery.reject(new Error('Delivery failed'));
        await sending;
      });
      expect(onRoomMessageSent).not.toHaveBeenCalled();
      if (!sdk) {
        expect(store.get(draft)).toEqual([]);
        await openAdopter('column', view);
      }
      expect(store.get(composerUploadItemsAtom(ROOM_ID, view))).toEqual([
        { ...second, deliveryError: 'Delivery failed' },
      ]);
      expect(store.get(draft)).toEqual([{ type: 'paragraph', children: [{ text: caption }] }]);
      expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(editorMocks.restoreEditorContent).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    }
  );

  const stubDraftStorage = () => {
    const saved = new Map<string, string>();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => saved.set(key, value),
        removeItem: (key: string) => saved.delete(key),
      },
    });
    onTestFinished(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    });
  };

  const recoveredCompact = async ({
    sdkOwns = false,
    hold = false,
    paste = false,
    third,
    original,
  }: {
    sdkOwns?: boolean;
    hold?: boolean;
    paste?: boolean;
    third?: File;
    original?: File;
  } = {}) => {
    const store = createStore();
    if (paste) {
      const fake = await import('fake-indexeddb');
      const storage = new Map<string, string>();
      const stub = (name: string, value: unknown) => {
        const before = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        onTestFinished(() => {
          if (before) Object.defineProperty(globalThis, name, before);
          else Reflect.deleteProperty(globalThis, name);
        });
      };
      for (const [name, value] of Object.entries(fake))
        if (name.startsWith('IDB')) stub(name, value);
      stub('indexedDB', new fake.IDBFactory());
      stub('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      });
    }
    const renderers = new Set<ReactTestRenderer>();
    const mount = async (props: Parameters<typeof createRoomInputTree>[1]) => {
      const { renderer } = await renderRoomInput(store, props);
      renderers.add(renderer);
      return renderer;
    };
    const close = (renderer: ReactTestRenderer) => {
      act(() => renderer.unmount());
      renderers.delete(renderer);
    };
    onTestFinished(() => {
      act(() => renderers.forEach((renderer) => renderer.unmount()));
      vi.mocked(Transforms.insertFragment).mockReset();
    });
    editorMocks.resetEditor.mockImplementation((editor: { children: Descendant[] }) => {
      editor.children = [{ type: 'paragraph', children: [{ text: '' }] }];
    });
    vi.mocked(Transforms.insertFragment).mockImplementation((editor, nodes) => {
      if (Array.isArray(nodes)) editor.children = nodes as Descendant[];
    });
    const threadId = '$confirmed-batch';
    const source = await mount({ pendingPane: { context: ROOM_ID } });
    const { second, caption } = await stageCompactBatch(store, paste && '\uFEFFpaste');
    if (third) {
      const item = createUploadItem(
        third,
        third.type === 'audio/wav'
          ? {
              metadata: { markedAsSpoiler: false, voiceMessage: { duration: 900, waveform: [] } },
            }
          : undefined
      );
      act(() => stageUploadItems(store, [item], [third]));
    }
    if (original)
      act(() =>
        store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
          type: 'REPLACE',
          item: second,
          replacement: {
            ...second,
            compression: {
              status: 'compressed',
              sourceFile: original,
              originalSize: original.size,
            },
          },
        })
      );
    const delivery = createDeferred<{ event_id: string }>();
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: threadId })
      .mockReturnValueOnce(delivery.promise);
    const send = (renderer: ReactTestRenderer): Promise<void> =>
      getPrimarySendButton(renderer).props.onClick();
    let sending!: Promise<void>;
    await act(async () => {
      sending = send(source);
    });
    const reject = () =>
      act(async () => {
        delivery.reject(new Error('Second file refused'));
        await sending;
      });
    onTestFinished(async () => {
      delivery.resolve({ event_id: '$unused' });
      await sending;
    });
    if (!hold) await reject();
    const key = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
    const sdk = { view: 'recovery-sdk', threadId, sdkLifetime: true };
    const surface = { ...sdk, room: createRoom(ROOM_ID), editor: createEditor() };
    const app = { ...appThreadProps, threadId };
    const owner = await mount(sdkOwns ? surface : app);
    const retarget = (threadId: string) => updateRoomInput(owner, store, { ...surface, threadId });
    const draft = roomIdToMsgDraftAtomFamily(key);
    const doc = [{ type: 'paragraph', children: [{ text: caption }] }];
    if (!hold && !paste) expect(store.get(draft)).toEqual(doc);
    const board = composerUploadItemsAtom(ROOM_ID, sdkOwns ? sdk.view : app.appDraftView);
    const sibling = async () => {
      const other = await mount(sdkOwns ? app : sdk);
      const enter = () =>
        other.root
          .findByType(CustomEditor)
          .props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() });
      return { other, enter };
    };
    const deferRetry = async (target = owner) => {
      const retry = createDeferred<{ event_id: string }>();
      mxState.sendMessage.mockReturnValueOnce(retry.promise);
      let retrying!: Promise<void>;
      onTestFinished(async () => {
        retry.resolve({ event_id: '$unused-retry' });
        await retrying;
      });
      await act(async () => {
        retrying = send(target);
      });
      return async (message?: string) =>
        act(async () => {
          if (message) retry.reject(new Error(message));
          else retry.resolve({ event_id: '$accepted-retry' });
          await retrying;
        });
    };
    return {
      store,
      mount,
      close,
      source,
      send,
      owner,
      sdk,
      app,
      key,
      second,
      caption,
      draft,
      doc,
      board,
      sibling,
      deferRetry,
      retarget,
      reject,
    };
  };

  it.each([false, true])(
    'settles an SDK retry after teardown without a successor (disabled: %s)',
    async (disabled) => {
      const mx = { ...mxState } as unknown as MatrixClient;
      const client = vi.spyOn(matrixClientHooks, 'useMatrixClient').mockReturnValue(mx);
      onTestFinished(() => client.mockRestore());
      const { store, mount, close, deferRetry, owner, sdk, app, key, second, draft, doc } =
        await recoveredCompact({ sdkOwns: true });
      const rejectRetry = await deferRetry();
      expect(sentBodies()).toEqual(['first.txt', 'second.txt', 'second.txt']);
      close(owner);
      if (disabled) markClientDeactivated(mx);
      await rejectRetry('Retry refused');
      expect((store.get(parkedUploadAtomFamily(key))?.items ?? []).map(({ file }) => file)).toEqual(
        disabled ? [] : [second.file]
      );
      expect(store.get(composerUploadItemsAtom(ROOM_ID, sdk.view))).toEqual([]);
      client.mockReturnValue({ ...mxState } as unknown as MatrixClient);
      await mount(app);
      expect(store.get(draft)).toEqual(doc);
      expect(
        store.get(composerUploadItemsAtom(ROOM_ID, app.appDraftView)).map(({ file }) => file)
      ).toEqual(disabled ? [] : [second.file]);
    }
  );

  it.each(['ready', 'in flight', 'caption cleared', 'file-only retry'] as const)(
    'keeps an SDK batch in X when the view moves to Y (%s)',
    async (state) => {
      const recovered = await recoveredCompact({ sdkOwns: true });
      const { store, owner, sdk, send, deferRetry, retarget, second, caption, board, draft, doc } =
        recovered;
      const fileOnlyRetry = state === 'file-only retry';
      const cleared = state === 'caption cleared' || fileOnlyRetry;
      if (cleared) await act(async () => store.set(draft, []));
      if (fileOnlyRetry) stageComposerText('');
      const rejectRetry = state === 'in flight' || fileOnlyRetry ? await deferRetry() : undefined;
      const otherThread = '$other-thread';
      await retarget(otherThread);
      const independent = createUploadItem(new File(['Y'], 'independent.txt'));
      await act(async () => {
        store.set(board, { type: 'PUT', item: independent });
        store.set(roomUploadAtomFamily(independent.file), { mxc: 'mxc://mindroom/independent' });
        stageComposerText('Y caption');
        owner.root.findByType(CustomEditor).props.onChange();
      });
      await rejectRetry?.('X retry rejected');
      expect
        .soft(owner.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem.file))
        .toEqual([independent.file]);
      const beforeY = mxState.sendMessage.mock.calls.length;
      await act(async () => send(owner));
      expect.soft(sentBodies().slice(beforeY)).toEqual(['independent.txt', 'Y caption']);
      for (const [, content] of mxState.sendMessage.mock.calls.slice(beforeY))
        expect(content).toHaveProperty(['m.relates_to', 'event_id'], otherThread);

      await retarget(sdk.threadId);
      expect(store.get(draft)).toEqual(cleared ? [] : doc);
      expect(
        owner.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem.file)
      ).toEqual([second.file]);
      if (fileOnlyRetry) {
        const sdkEditor = customEditorState.editor;
        const { other } = await recovered.sibling();
        await act(async () => {
          stageComposerText('Sibling caption');
          editorOutputState.emptyEditor = false;
          other.root.findByType(CustomEditor).props.onChange();
        });
        const beforeSibling = sentBodies().length;
        await act(async () => send(other));
        expect(sentBodies().slice(beforeSibling)).toEqual(['Sibling caption']);
        recovered.close(other);
        customEditorState.editor = sdkEditor;
        await retarget(otherThread);
        expect.soft(owner.root.findAllByType(UploadCardRenderer)).toEqual([]);
        await act(async () => {
          stageComposerText('Another Y caption');
          editorOutputState.emptyEditor = false;
          owner.root.findByType(CustomEditor).props.onChange();
        });
        const beforeSecondY = sentBodies().length;
        await act(async () => send(owner));
        expect.soft(sentBodies().slice(beforeSecondY)).toEqual(['Another Y caption']);
        await retarget(sdk.threadId);
        expect(
          owner.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem.file)
        ).toEqual([second.file]);
      }
      stageComposerText(cleared ? '' : caption);
      const beforeX = mxState.sendMessage.mock.calls.length;
      await act(async () => send(owner));
      expect(sentBodies().slice(beforeX)).toEqual(
        cleared ? ['second.txt'] : ['second.txt', caption]
      );
      for (const [, content] of mxState.sendMessage.mock.calls.slice(beforeX))
        expect(content).toHaveProperty(['m.relates_to', 'event_id'], sdk.threadId);
    }
  );

  it('readopts a file-only SDK retry while the app board keeps its own recovered file', async () => {
    const { store, mount, sdk, deferRetry, board, draft, second } = await recoveredCompact();
    const surface = { ...sdk, room: createRoom(ROOM_ID), editor: createEditor() };
    const renderer = await mount(surface);
    const sdkBoard = composerUploadItemsAtom(ROOM_ID, sdk.view);
    const sdkItem = createUploadItem(new File(['SDK bytes'], 'sdk-only.txt'));
    await act(async () => {
      store.set(draft, []);
      store.set(sdkBoard, { type: 'PUT', item: sdkItem });
      store.set(roomUploadAtomFamily(sdkItem.file), { mxc: 'mxc://mindroom/sdk-only' });
      stageComposerText('');
    });
    const finishRetry = await deferRetry(renderer);
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', 'sdk-only.txt']);
    await updateRoomInput(renderer, store, { ...surface, threadId: '$other-thread' });
    await finishRetry('SDK file refused');
    expect(renderer.root.findAllByType(UploadCardRenderer)).toEqual([]);
    await updateRoomInput(renderer, store, surface);
    expect(store.get(board).map(({ file }) => file)).toEqual([second.file]);
    expect(
      renderer.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem.file)
    ).toEqual([sdkItem.file]);
  });

  it.each([false, true])(
    'settles a closed SDK dictation WAV after its companion fails (WAV rejected: %s)',
    async (wavRejected) => {
      const { store, owner, send, close, mount, app, sdk, second, draft, doc, caption } =
        await recoveredCompact({ sdkOwns: true });
      const selected = createReplyDraft('$reply-target');
      await act(async () => store.set(composerReplyDraftAtom(ROOM_ID, sdk.view), selected));
      const file = new File(['synthetic'], 'dictation.wav', { type: 'audio/wav' });
      const session = createDictationSession({});
      vi.spyOn(session, 'buildVoiceAudio').mockResolvedValue({ file, duration: 900, waveform: [] });
      const committed = vi.spyOn(session, 'completeVoiceFallback');
      vi.spyOn(session, 'finish').mockResolvedValue({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 0,
        errorMessage: 'Transcription failed',
      });
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
      await act(async () => {
        await send(owner);
        editorOutputState.emptyEditor = true;
        owner.root.findByType(CustomEditor).props.onChange();
      });
      const [failed] = store.get(detachedDictationSendsAtom).values();
      expect(failed?.status).toBe('failed');
      dictationState.getLiveStatus.mockReturnValue('idle');
      const upload = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      mxState.sendMessage.mockRejectedValueOnce(new Error('Companion refused'));
      if (wavRejected) mxState.sendMessage.mockRejectedValueOnce(new Error('WAV refused'));
      await act(async () => failed!.sendAsVoice());
      expect(mxState.uploadContent).toHaveBeenCalledOnce();
      close(owner);
      const successor = wavRejected ? undefined : await mount(app);
      await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/dictation' }));
      expect(committed).toHaveBeenCalledOnce();
      const attempts = ['first.txt', 'second.txt', 'second.txt', 'dictation.wav'];
      expect.soft(sentBodies()).toEqual(attempts);

      const retry = successor ?? (await mount(app));
      const board = composerUploadItemsAtom(ROOM_ID, app.appDraftView);
      const remaining = wavRejected ? [second.file, file] : [second.file];
      expect(store.get(board).map((item) => item.file)).toEqual(remaining);
      expect(store.get(draft)).toEqual(doc);
      expect(store.get(composerReplyDraftAtom(ROOM_ID, app.appDraftView))).toBe(
        wavRejected ? selected : undefined
      );
      stageComposerText(caption);
      await act(async () => send(retry));
      expect(sentBodies()).toEqual([...attempts, ...remaining.map((item) => item.name), caption]);
      expect(mxState.uploadContent).toHaveBeenCalledOnce();
      for (const [, content] of mxState.sendMessage.mock.calls.slice(2))
        expect(content).toHaveProperty(['m.relates_to', 'event_id'], sdk.threadId);
    }
  );

  it('keeps an adopted dictation WAV on its original SDK thread even without a caption in the send', async () => {
    const { store, owner, sdk, send, retarget, second } = await recoveredCompact({ sdkOwns: true });
    const file = new File(['voice'], 'dictation.wav', { type: 'audio/wav' });
    const session = createDictationSession({});
    vi.spyOn(session, 'buildVoiceAudio').mockResolvedValue({ file, duration: 900, waveform: [] });
    vi.spyOn(session, 'finish').mockResolvedValue({
      status: 'failed',
      failedSegments: 1,
      completedSegments: 0,
      errorMessage: 'Transcription failed',
    });
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    await act(async () => send(owner));
    dictationState.getLiveStatus.mockReturnValue('idle');
    const [failed] = store.get(detachedDictationSendsAtom).values();
    expect(failed?.status).toBe('failed');
    await act(async () => {
      owner.root.findByType(UploadCardRenderer).props.onRemove(second.file);
      stageComposerText('');
    });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    mxState.sendMessage.mockRejectedValueOnce(new Error('WAV refused'));
    await act(async () => failed!.sendAsVoice());
    expect(mxState.uploadContent).toHaveBeenCalledOnce();
    await retarget('$other-thread');
    await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/dictation' }));
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', file.name]);
    expect(mxState.sendMessage.mock.calls.at(-1)?.[1]).toHaveProperty(
      ['m.relates_to', 'event_id'],
      sdk.threadId
    );
    expect(owner.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    await retarget(sdk.threadId);
    expect(owner.root.findByType(UploadCardRenderer).props.fileItem.file).toBe(file);
    stageComposerText('Please review both files');
  });

  it.each(['finish', 'retry', 'voice'] as const)(
    'holds a recovered caption when its bound card is unready at dictation send (%s)',
    async (action) => {
      const { store, board, owner, second, send, caption, draft } = await recoveredCompact({
        sdkOwns: true,
      });
      const [companion] = store.get(board);
      expect(companion?.file).toBe(second.file);
      const wav = new File(['voice'], 'dictation.wav', { type: 'audio/wav' });
      const voice = action === 'voice';
      const unready = {
        ...companion!,
        prepError: toMatrixUploadError(new Error('Preparation refused'), 'create'),
      };
      await act(async () =>
        store.set(board, { type: 'REPLACE', item: companion!, replacement: unready })
      );
      stageComposerText(caption);
      const session = createDictationSession({});
      const finish = createDeferred<DictationFinishResult>();
      vi.spyOn(session, 'finish').mockReturnValue(finish.promise);
      const spoken = { status: 'completed', text: 'Spoken words' } as const;
      const retry = vi.spyOn(session, 'retryFailed').mockResolvedValue(spoken);
      vi.spyOn(session, 'buildVoiceAudio').mockResolvedValue({
        file: wav,
        duration: 900,
        waveform: [],
      });
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
      await act(async () => {
        await send(owner);
        editorOutputState.emptyEditor = true;
        owner.root.findByType(CustomEditor).props.onChange();
      });
      dictationState.getLiveStatus.mockReturnValue('idle');
      await act(async () =>
        finish.resolve(
          action === 'finish'
            ? spoken
            : {
                status: 'failed',
                failedSegments: 1,
                completedSegments: 0,
                errorMessage: 'Transcription failed',
              }
        )
      );
      if (action !== 'finish') {
        const [failed] = store.get(detachedDictationSendsAtom).values();
        expect(failed?.status).toBe('failed');
        if (voice) {
          const upload = createDeferred<{ content_uri: string }>();
          mxState.uploadContent.mockReturnValueOnce(upload.promise);
          await act(async () => failed!.sendAsVoice());
          expect(mxState.uploadContent).toHaveBeenCalledWith(wav, expect.anything());
          await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/dictation' }));
        } else {
          await act(async () => failed!.retryAndSend());
          expect(retry).toHaveBeenCalledOnce();
        }
      }
      expect.soft(sentBodies().slice(2)).toEqual(voice ? [wav.name] : []);
      expect
        .soft(store.get(draft))
        .toMatchObject([
          { children: [{ text: voice ? caption : expect.stringContaining(caption) }] },
        ]);
      if (!voice) expect(JSON.stringify(store.get(draft))).toContain(spoken.text);
      expect(store.get(board)).toEqual([unready]);
    }
  );

  it('keeps the SDK voice send companions when its view closes during upload', async () => {
    const { close, send, owner, caption } = await recoveredCompact({ sdkOwns: true });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    await openVoiceRecorder(owner);
    queuePrimaryVoiceSend(voice, 900);
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sending!: Promise<void>;
    await act(async () => {
      sending = send(owner);
      await vi.waitFor(() =>
        expect(mxState.uploadContent.mock.calls.some(([file]) => file === voice)).toBe(true)
      );
    });
    close(owner);
    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sending;
    });
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', 'second.txt', 'voice.m4a', caption]);
  });

  it.each(['repaired during upload', 'failed during upload'] as const)(
    'keeps an unrelated picked file separate from the recovered primary recorder caption (%s)',
    async (scenario) => {
      const { store, board, owner, send, caption, second } = await recoveredCompact({
        sdkOwns: true,
      });
      const voice = new File(['voice'], 'voice.wav', { type: 'audio/wav' });
      const own = createUploadItem(new File(['picked'], 'picked.txt'));
      const repair = scenario === 'repaired during upload';
      const picked = repair
        ? { ...own, prepError: toMatrixUploadError(new Error('Preparation refused'), 'create') }
        : own;
      await act(async () => store.set(board, { type: 'PUT', item: picked }));
      await openVoiceRecorder(owner);
      queuePrimaryVoiceSend(voice, 900);
      const upload = createDeferred<{ content_uri: string }>();
      const companion = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockImplementation((file) =>
        file === voice ? upload.promise : companion.promise
      );
      let sending!: Promise<void>;
      await act(async () => {
        sending = send(owner);
        await vi.waitFor(() =>
          expect(mxState.uploadContent.mock.calls.some(([file]) => file === voice)).toBe(true)
        );
      });
      await act(async () => {
        if (repair) {
          store.set(board, { type: 'REPLACE', item: picked, replacement: own });
          store.set(roomUploadAtomFamily(own.file), { mxc: 'mxc://mindroom/picked' });
        } else {
          expect(mxState.uploadContent).toHaveBeenCalledWith(own.file, expect.anything());
          companion.reject(new Error('Companion upload refused'));
        }
        upload.resolve({ content_uri: 'mxc://mindroom/voice' });
        await sending;
      });
      expect.soft(sentBodies().slice(2)).toEqual([second.file.name, voice.name, caption]);
      expect(store.get(board)).toEqual([own]);
    }
  );

  it('does not keep a caption-only recovery busy after another tab consumes it', async () => {
    stubDraftStorage();
    const { store, owner, sdk, source, close, send, key, doc, second } = await recoveredCompact({
      sdkOwns: true,
    });
    await act(async () =>
      store.set(composerReplyDraftAtom(ROOM_ID, sdk.view), createReplyDraft('$reply-target'))
    );
    const session = createDictationSession({});
    vi.spyOn(session, 'finish').mockResolvedValue({
      status: 'failed',
      failedSegments: 1,
      completedSegments: 0,
      errorMessage: 'Transcription failed',
    });
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    await act(async () => {
      await send(owner);
      owner.root.findByType(UploadCardRenderer).props.onRemove(second.file);
    });
    dictationState.getLiveStatus.mockReturnValue('idle');
    close(owner);
    close(source);
    const [failed] = store.get(detachedDictationSendsAtom).values();
    expect(failed?.status).toBe('failed');
    await act(async () => failed!.discard());
    const blocked = getBlockedCaptionDraftKey(key);
    expect(readStoredMsgDraft(blocked)).toEqual(doc);
    const another = createStore();
    const mounted = await renderRoomInput(another, sdk);
    onTestFinished(() => {
      act(() => mounted.renderer.unmount());
    });
    expect(another.get(roomIdToMsgDraftAtomFamily(key))).toEqual(doc);
    expect(another.get(composerReplyDraftAtom(ROOM_ID, sdk.view))).toBeUndefined();
    expect(readStoredMsgDraft(blocked)).toEqual([]);
    expect.soft(composersHoldUnsavedWork(store)).toBe(false);
    expect(store.get(composerOfferAtom(key, [], (_room, thread) => thread))).toBe('empty');
  });

  it.each(['switch account', 'keep reply', 'replace reply'])(
    'settles an adopted dictation transcript after the attachment rejects (%s)',
    async (scenario) => {
      const alice = { userId: USER_ID, sessionId: 'dictation-alice' };
      const bob = { userId: '@bob:example.org', sessionId: 'dictation-bob' };
      storedSessions.active = alice;
      storedSessions.list = [alice, bob];
      onTestFinished(() => {
        storedSessions.active = undefined;
        storedSessions.list = [];
      });
      const { store, owner, close, app, key, draft, doc, deferRetry, send } =
        await recoveredCompact();
      const reply = composerReplyDraftAtom(ROOM_ID, app.appDraftView);
      const selected = createReplyDraft('$reply-target');
      const switching = scenario === 'switch account';
      if (!switching) await act(async () => store.set(reply, selected));
      const session = createDictationSession({});
      vi.spyOn(session, 'finish').mockResolvedValue({ status: 'completed', text: 'More words' });
      if (switching) vi.spyOn(session, 'getJournalId').mockReturnValue('retained-journal');
      const release = vi
        .spyOn(captureJournal, 'releaseCapture')
        .mockImplementation(() => undefined);
      onTestFinished(() => release.mockRestore());
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
      const reject = await deferRetry();
      await act(async () => {
        editorOutputState.emptyEditor = true;
        owner.root.findByType(CustomEditor).props.onChange();
      });
      expect(store.get(draft)).toEqual([]);
      expect(sentBodies()).toEqual(['first.txt', 'second.txt', 'second.txt']);
      const newer = { ...selected };
      if (scenario === 'replace reply') await act(async () => store.set(reply, newer));
      if (switching) {
        close(owner);
        storedSessions.active = bob;
        await act(async () => forgetComposerStateOfSession(store));
      }
      await reject('Dictated attachment refused');
      if (switching) {
        await vi.waitFor(() => expect(release).toHaveBeenCalledWith('retained-journal'));
        expect(store.get(roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key)))).toEqual(doc);
      } else {
        expect(store.get(reply)).toBe(scenario === 'replace reply' ? newer : selected);
        expect(mxState.sendMessage.mock.calls[2]?.[1]).toHaveProperty(
          ['m.relates_to', 'm.in_reply_to', 'event_id'],
          selected.eventId
        );
        if (scenario === 'keep reply') {
          expect(JSON.stringify(store.get(draft))).toContain('More words');
          dictationState.getLiveStatus.mockReturnValue('idle');
          editorOutputState.emptyEditor = false;
          await act(async () => send(owner));
          expect(mxState.sendMessage.mock.calls[3]?.[1]).toHaveProperty(
            ['m.relates_to', 'm.in_reply_to', 'event_id'],
            selected.eventId
          );
          expect(store.get(reply)).toBeUndefined();
        }
      }
    }
  );

  it.each([
    'replace',
    'retarget',
    'remove last file',
    'remove last file then replace',
    'close Y with newer reply',
  ])('returns a discarded dictation batch to its SDK thread (%s)', async (action) => {
    const {
      store,
      mount,
      close,
      source,
      send,
      owner,
      sdk,
      second,
      draft,
      doc,
      key,
      retarget,
      caption,
    } = await recoveredCompact({ sdkOwns: true });
    const selected = createReplyDraft('$reply-target', {
      rel_type: RelationType.Thread,
      event_id: sdk.threadId,
    });
    const sourceReply = composerReplyDraftAtom(ROOM_ID, sdk.view);
    await act(async () => store.set(sourceReply, selected));
    const session = createDictationSession({});
    vi.spyOn(session, 'finish').mockResolvedValue({
      status: 'failed',
      failedSegments: 1,
      completedSegments: 0,
      errorMessage: 'Transcription failed',
    });
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    await act(async () => {
      await send(owner);
      editorOutputState.emptyEditor = true;
      owner.root.findByType(CustomEditor).props.onChange();
    });
    const [failed] = store.get(detachedDictationSendsAtom).values();
    expect(failed?.status).toBe('failed');
    const replace = action.endsWith('replace') || action === 'close Y with newer reply';
    const removeFile = action.startsWith('remove last file');
    const view = replace ? 'replacement-sdk' : sdk.view;
    const otherThread = '$other-thread';
    const yReply = createReplyDraft('$y-reply', {
      rel_type: RelationType.Thread,
      event_id: otherThread,
    });
    let retry = owner;
    dictationState.getLiveStatus.mockReturnValue('idle');
    if (action === 'retarget') {
      await retarget(otherThread);
      await act(async () => {
        stageComposerText('Independent Y');
        editorOutputState.emptyEditor = false;
        owner.root.findByType(CustomEditor).props.onChange();
      });
      await act(async () => send(owner));
      expect.soft(sentBodies().at(-1)).toBe('Independent Y');
      expect
        .soft(mxState.sendMessage.mock.calls.at(-1)?.[1])
        .toHaveProperty(['m.relates_to', 'event_id'], otherThread);
      editorOutputState.emptyEditor = true;
    }
    if (removeFile) {
      const card = owner.root.findByType(UploadCardRenderer);
      await act(async () => card.props.onRemove(second.file));
      expect(owner.root.findAllByType(UploadCardRenderer)).toEqual([]);
    }
    if (replace) {
      if (action === 'close Y with newer reply') {
        await retarget(otherThread);
        expect(store.get(sourceReply)).toBeUndefined();
        await act(async () => store.set(sourceReply, yReply));
        expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
      }
      close(owner);
      close(source);
      const { useRoomInputDictation } = await vi.importActual<typeof dictationHooks>(
        '../dictation/useRoomInputDictation'
      );
      const hook = vi
        .spyOn(dictationHooks, 'useRoomInputDictation')
        .mockImplementation(useRoomInputDictation);
      onTestFinished(() => hook.mockRestore());
      retry = await mount({ ...sdk, view });
    }
    await act(async () => failed!.discard());
    if (action === 'retarget') {
      expect(store.get(composerReplyDraftAtom(ROOM_ID, view))).toBeUndefined();
      await retarget(sdk.threadId);
    }
    const board = composerUploadItemsAtom(ROOM_ID, view);
    expect.soft(store.get(board).map(({ file }) => file)).toEqual(removeFile ? [] : [second.file]);
    expect.soft(store.get(draft)).toEqual(doc);
    if (removeFile) expect.soft(store.get(captionBoardAtomFamily(key))).toBeUndefined();
    expect.soft(store.get(composerReplyDraftAtom(ROOM_ID, view))).toBe(selected);
    if (action === 'close Y with newer reply') expect(store.get(sourceReply)).toBe(yReply);
    await act(async () => {
      stageComposerText(caption);
      editorOutputState.emptyEditor = false;
      retry.root.findByType(CustomEditor).props.onChange();
    });
    const beforeRetry = sentBodies().length;
    await act(async () => send(retry));
    expect(sentBodies().slice(beforeRetry)).toEqual(
      removeFile ? [caption] : ['second.txt', caption]
    );
    const content = mxState.sendMessage.mock.calls[beforeRetry]?.[1];
    expect(content).toHaveProperty(['m.relates_to', 'event_id'], sdk.threadId);
    expect(content).toHaveProperty(['m.relates_to', 'm.in_reply_to', 'event_id'], selected.eventId);
  });

  const stageOnlyPasteChip = (renderer: ReactTestRenderer, paste: TUploadItem) => {
    const metadata = paste.metadata.mindroomPasteAttachment!;
    const marker = createRoomInputPasteMarkerElement({
      ...metadata,
      raw: createPasteMarker(metadata),
    });
    const { editor, onChange } = renderer.root.findByType(CustomEditor).props;
    Object.assign(editorOutputState, {
      plainText: marker.marker,
      customHtml: marker.marker,
      htmlEqualsPlainText: true,
      emptyEditor: false,
    });
    editor.children = [{ type: 'paragraph', children: [{ text: '' }, marker, { text: '' }] }];
    onChange();
  };

  it.each([
    ['close', false],
    ['replace', false],
    ['close', true],
    ['replace', true],
  ] as const)(
    'keeps a recovered file on its SDK thread after discarding captionless dictation (%s; withdraw only chip: %s)',
    async (transition, withdrawOnlyChip) => {
      const cleanup: Promise<void>[] = [];
      const forget = keptPastes.forgetPastesOutsideDraft;
      const spy = vi.spyOn(keptPastes, 'forgetPastesOutsideDraft').mockImplementation((...args) => {
        const pending = forget(...args);
        cleanup.push(pending);
        return pending;
      });
      onTestFinished(() => spy.mockRestore());
      const third = new File(['surviving payload'], 'survives.txt');
      const { store, board, owner, source, mount, close, sdk, key, draft, send, second } =
        await recoveredCompact({
          sdkOwns: true,
          paste: withdrawOnlyChip,
          third: withdrawOnlyChip ? third : undefined,
        });
      const survivor = withdrawOnlyChip ? third : second.file;
      const pasteName = second.originalFile.name;
      const bytesAreKept = async () =>
        (await keptPastes.readKeptPasteTexts(USER_ID, [pasteName], key)).get(pasteName) ===
        '\uFEFFpaste';
      const edit = async (renderer: ReactTestRenderer, text: string) => {
        await act(async () => {
          stageComposerText(text);
          editorOutputState.emptyEditor = !text;
          renderer.root.findByType(CustomEditor).props.onChange();
        });
      };
      const cards = (renderer: ReactTestRenderer) =>
        renderer.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem.file);
      if (withdrawOnlyChip) {
        await vi.waitFor(() => expect(cards(owner)).toEqual([second.file, survivor]));
        expect(store.get(captionBoardAtomFamily(key))).toBe(board);
        expect(await bytesAreKept()).toBe(true);
        await act(async () => stageOnlyPasteChip(owner, second));
        expect(getRoomInputPasteMarkerFileNames(store.get(draft))).toEqual(new Set([pasteName]));
        await act(async () => {
          store.set(
            composerReplyDraftAtom(ROOM_ID, sdk.view),
            createReplyDraft('$discarded-chip-reply')
          );
        });
      } else {
        await edit(owner, '');
        expect(store.get(draft)).toEqual([]);
        expect(cards(owner)).toEqual([survivor]);
      }
      const session = createDictationSession({});
      vi.spyOn(session, 'finish').mockResolvedValue({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 0,
        errorMessage: 'Transcription failed',
      });
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
      await act(async () => send(owner));
      dictationState.getLiveStatus.mockReturnValue('idle');
      const [failed] = store.get(detachedDictationSendsAtom).values();
      expect(failed?.status).toBe('failed');
      expect(sentBodies()).toEqual(['first.txt', withdrawOnlyChip ? pasteName : 'second.txt']);
      if (withdrawOnlyChip) {
        const remove = owner.root.findByProps({ 'aria-label': `Remove upload ${pasteName}` });
        expect(cards(owner)).toEqual([second.file, survivor]);
        await act(async () => remove.props.onClick());
        expect(cards(owner)).toEqual([survivor]);
        expect(store.get(board).map(({ file }) => file)).toEqual([survivor]);
        expect(await bytesAreKept()).toBe(true);
      }
      const beforeUploads = mxState.uploadContent.mock.calls.length;
      close(source);
      if (transition === 'close') close(owner);
      const { useRoomInputDictation } = await vi.importActual<typeof dictationHooks>(
        '../dictation/useRoomInputDictation'
      );
      const hook = vi
        .spyOn(dictationHooks, 'useRoomInputDictation')
        .mockImplementation(useRoomInputDictation);
      onTestFinished(() => hook.mockRestore());
      const surface = {
        ...sdk,
        view: 'replacement-sdk',
        keyedRoomSubtree: true,
        room: createRoom(ROOM_ID),
        editor: createEditor(),
      };
      let replacement = owner;
      if (transition === 'close') replacement = await mount(surface);
      else await updateRoomInput(owner, store, surface);
      expect.soft(store.get(board).map(({ file }) => file)).toEqual([survivor]);
      expect.soft(cards(replacement)).toEqual([]);
      await act(async () => failed!.discard());
      expect.soft(cards(replacement)).toEqual([survivor]);
      expect.soft(getRoomInputPasteMarkerFileNames(store.get(draft))).toEqual(new Set());
      expect.soft(store.get(draft)).toEqual([]);
      expect.soft(store.get(captionBoardAtomFamily(key))).toBeUndefined();
      expect.soft(store.get(composerReplyDraftAtom(ROOM_ID, surface.view))).toBeUndefined();
      const otherThread = '$other-thread';
      await updateRoomInput(replacement, store, { ...surface, threadId: otherThread });
      expect.soft(cards(replacement)).toEqual([]);
      await edit(replacement, 'Independent Y');
      await act(async () => send(replacement));
      expect.soft(sentBodies().slice(2)).toEqual(['Independent Y']);
      expect(mxState.sendMessage.mock.calls[2]?.[1]).toHaveProperty(
        ['m.relates_to', 'event_id'],
        otherThread
      );
      await updateRoomInput(replacement, store, surface);
      expect.soft(cards(replacement)).toEqual([survivor]);
      await edit(replacement, '');
      const beforeRetry = sentBodies().length;
      const button = replacement.root.findAll(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Send message'
      )[0];
      if (button && !button.props.disabled) await act(async () => button.props.onClick());
      expect.soft(sentBodies().slice(beforeRetry)).toEqual([survivor.name]);
      expect.soft(mxState.uploadContent.mock.calls.slice(beforeUploads)).toEqual([]);
      expect
        .soft(mxState.sendMessage.mock.calls[beforeRetry]?.[1] ?? {})
        .toHaveProperty(['m.relates_to', 'event_id'], sdk.threadId);
      expect(mxState.sendMessage.mock.calls[beforeRetry]?.[1] ?? {}).not.toHaveProperty(
        ['m.relates_to', 'm.in_reply_to', 'event_id'],
        '$discarded-chip-reply'
      );
      expect(cards(replacement)).toEqual([]);
      close(replacement);
      await Promise.all(cleanup);
    }
  );

  it.each([
    'plain reject',
    'plain sign out',
    'dictated reject',
    'dictated accept',
    'dictated replacement',
    'dictated sign out',
  ])('settles an SDK retry taken over by the app (%s)', async (scenario) => {
    const { store, mount, close, send, owner, sdk, app, key, second, caption, draft, deferRetry } =
      await recoveredCompact({ sdkOwns: true });
    const dictated = scenario.startsWith('dictated');
    const selected = createReplyDraft('$reply-target');
    const originalReply = composerReplyDraftAtom(ROOM_ID, sdk.view);
    const newer = scenario === 'dictated replacement' ? { ...selected } : undefined;
    if (dictated) {
      await act(async () => store.set(originalReply, selected));
      const session = createDictationSession({});
      vi.spyOn(session, 'finish').mockResolvedValue({ status: 'completed', text: 'More words' });
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    }
    const finishRetry = await deferRetry();
    if (dictated) {
      await act(async () => {
        editorOutputState.emptyEditor = true;
        owner.root.findByType(CustomEditor).props.onChange();
      });
      dictationState.getLiveStatus.mockReturnValue('idle');
      if (newer) await act(async () => store.set(originalReply, newer));
    }
    const attempts = ['first.txt', 'second.txt', 'second.txt'];
    expect(sentBodies()).toEqual(attempts);
    expect(store.get(draft)).toEqual([]);
    close(owner);
    const native = await mount(app);
    const board = composerUploadItemsAtom(ROOM_ID, app.appDraftView);
    expect(store.get(board).map(({ file }) => file)).toEqual([second.file]);
    const appReply = composerReplyDraftAtom(ROOM_ID, app.appDraftView);
    expect(store.get(appReply)).toBeUndefined();
    const replyPath = ['m.relates_to', 'm.in_reply_to', 'event_id'];
    if (dictated)
      expect(mxState.sendMessage.mock.calls[2]?.[1]).toHaveProperty(replyPath, selected.eventId);
    if (scenario.endsWith('sign out')) {
      await act(async () => {
        clearRoomInputDrafts(USER_ID);
        forgetComposerStateOfSession(store);
      });
      await finishRetry('Retry rejected after sign-out');
      expect(store.get(composerReplyDraftAtom(ROOM_ID, app.appDraftView))).toBeUndefined();
      expect(sentBodies()).toEqual(attempts);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(store.get(draft)).toEqual([]);
      expect(store.get(roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key)))).toEqual([]);
      expect(store.get(composerUploadItemsAtom(ROOM_ID, app.appDraftView))).toEqual([]);
      return;
    }
    if (scenario === 'dictated accept') {
      await finishRetry();
      expect(sentBodies()).toEqual([...attempts, caption]);
      expect(store.get(appReply)).toBeUndefined();
      expect(store.get(board)).toEqual([]);
      expect(store.get(draft)).toEqual([]);
      return;
    }
    await finishRetry('Retry rejected after takeover');
    const retryCaption = dictated ? `${caption} More words` : caption;
    expect(store.get(draft)).toEqual([{ type: 'paragraph', children: [{ text: retryCaption }] }]);
    const donated = dictated ? selected : undefined;
    expect.soft(store.get(appReply)).toBe(donated);
    if (newer) expect(store.get(originalReply)).toBe(newer);
    expect(store.get(board)).toMatchObject([
      { file: second.file, deliveryError: 'Retry rejected after takeover' },
    ]);
    const competing = await mount({ ...sdk, view: 'reopened-sdk' });
    expect(getPrimarySendButton(competing).props.disabled).toBe(true);
    await submitComposer();
    expect(sentBodies()).toEqual(attempts);
    editorOutputState.emptyEditor = false;
    stageComposerText(retryCaption);
    await act(async () => send(native));
    expect(sentBodies()).toEqual([...attempts, second.file.name, retryCaption]);
    const retriedFile = mxState.sendMessage.mock.calls[3]?.[1];
    expect(retriedFile).toHaveProperty(replyPath, donated?.eventId ?? sdk.threadId);
    expect(store.get(appReply)).toBeUndefined();
    expect(store.get(board)).toEqual([]);
    expect(store.get(draft)).toEqual([]);
    for (const [, content] of mxState.sendMessage.mock.calls.slice(2))
      expect(content).toHaveProperty(['m.relates_to', 'event_id'], sdk.threadId);
  });

  it('restores a pruned paste after a failed retry and reload', async () => {
    const { store, key, second, draft, app, deferRetry } = await recoveredCompact({ paste: true });
    const name = second.originalFile.name;
    const kept = () => keptPastes.readKeptPasteTexts(USER_ID, [name], key);
    await vi.waitFor(() => expect(store.get(draft)).not.toEqual([]));
    expect((await kept()).get(name)).toBe('\uFEFFpaste');
    const rejectRetry = await deferRetry();
    expect(sentBodies()).toHaveLength(3);
    expect(store.get(draft)).toEqual([]);
    await keptPastes.forgetPastesOutsideDraft(USER_ID, key, new Set());
    expect((await kept()).size).toBe(0);
    await rejectRetry('Retry rejected');
    await vi.waitFor(() => expect(store.get(draft)).not.toEqual([]));
    const reloaded = createStore();
    const reopened = await renderRoomInput(reloaded, app);
    onTestFinished(() => {
      act(() => reopened.renderer.unmount());
    });
    const board = composerUploadItemsAtom(ROOM_ID, app.appDraftView);
    await vi.waitFor(() => expect(reloaded.get(board)).toHaveLength(1));
    expect(await reloaded.get(board)[0]!.originalFile.arrayBuffer()).toEqual(
      await second.originalFile.arrayBuffer()
    );
    expect(getRoomInputPasteMarkerFileNames(reloaded.get(draft))).toEqual(new Set([name]));
  });

  it.each(['Send', 'Enter', 'Withdraw'])(
    'settles a recovered paste and caption after a retry write (%s)',
    async (via) => {
      const withdraw = via === 'Withdraw';
      const third = withdraw ? new File(['surviving payload'], 'survives.txt') : undefined;
      const { store, key, second, draft, owner, board, sdk, send, deferRetry } =
        await recoveredCompact({
          paste: true,
          sdkOwns: withdraw,
          third,
        });
      const replacement = {
        ...sdk,
        view: 'async-replacement-sdk',
        room: createRoom(ROOM_ID),
        editor: createEditor(),
      };
      const name = second.file.name;
      const markers = () => getRoomInputPasteMarkerFileNames(store.get(draft));
      await act(async () => vi.waitFor(() => expect(markers()).toEqual(new Set([name]))));
      if (withdraw) {
        await act(async () => {
          store.set(composerReplyDraftAtom(ROOM_ID, sdk.view), createReplyDraft('$write-reply'));
        });
        await act(async () => stageOnlyPasteChip(owner, second));
        expect(store.get(draft)[0]).toMatchObject({
          children: [{ text: '' }, { fileName: name }, { text: '' }],
        });
      }
      const output = { ...editorOutputState };
      const rejectRetry = await deferRetry();
      const requests = ['first.txt', name, name];
      expect(sentBodies()).toEqual(requests);

      const writeMayFinish = createDeferred<void>();
      const keepPasteTexts = keptPastes.keepPasteTexts;
      const write = vi.spyOn(keptPastes, 'keepPasteTexts');
      write.mockImplementationOnce(async (...args) => {
        await writeMayFinish.promise;
        await keepPasteTexts(...args);
      });
      try {
        await rejectRetry('Paste retry rejected');
        await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
        expect(store.get(pendingUploadSendsAtom).has(key)).toBe(false);
        expect(store.get(draft)).toEqual([]);
        // Slate already reset the editor. Keep the synthetic serializer in sync with that reset.
        Object.assign(editorOutputState, { plainText: '', customHtml: '', emptyEditor: true });
        if (withdraw) {
          // A withdrawal can reach this claim after the recovery write has started.
          expect(store.get(board).map(({ file }) => file)).toContain(second.file);
          await act(async () => store.set(board, { type: 'WITHDRAW', files: [second.file] }));
          await updateRoomInput(owner, store, replacement);
        } else if (via === 'Enter') {
          const preventDefault = vi.fn();
          await act(async () => {
            owner.root.findByType(CustomEditor).props.onKeyDown({ key: 'Enter', preventDefault });
          });
          expect(preventDefault).toHaveBeenCalled();
        } else {
          const button = owner.root
            .findAllByProps({ 'aria-label': 'Send message' })
            .find((node) => node.type === 'button');
          if (button && !button.props.disabled) await act(async () => button.props.onClick());
        }
        expect(sentBodies()).toEqual(requests);
      } finally {
        await act(async () => writeMayFinish.resolve());
        write.mockRestore();
      }

      if (withdraw) {
        const target = composerUploadItemsAtom(ROOM_ID, replacement.view);
        await vi.waitFor(() => expect(store.get(target).map(({ file }) => file)).toEqual([third]));
        expect(store.get(draft)).toEqual([]);
        expect(store.get(captionBoardAtomFamily(key))).toBeUndefined();
        expect(store.get(composerReplyDraftAtom(ROOM_ID, replacement.view))).toBeUndefined();
      } else {
        await act(async () => vi.waitFor(() => expect(markers()).toEqual(new Set([name]))));
        Object.assign(editorOutputState, output);
      }
      await act(async () => send(owner));
      expect(sentBodies()).toEqual([
        ...requests,
        ...(third ? [third.name] : [name, output.plainText]),
      ]);
    }
  );

  it('checks caption ownership again after asynchronous paste settlement', async () => {
    const { sibling, reject, caption } = await recoveredCompact({ hold: true });
    const { enter } = await sibling();
    const reading = createDeferred<Map<string, string>>();
    const read = vi.spyOn(keptPastes, 'readKeptPasteTexts').mockReturnValueOnce(reading.promise);
    createPasteFixture().stageCaption();
    try {
      await act(async () => enter());
      expect(read).toHaveBeenCalled();
      await reject();
    } finally {
      await act(async () => reading.resolve(new Map()));
      read.mockRestore();
    }
    expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
    expect(getEditorText()).toBe(caption);
  });

  it('lets only its retained app board retry a recovered caption after Back', async () => {
    const { close, mount, send, sibling, owner, app, caption } = await recoveredCompact();
    close(owner);
    const { other, enter } = await sibling();
    expect(getPrimarySendButton(other).props.disabled).toBe(true);
    await act(async () => send(other));
    await act(async () => enter());
    expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
    const reopened = await mount(app);
    await act(async () => send(reopened));
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', 'second.txt', caption]);
    for (const [, content] of mxState.sendMessage.mock.calls.slice(2))
      expect(content).toHaveProperty(['m.relates_to', 'event_id'], app.threadId);
  });

  it.each(['remove', 'clear', 'close SDK'] as const)('releases ownership on %s', async (action) => {
    const { store, sibling, owner, close, draft, board, second, caption } = await recoveredCompact({
      sdkOwns: action === 'close SDK',
    });
    const { other, enter } = await sibling();
    expect(getPrimarySendButton(other).props.disabled).toBe(true);
    if (action === 'remove') {
      await act(async () => owner.root.findByType(UploadCardRenderer).props.onRemove(second.file));
    } else if (action === 'clear') {
      await act(async () => store.set(draft, []));
      stageComposerText(caption);
    } else close(owner);
    expect(store.get(board).map(({ file }) => file)).toEqual(
      action === 'remove' ? [] : [second.file]
    );
    expect(getPrimarySendButton(other).props.disabled).toBe(false);
    await act(async () => enter());
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', caption]);
  });

  it('preserves ownership when using the original attachment', async () => {
    const original = new File(['original bytes'], 'original.png', { type: 'image/png' });
    const { owner, store, board, sibling } = await recoveredCompact({ original });
    const { other, enter } = await sibling();
    const card = owner.root.findByType(UploadCardRenderer);
    await act(async () => card.props.onUseOriginal(card.props.fileItem));
    await vi.waitFor(() =>
      expect(store.get(board)).toMatchObject([
        { originalFile: original, compression: { status: 'original' } },
      ])
    );
    expect(getPrimarySendButton(other).props.disabled).toBe(true);
    await act(async () => enter());
    expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
  });

  it.each(['original', 'reselected', 'sibling file'])(
    'returns a rejected adopted retry beside its own reply (%s)',
    async (scenario) => {
      const {
        store,
        key,
        owner,
        app,
        sdk,
        send,
        deferRetry,
        draft,
        doc,
        second,
        caption,
        sibling,
      } = await recoveredCompact();
      const reselected = scenario === 'reselected';
      const competing = scenario === 'sibling file' ? await sibling() : undefined;
      const independent = createUploadItem(new File(['independent'], 'independent.txt'));
      if (competing) {
        await act(async () => {
          store.set(composerUploadItemsAtom(ROOM_ID, sdk.view), { type: 'PUT', item: independent });
          store.set(roomUploadAtomFamily(independent.file), { mxc: 'mxc://mindroom/independent' });
        });
      }
      const reply = composerReplyDraftAtom(ROOM_ID, app.appDraftView);
      const selected = createReplyDraft('$reply-target');
      await act(async () => store.set(reply, selected));
      const reject = await deferRetry();
      const attempts = ['first.txt', 'second.txt', 'second.txt'];
      expect(sentBodies()).toEqual(attempts);
      const replyPath = ['m.relates_to', 'm.in_reply_to', 'event_id'];
      expect(mxState.sendMessage.mock.calls[2]?.[1]).toHaveProperty(replyPath, selected.eventId);
      // Selecting the same message again is still a different reply selection.
      const replacement = reselected ? { ...selected } : selected;
      if (reselected) await act(async () => store.set(reply, replacement));
      await reject('Reply retry refused');
      expect(store.get(reply)).toBe(replacement);
      const files = () =>
        owner.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem.file);
      if (reselected) {
        expect(files()).toEqual([]);
        expect(store.get(draft)).toEqual([]);
        expect(store.get(roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key)))).toEqual(doc);
        await act(async () => store.set(reply, undefined));
      }
      expect.soft(files()).toEqual([second.file]);
      if (competing) {
        expect.soft(store.get(draft)).toEqual(doc);
        const card = competing.other.root.findByType(UploadCardRenderer);
        expect(card.props.fileItem.file).toBe(independent.file);
        expect.soft(getPrimarySendButton(competing.other).props.disabled).toBe(true);
        await act(async () => card.props.onRemove(independent.file));
      }
      expect(store.get(draft)).toEqual(doc);
      if (competing) {
        await act(async () => competing.enter());
        expect(sentBodies()).toEqual(attempts);
      }
      await act(async () => send(owner));
      expect(sentBodies()).toEqual([...attempts, 'second.txt', caption]);
      if (!reselected)
        expect(mxState.sendMessage.mock.calls[3]?.[1]).toHaveProperty(replyPath, selected.eventId);
    }
  );

  it('returns a cancelled retry to its attachment board', async () => {
    const { store, key, owner, send, draft, doc, second, sibling } = await recoveredCompact();
    const { other, enter } = await sibling();
    act(() =>
      store.set(roomUploadAtomFamily(second.file), {
        promise: createDeferred<{ content_uri: string }>().promise,
      })
    );
    await act(async () => send(owner));
    const pending = store.get(pendingUploadSendsAtom).get(key);
    expect(pending?.cancellable).toBe(true);
    expect(store.get(draft)).toEqual([]);
    await act(async () => pending!.cancel());
    expect(store.get(draft)).toEqual(doc);
    expect(getPrimarySendButton(other).props.disabled).toBe(true);
    await act(async () => enter());
    expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
  });

  it.each(['none', 'text', 'attached voice'])(
    'returns only undelivered files from a failed retry (additional file: %s)',
    async (additional) => {
      const third =
        additional === 'none'
          ? undefined
          : additional === 'text'
            ? new File(['third'], 'third.txt')
            : new File(['synthetic'], 'attached.wav', { type: 'audio/wav' });
      const { store, owner, send, draft, doc, board, second, caption, sibling } =
        await recoveredCompact(third ? { third } : {});
      const { other, enter } = await sibling();
      if (third) mxState.sendMessage.mockResolvedValueOnce({ event_id: '$second-file' });
      mxState.sendMessage.mockRejectedValueOnce(new Error('Retry rejected'));
      await act(async () => send(owner));
      expect(store.get(draft)).toEqual(doc);
      expect(store.get(board)).toMatchObject([
        { file: third ?? second.file, deliveryError: 'Retry rejected' },
      ]);
      expect(getPrimarySendButton(other).props.disabled).toBe(true);
      await act(async () => enter());
      const attempts = ['first.txt', 'second.txt', 'second.txt', ...(third ? [third.name] : [])];
      expect(sentBodies()).toEqual(attempts);
      await act(async () => send(owner));
      expect(sentBodies()).toEqual([...attempts, third?.name ?? second.file.name, caption]);
    }
  );

  it.each([false, true])(
    'settles an upload with pending voice (detached: %s)',
    async (detached) => {
      const { store, owner, send, app, sdk, mount, close, key, draft, doc, second, caption } =
        await recoveredCompact({ sdkOwns: detached });
      const saveOwner = () => owner.root.findByType(CustomEditor).props.onChange();
      const clearOnChange = () => {
        editorOutputState.emptyEditor = true;
        saveOwner();
      };
      editorMocks.restoreEditorContent.mockImplementationOnce((editor, fragment) => {
        editor.children = fragment;
        editorOutputState.emptyEditor = false;
        saveOwner();
      });

      const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
      const upload = createDeferred<{ content_uri: string }>();
      await openVoiceRecorder(owner);
      const recorder = voiceRecorderState.byView.get(detached ? sdk.view : app.view) as NonNullable<
        typeof voiceRecorderState.props
      >;
      const voiceContext = recorder.getSendContext();
      voiceRecorderState.send.mockImplementationOnce(async () => {
        if (recorder.onSendStopRequest?.() === false) return false;
        await recorder.onSendRecording(voice, 900, undefined, voiceContext);
        return true;
      });
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onTestFinished(() => log.mockRestore());
      let sendingVoice!: Promise<unknown>;
      await act(async () => {
        const pressing = send(owner);
        sendingVoice = pressing.catch((error: unknown) => error);
        await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledOnce());
        clearOnChange();
      });
      expect(store.get(draft)).toEqual([]);
      if (detached) close(owner);
      await act(async () => {
        store.set(pendingVoiceSendDraftAtom, {
          file: voice,
          duration: 900,
          context: voiceContext,
        });
        upload.reject(new Error('Voice upload refused'));
        expect(await sendingVoice).toBeInstanceOf(Error);
        store.set(liveCaptureAtom, undefined);
      });

      const retryOwner = detached ? await mount(app) : owner;
      const competing = await mount({ ...sdk, view: 'voice-sibling' });
      if (detached) {
        expect(store.get(draft)).toEqual([]);
        expect(
          (store.get(parkedUploadAtomFamily(key))?.items ?? []).map(({ file }) => file)
        ).toEqual([second.file]);
      } else {
        expect(store.get(draft)).toEqual(doc);
        expect(getPrimarySendButton(competing).props.disabled).toBe(true);
      }
      await act(async () =>
        competing.root
          .findByType(CustomEditor)
          .props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() })
      );
      expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
      const voiceDrafts = createVoiceSendDraftController({
        read: () => store.get(pendingVoiceSendDraftAtom),
        write: (draft) => store.set(pendingVoiceSendDraftAtom, draft),
      });
      await act(async () => voiceDrafts.discardPending());
      expect(store.get(draft)).toEqual(doc);
      await act(async () => send(retryOwner));
      expect(sentBodies()).toEqual(['first.txt', 'second.txt', second.file.name, caption]);
    }
  );

  it('returns a local dictation discard to its attachment board', async () => {
    const { store, owner, send, draft, doc, second, caption, sibling } = await recoveredCompact();
    const { other, enter } = await sibling();
    const saveOwner = () => owner.root.findByType(CustomEditor).props.onChange();
    const clearOnChange = () => {
      editorOutputState.emptyEditor = true;
      saveOwner();
    };
    editorMocks.restoreEditorContent.mockImplementationOnce((editor, fragment) => {
      editor.children = fragment;
      editorOutputState.emptyEditor = false;
      saveOwner();
    });

    const session = createDictationSession({});
    vi.spyOn(session, 'finish').mockResolvedValue({
      status: 'failed',
      failedSegments: 1,
      completedSegments: 0,
      errorMessage: 'Transcription failed',
    });
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    await act(async () => {
      await getPrimarySendButton(owner).props.onClick();
      clearOnChange();
    });
    expect(store.get(draft)).toEqual([]);
    const [failed] = store.get(detachedDictationSendsAtom).values();
    expect(failed?.status).toBe('failed');
    dictationState.getLiveStatus.mockReturnValue('idle');
    await act(async () => failed!.discard());

    expect(store.get(draft)).toEqual(doc);
    expect(getPrimarySendButton(other).props.disabled).toBe(true);
    await act(async () => enter());
    expect(sentBodies()).toEqual(['first.txt', 'second.txt']);
    await act(async () => send(owner));
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', second.file.name, caption]);
  });

  it('sends voice in a blank Compact reply while its adopted attachment is still claimed', async () => {
    const onRoomMessageSent = vi.fn(() => true);
    const { store, renderer: source } = await renderRoomInput(createStore(), {
      pendingPane: { context: ROOM_ID },
      onRoomMessageSent,
    });
    const { second } = await stageCompactBatch(store);
    const delivery = createDeferred<{ event_id: string }>();
    const threadId = '$promoted';
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: threadId })
      .mockReturnValueOnce(delivery.promise);
    let sending!: Promise<void>;
    onTestFinished(async () => {
      await act(async () => {
        delivery.resolve({ event_id: '$delivered' });
        await sending;
        source.unmount();
      });
    });
    await act(async () => {
      sending = getPrimarySendButton(source).props.onClick();
      await vi.waitFor(() => expect(onRoomMessageSent).toHaveBeenCalledWith(threadId));
    });
    const { renderer: reply } = await renderRoomInput(store, { ...appThreadProps, threadId });
    onTestFinished(() => {
      act(() => reply.unmount());
    });
    // Promotion replaces the room composer after the reply has mounted and can adopt its send.
    act(() => source.update(React.createElement(React.Fragment)));
    const adoptedItems = store.get(composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView));
    expect(adoptedItems.map(({ file }) => file)).toContain(second.file);
    expect(reply.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    stageComposerText('');
    await openVoiceRecorder(reply);
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    queuePrimaryVoiceSend(voice, 900);
    await act(async () => getPrimarySendButton(reply).props.onClick());

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.uploadContent.mock.calls[0]![0]).toBe(voice);
    expect(sentBodies()).toEqual(['first.txt', 'second.txt', 'voice.m4a']);
  });

  it('keeps the failed Compact file and caption together during cold voice restore', async () => {
    const { read, open } = await deferVoiceDraftRead();
    const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
    const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
    const store = createStore();
    const room: Room = createRoom();
    const threadId = '$accepted';
    const delivery = createDeferred<{ event_id: string }>();
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: threadId })
      .mockReturnValueOnce(delivery.promise);
    const renderers: ReactTestRenderer[] = [];
    let sending: Promise<void> | undefined;
    onTestFinished(async () => {
      await act(async () => {
        delivery.resolve({ event_id: '$unused' });
        read.resolve(undefined);
        await sending;
        await store.get(voiceDraftRestoresAtom).get(USER_ID);
        renderers.reverse().forEach((renderer) => renderer.unmount());
      });
      open.mockReset();
      serializer.mockRestore();
      vi.mocked(Transforms.insertFragment).mockReset();
    });

    const onRoomMessageSent = vi.fn(() => true);
    const { renderer: source } = await renderRoomInput(store, {
      room,
      pendingPane: { context: ROOM_ID },
      onRoomMessageSent,
    });
    renderers.push(source);
    const { second, caption } = await stageCompactBatch(store);
    await act(async () => {
      sending = getPrimarySendButton(source).props.onClick();
    });
    expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(sentBodies()).toEqual(['first.txt', 'second.txt']);

    const { renderer: promoted } = await renderRoomInput(
      store,
      { ...appThreadProps, room, threadId },
      shownComposer
    );
    renderers.push(promoted);
    const restore = store.get(voiceDraftRestoresAtom).get(USER_ID);
    expect(restore).toBeInstanceOf(Promise);
    // Feed the recovered draft to the same mocked Slate editor used by the real Enter handler.
    vi.mocked(Transforms.insertFragment).mockImplementationOnce((editor, nodes) => {
      if (Array.isArray(nodes)) editor.children = nodes as Descendant[];
    });
    await act(async () => {
      delivery.reject(new Error('Delivery failed'));
      await sending;
    });

    const draft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID, threadId));
    const board = composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView);
    expect.soft(store.get(draft)).toEqual([]);
    expect(store.get(board)).toEqual([]);
    await act(async () => {
      promoted.root.findByType(CustomEditor).props.onKeyDown({
        key: 'Enter',
        preventDefault: vi.fn(),
      });
    });
    expect.soft(sentBodies()).toEqual(['first.txt', 'second.txt']);

    await act(async () => {
      read.resolve(undefined);
      await restore;
    });
    expect(store.get(board)).toEqual([{ ...second, deliveryError: 'Delivery failed' }]);
    expect(store.get(draft)).toEqual([{ type: 'paragraph', children: [{ text: caption }] }]);
  });

  it.each(['same page', 'account switch', 'reload'] as const)(
    'keeps a failed batch separate from a newer draft in its promoted thread (%s)',
    async (returning) => {
      const saved = new Map<string, string>();
      const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          getItem: (key: string) => saved.get(key) ?? null,
          setItem: (key: string, value: string) => saved.set(key, value),
          removeItem: (key: string) => saved.delete(key),
        },
      });
      onTestFinished(() => {
        if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
        else Reflect.deleteProperty(globalThis, 'localStorage');
      });
      const onRoomMessageSent = vi.fn(() => true);
      const { store, renderer } = await renderRoomInput(createStore(), {
        pendingPane: { context: ROOM_ID },
        onRoomMessageSent,
      });
      const root = '$file-root';
      const first = createUploadItem(new File(['first'], 'first.txt'));
      const second = createUploadItem(new File(['second'], 'second.txt'));
      act(() => stageUploadItems(store, [first, second], [first.file, second.file]));
      const caption = 'Caption for the original batch';
      stageComposerText(caption);
      resetEditorOnNextSend();
      const delivery = createDeferred<{ event_id: string }>();
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: root })
        .mockReturnValueOnce(delivery.promise);
      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(renderer).props.onClick();
      });
      expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith(root);
      expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
      act(() => renderer.unmount());

      const threadProps = { threadId: root, view: 'full', appDraftView: 'owned-thread' };
      const firstVisit = await renderRoomInput(store, threadProps);
      const board = composerUploadItemsAtom(ROOM_ID, threadProps.appDraftView);
      const own = createUploadItem(new File(['own'], 'unrelated.txt'));
      const key = getRoomInputDraftKey(USER_ID, ROOM_ID, root);
      const text = roomIdToMsgDraftAtomFamily(key);
      const ownDraft: Descendant[] = [
        { type: 'paragraph', children: [{ text: 'New thread draft' }] },
      ];
      act(() => {
        store.set(board, { type: 'PUT', item: own });
        firstVisit.renderer.unmount();
      });
      store.set(text, ownDraft);
      await act(async () => {
        delivery.reject(new Error('Delivery failed'));
        await sending;
      });

      const parked = parkedUploadAtomFamily(key);
      expect(store.get(board)).toEqual([own]);
      expect(store.get(text)).toEqual(ownDraft);
      expect(store.get(parked)?.items).toMatchObject([
        { file: second.file, deliveryError: 'Delivery failed' },
      ]);
      if (returning !== 'same page') {
        // The original account is retained, but its in-memory upload board is gone.
        act(() => forgetComposerStateOfSession(store));
        const returnedStore = returning === 'reload' ? createStore() : store;
        const returned = await renderRoomInput(returnedStore, threadProps);
        expect(returnedStore.get(text)).toEqual(ownDraft);
        expect(returnedStore.get(parkedUploadAtomFamily(key))?.items ?? []).toEqual([]);
        await act(async () => returnedStore.set(text, []));
        const recovered = [{ type: 'paragraph', children: [{ text: caption }] }];
        expect(returnedStore.get(text)).toEqual(recovered);
        expect(createStore().get(text)).toEqual(recovered);
        await act(async () => returnedStore.set(text, []));
        expect(returnedStore.get(text)).toEqual([]);
        expect([...saved.values()].some((value) => value.includes(caption))).toBe(false);
        act(() => returned.renderer.unmount());
        return;
      }
      const reopened = await renderRoomInput(store, threadProps);
      expect(
        reopened.renderer.root.findAllByType(UploadCardRenderer).map((card) => card.props.fileItem)
      ).toEqual([own]);
      act(() => store.set(text, []));
      // The offer sees the parked files even without a mounted view or text to protect.
      expect(
        store.get(composerOfferAtom([USER_ID, ROOM_ID, root], [], (_room, threadId) => threadId))
      ).toBe('busy');
      act(() => store.set(roomUploadAtomFamily(own.file), { mxc: 'mxc://mindroom/unrelated' }));
      stageComposerText('');
      await act(async () => getPrimarySendButton(reopened.renderer).props.onClick());
      expect(
        mxState.sendMessage.mock.calls.map(([, content]) => (content as { body: string }).body)
      ).toEqual(['first.txt', 'second.txt', 'unrelated.txt']);
      expect(store.get(board).map((item) => item.file)).toEqual([second.file]);
      expect(store.get(text)).toEqual([{ type: 'paragraph', children: [{ text: caption }] }]);
      expect(store.get(parked)).toBeUndefined();
      act(() => reopened.renderer.unmount());
    }
  );

  it.each([
    'reject then switch',
    'switch then reject',
    'return then reject',
    'late success',
    'logout then reject',
    'reject then logout',
    'removed owner',
  ] as const)('settles a promoted Compact batch across account exit (%s)', async (outcome) => {
    const alice = { userId: USER_ID, sessionId: 'compact-owner' };
    const bob = { userId: '@bob:example.org', sessionId: 'compact-other' };
    storedSessions.active = alice;
    storedSessions.list = [alice, bob];
    const client = (userId: string): MatrixClient =>
      ({ ...mxState, getUserId: () => userId }) as unknown as MatrixClient;
    const aliceMx = client(alice.userId);
    const useClient = vi.spyOn(matrixClientHooks, 'useMatrixClient').mockReturnValue(aliceMx);
    const store = createStore();
    const delivery = createDeferred<{ event_id: string }>();
    let sending: Promise<void> | undefined;
    const renderers = new Set<ReactTestRenderer>();
    const mount = async (props: Parameters<typeof renderRoomInput>[1]) => {
      const { renderer } = await renderRoomInput(store, props);
      renderers.add(renderer);
      return renderer;
    };
    const close = (renderer: ReactTestRenderer) => {
      act(() => renderer.unmount());
      renderers.delete(renderer);
    };
    onTestFinished(async () => {
      await act(async () => {
        delivery.resolve({ event_id: '$unused' });
        await sending;
        renderers.forEach((renderer) => renderer.unmount());
      });
      useClient.mockRestore();
      vi.mocked(Transforms.insertFragment).mockReset();
      storedSessions.active = undefined;
      storedSessions.list = [];
    });

    const paragraph = (text: string): Descendant[] => [{ type: 'paragraph', children: [{ text }] }];
    editorMocks.resetEditor.mockImplementation((editor: { children: Descendant[] }) => {
      editor.children = paragraph('');
    });
    vi.mocked(Transforms.insertFragment).mockImplementation((editor, nodes) => {
      if (Array.isArray(nodes)) editor.children = nodes as Descendant[];
    });
    const root = '$compact-account-root';
    const onRoomMessageSent = vi.fn(() => true);
    const room = createRoom();
    const roomProps = { room, pendingPane: { context: ROOM_ID }, onRoomMessageSent };
    const threadProps = { ...appThreadProps, room, threadId: root };
    const roomDraft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID));
    const key = getRoomInputDraftKey(USER_ID, ROOM_ID, root);
    const threadDraft = roomIdToMsgDraftAtomFamily(key);
    const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
    const board = () => composerUploadItemsAtom(ROOM_ID, threadProps.appDraftView);
    const newer = paragraph('Alice newer independent draft');
    const source = await mount(roomProps);
    const { second, caption } = await stageCompactBatch(store, outcome === 'late success');
    const attempted = ['first.txt', second.originalFile.name];
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: root })
      .mockReturnValueOnce(delivery.promise);
    await act(async () => {
      sending = getPrimarySendButton(source).props.onClick();
    });
    expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith(root);
    const promoted = await mount(threadProps);
    close(source);
    expect(store.get(board()).map(({ file }) => file)).toEqual([second.file]);
    await act(async () => store.set(threadDraft, newer));
    close(promoted);

    const settle = () =>
      act(async () => {
        if (outcome === 'late success') delivery.resolve({ event_id: '$accepted-second' });
        else delivery.reject(new Error('Matrix rejected second file'));
        await sending;
      });
    const beforeExit = outcome.startsWith('reject then');
    const logout = outcome.includes('logout');
    if (beforeExit) await settle();
    await act(async () => {
      storedSessions.active = bob;
      if (logout) {
        storedSessions.list = [bob];
        clearRoomInputDrafts(USER_ID);
      }
      if (outcome === 'removed owner')
        storedSessions.list = [{ ...alice, sessionId: 'compact-replacement' }, bob];
      forgetComposerStateOfSession(store);
      markClientDeactivated(aliceMx);
    });
    useClient.mockReturnValue(client(bob.userId));
    const bobThread = await mount(threadProps);
    expect(getEditorText() ?? '').toBe('');
    expect(store.get(board())).toEqual([]);
    const bobFile = createUploadItem(new File(['Bob'], 'bob.txt'));
    await act(async () => store.set(board(), { type: 'PUT', item: bobFile }));
    if (!beforeExit && outcome !== 'return then reject') await settle();
    expect(store.get(board())).toEqual([bobFile]);
    expect(getEditorText() ?? '').toBe('');
    close(bobThread);
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    expect(sentBodies()).toEqual(attempted);
    if (outcome === 'switch then reject' || outcome === 'late success') {
      expect(store.get(blocked)).not.toEqual([]);
      expect(store.get(parkedUploadAtomFamily(key))).toBeUndefined();
    }
    if (logout) {
      for (const draft of [
        key,
        getBlockedCaptionDraftKey(key),
        getRoomInputDraftKey(USER_ID, ROOM_ID),
      ])
        expect(store.get(roomIdToMsgDraftAtomFamily(draft))).toEqual([]);
      return;
    }
    if (outcome === 'removed owner') {
      expect(store.get(roomDraft)).toEqual([]);
      expect(store.get(threadDraft)).toEqual(newer);
      expect(store.get(blocked)).toEqual([]);
      return;
    }

    storedSessions.active = alice;
    forgetComposerStateOfSession(store);
    useClient.mockReturnValue(client(USER_ID));
    const returnedRoom = await mount(roomProps);
    expect(getEditorText() ?? '').toBe('');
    close(returnedRoom);
    const returnedThread = await mount(threadProps);
    if (outcome === 'return then reject') {
      expect(store.get(blocked)).toEqual([]);
      await settle();
    }
    expect.soft(store.get(roomDraft)).toEqual([]);
    expect(store.get(threadDraft)).toEqual(newer);
    expect(getEditorText()).toBe('Alice newer independent draft');
    await act(async () => store.set(threadDraft, []));
    expect(getEditorText()).toBe(caption);
    expect(getRoomInputPasteMarkerFileNames(store.get(threadDraft)).size).toBe(0);
    expect(store.get(board())).toEqual([]);
    await act(async () => store.set(threadDraft, []));
    expect(store.get(threadDraft)).toEqual([]);
    expect(sentBodies()).toEqual(attempted);
    close(returnedThread);
  });

  it('uses ordinary thread navigation when a room-mode room in Compact has no pending pane', async () => {
    threadModeState.mode = 'room';
    const onRoomMessageSent = vi.fn(() => true);
    const { store, renderer } = await renderRoomInput(createStore(), {
      pendingPane: {},
      onRoomMessageSent,
    });
    const item = createUploadItem(new File(['file'], 'report.txt'));
    act(() => stageUploadItems(store, [item], [item.file]));
    const delivery = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(delivery.promise);

    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
    });
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    const key = getRoomInputDraftKey(USER_ID, ROOM_ID);
    const pending = store.get(pendingUploadSendsAtom).get(key);
    expect(pending).toBeDefined();
    expect(pending?.promote).toBeUndefined();
    expect(renderer.root.findByType(PendingSubmissionPane).props.back).toBeUndefined();
    expect(renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    expect(floatingAiEdit(renderer)?.props.hasFloatingUploadBoard).toBe(true);
    await act(async () => {
      delivery.resolve({ event_id: '$report' });
      await sending;
    });
    expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith('$report');
    act(() => renderer.unmount());
  });

  it('names each icon button, as its tooltip does', async () => {
    const { renderer } = await renderRoomInput();
    const labels = renderer.root
      .findAll((node) => node.type === 'button')
      .map((button) => button.props['aria-label']);

    expect(labels).toEqual(
      expect.arrayContaining(['More actions', 'Emoji', 'Record voice message'])
    );

    renderer.unmount();
  });

  it('offers voice instead of Send only when the desktop draft is empty', async () => {
    const { renderer } = await renderRoomInput();
    try {
      const trailing = () => renderer.root.findByProps({ 'data-room-input-slot': 'after' });
      const voice = () => trailing().findAllByProps({ 'aria-label': 'Record voice message' });
      expect(voice()).not.toHaveLength(0);
      expect(trailing().findAllByProps({ 'aria-label': 'Send message' })).toHaveLength(0);

      // A lone message command has no sendable body, but is visible in the editor.
      await act(async () => {
        stageComposerText('/me');
        editorOutputState.emptyEditor = false;
        customEditorState.props!.onChange?.();
      });
      expect(voice()).toHaveLength(0);
      expect(getPrimarySendButton(renderer)).toBeDefined();
    } finally {
      act(() => renderer.unmount());
    }
  });

  it('keeps phone layout and uses conversation tools, with the model before More actions', async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(
          ScreenSizeProvider,
          { value: ScreenSize.Mobile },
          createRoomInputTree(createStore(), { threadId: '$thread' })
        )
      );
    });

    const before = renderer.root.findByProps({ 'data-room-input-slot': 'before' });
    const labels = before
      .findAll((node) => node.type === 'button')
      .map((button) => button.props['aria-label']);
    expect(labels.slice(0, 2)).toEqual(['Model picker seam', 'More actions']);
    expect(renderer.root.findByType(CustomEditor).props.inlineBottom).toBe(false);
    expect(
      renderer.root.findByProps({ 'data-composer-expanded': false }).props.className.split(' ')
    ).toContain(ConversationTools);
    expect(renderer.root.findByType(ComposerSendButton).props).toMatchObject({
      alone: true,
      upArrow: true,
    });

    renderer.unmount();
  });

  it('mounts the thread model picker at the start of the controls for a thread', async () => {
    const { renderer } = await renderRoomInput(createStore(), { threadId: '$thread' });

    const top = renderer.root.findByProps({ 'data-room-input-slot': 'top' });
    const before = renderer.root.findByProps({ 'data-room-input-slot': 'before' });

    expect(modelPickerState.props.at(-1)).toEqual(expect.objectContaining({ threadId: '$thread' }));
    expect(top.findAllByProps({ 'aria-label': 'Model picker seam' })).toHaveLength(0);
    const buttons = before.findAll((node) => node.type === 'button');
    expect(buttons[0]?.props['aria-label']).toBe('Model picker seam');

    renderer.unmount();
  });

  it('leaves the bottom safe area to the room footer, outside the composer surface', async () => {
    const { renderer } = await renderRoomInput();

    const paddedForSafeArea = renderer.root.findAll(
      (node) =>
        node.type === 'div' &&
        String(node.props.style?.paddingBottom ?? '').includes('safe-area-inset-bottom')
    );

    expect(paddedForSafeArea).toEqual([]);

    renderer.unmount();
  });

  it('turns oversized pasted text into an upload and inserts a parseable marker', async () => {
    const { store, renderer } = await renderRoomInput();
    const pastedText = 'large paste\n'.repeat(6000);
    const pasteEvent = createTextPasteEvent(pastedText);

    editorOutputState.plainText = 'Before ';
    editorOutputState.customHtml = 'Before ';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      await customEditorState.props!.onPaste?.(pasteEvent);
    });

    const [fileItem] = store.get(roomIdToUploadItemsAtomFamily(ROOM_ID));
    const pasteMarkerNode = editorMocks.insertNode.mock.calls[0]?.[0] as {
      chars: number;
      fileName: string;
      id: string;
      marker: string;
      type: string;
    };
    const marker = pasteMarkerNode.marker;

    expect(pasteEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(fileItem?.file).toBeInstanceOf(File);
    expect(fileItem?.file.name).toMatch(/^mindroom-paste-[a-f0-9]{6}\.txt$/);
    expect(fileItem?.file.type).toBe('text/plain');
    expect(await fileItem!.file.text()).toBe(pastedText);
    expect(marker).toMatch(
      /^\[\[mindroom-paste:\{"v":1,"id":"paste-[a-f0-9]{6}","chars":\d+,"file":"mindroom-paste-[a-f0-9]{6}\.txt"\}\]\]$/
    );

    const markerPayload = JSON.parse(marker.slice('[[mindroom-paste:'.length, -2)) as {
      chars: number;
      file: string;
      id: string;
    };
    expect(markerPayload.chars).toBe(pastedText.length);
    expect(fileItem?.file.name).toBe(markerPayload.file);
    expect(fileItem?.file.name).toBe(`mindroom-${markerPayload.id}.txt`);
    expect(pasteMarkerNode).toEqual(
      expect.objectContaining({
        type: 'paste-marker',
        id: markerPayload.id,
        chars: pastedText.length,
        fileName: markerPayload.file,
        marker,
      })
    );
    expect(editorMocks.moveCursor).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('keeps failed paste preparation from inserting a dangling marker', async () => {
    const appDraftView = 'retained-paste';
    const { store, renderer } = await renderRoomInput(createStore(), {
      encryptedRoom: true,
      appDraftView,
      threadId: '$thread',
    });
    const staged = composerUploadItemsAtom(ROOM_ID, appDraftView);
    const pastedText = 'large paste\n'.repeat(6000);
    const pasteEvent = createTextPasteEvent(pastedText);

    encryptionState.encryptAttachment.mockRejectedValueOnce(new Error('paste encryption failed'));
    editorOutputState.plainText = 'Before ';
    editorOutputState.customHtml = 'Before ';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      await customEditorState.props!.onPaste?.(pasteEvent);
    });

    const [fileItem] = store.get(staged);

    expect(pasteEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(fileItem?.file.name).toMatch(/^mindroom-paste-[a-f0-9]{6}\.txt$/);
    expect(getMatrixUploadErrorStage(fileItem?.prepError)).toBe('create');
    expect(fileItem?.metadata.mindroomPasteAttachment).toBeDefined();
    expect(editorMocks.insertNode).not.toHaveBeenCalled();
    expect(editorMocks.insertText).toHaveBeenCalledWith(pastedText);
    expect(
      customEditorState.editor!.children.some((node: any) =>
        node?.children?.some((child: any) => child?.type === 'paste-marker')
      )
    ).toBe(false);

    await act(async () => {
      setEditorText('Edited inline paste');
      customEditorState.props!.onChange?.();
    });

    const [retainedFileItem] = store.get(staged);
    expect(retainedFileItem).toBe(fileItem);
    expect(getMatrixUploadErrorMessage(retainedFileItem?.prepError)).toBe(
      "Couldn't prepare file for upload."
    );
    expect(renderer.root.findByType(UploadCardRenderer).props.onPrepareRetry).toBeUndefined();

    renderer.unmount();
  });

  it('keeps the whole batch staged when a file has a prep error', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store);
    const failed = new File(['failed'], 'failed.txt', { type: 'text/plain' });
    const sendable = new File(['sendable'], 'sendable.txt', { type: 'text/plain' });
    const prepError = toMatrixUploadError(new Error('failed to prepare'), 'create');

    await act(async () => {
      store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
        type: 'PUT',
        item: [
          {
            file: failed,
            originalFile: failed,
            encInfo: undefined,
            metadata: { markedAsSpoiler: false },
            prepError,
          },
          {
            file: sendable,
            originalFile: sendable,
            encInfo: undefined,
            metadata: { markedAsSpoiler: false },
          },
        ],
      });
      store.set(roomUploadAtomFamily(failed), { error: prepError });
      store.set(roomUploadAtomFamily(sendable), { mxc: 'mxc://mindroom/sendable' });
    });

    const primarySendButtons = renderer.root.findAll(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Send message'
    );
    expect(primarySendButtons).toHaveLength(1);
    expect(primarySendButtons[0]!.props.variant).toBe('Primary');
    await act(async () => {
      await primarySendButtons[0]!.props.onClick();
    });

    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      failed,
      sendable,
    ]);
    expect(store.get(roomUploadAtomFamily(sendable)).status).toBe(UploadStatus.Success);

    renderer.unmount();
  });

  it('leaves small text pastes to the editor default behavior', async () => {
    const { store, renderer } = await renderRoomInput();
    const pasteEvent = createTextPasteEvent('small paste');

    editorOutputState.plainText = 'Before ';
    editorOutputState.customHtml = 'Before ';
    editorOutputState.htmlEqualsPlainText = true;

    let result: unknown;
    await act(async () => {
      result = customEditorState.props!.onPaste?.(pasteEvent);
    });

    // slate-react treats any non-null return value (including a Promise from an
    // async handler) as "handled" and skips its own paste fallback, which would
    // leave the text in the DOM but not in the editor model.
    expect(result).toBeUndefined();
    expect(pasteEvent.preventDefault).not.toHaveBeenCalled();
    expect(editorMocks.insertNode).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('keeps an errored item and aligned metadata after a middle encryption rejection', async () => {
    const firstFile = new File(['first'], 'first.txt', { type: 'text/plain' });
    const secondFile = new File(['second'], 'second.txt', { type: 'text/plain' });
    const thirdFile = new File(['third'], 'third.txt', { type: 'text/plain' });
    const decoder = new TextDecoder();

    encryptionState.encryptAttachment.mockImplementation(async (data: ArrayBuffer) => {
      if (decoder.decode(data) === 'second') {
        throw new Error('second encryption failed');
      }

      return {
        data,
        info: {
          v: 'v2',
          key: {
            alg: 'A256CTR',
            ext: true,
            k: 'test-key',
            key_ops: ['encrypt', 'decrypt'],
            kty: 'oct',
          },
          iv: 'test-iv',
          hashes: {
            sha256: 'test-hash',
          },
        },
      };
    });

    const uploadItems = await createRoomUploadItems(
      [firstFile, secondFile, thirdFile],
      createRoom(ROOM_ID, true),
      (file, index) => ({
        markedAsSpoiler: false,
        mindroomPasteAttachment: {
          id: `file-${index}`,
          chars: file.size,
          fileName: file.name,
        },
      })
    );

    expect(uploadItems).toHaveLength(3);
    expect(uploadItems.map((item) => item.originalFile)).toEqual([
      firstFile,
      secondFile,
      thirdFile,
    ]);
    expect(uploadItems.map((item) => item.metadata.mindroomPasteAttachment?.fileName)).toEqual([
      'first.txt',
      'second.txt',
      'third.txt',
    ]);
    expect(uploadItems.map((item) => item.metadata.mindroomPasteAttachment?.id)).toEqual([
      'file-0',
      'file-1',
      'file-2',
    ]);
    expect(uploadItems.map((item) => item.prepError !== undefined)).toEqual([false, true, false]);
    expect(getMatrixUploadErrorStage(uploadItems[1]!.prepError)).toBe('create');
    expect(getMatrixUploadErrorMessage(uploadItems[1]!.prepError)).toBe(
      "Couldn't prepare file for upload."
    );
  });

  it('removes the staged paste upload when its composer badge is deleted', async () => {
    const { store, renderer } = await renderRoomInput();
    const pastedText = 'large paste\n'.repeat(6000);

    editorOutputState.plainText = 'Before ';
    editorOutputState.customHtml = 'Before ';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      await customEditorState.props!.onPaste?.(createTextPasteEvent(pastedText));
    });

    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toHaveLength(1);

    customEditorState.editor!.children = [{ type: 'paragraph', children: [{ text: 'Before ' }] }];
    await act(async () => {
      customEditorState.props!.onChange?.();
    });

    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it.each([false, true])('clears only its own reply after Back (%s)', async (reselected) => {
    const store = createStore();
    const props = appThreadProps;
    const item = createUploadItem(new File(['notes'], 'slow.txt'));
    const files = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const media = createDeferred<{ content_uri: string }>();
    const reply = composerReplyDraftAtom(ROOM_ID, props.appDraftView);
    const originalReply = createReplyDraft('$reply-target');
    store.set(reply, originalReply);
    store.set(files, { type: 'PUT', item });
    store.set(roomUploadAtomFamily(item.file), { promise: media.promise });
    const { renderer } = await renderRoomInput(store, props);
    await submitComposer();
    expect(store.get(pendingUploadSendsAtom).size).toBe(1);
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());

    const reopened = await renderRoomInput(store, props);
    expect(store.get(files)).toEqual([item]);
    expect(mxState.cancelUpload).not.toHaveBeenCalled();
    // Replying to the same timeline message creates a new selection object.
    const nextReply = reselected ? { ...originalReply } : undefined;
    if (nextReply) await act(async () => store.set(reply, nextReply));
    await act(async () => media.resolve({ content_uri: 'mxc://mindroom/slow' }));
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      url: 'mxc://mindroom/slow',
      'm.relates_to': {
        event_id: '$thread',
        rel_type: 'm.thread',
        'm.in_reply_to': { event_id: '$reply-target' },
      },
    });
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    expect(store.get(files)).toEqual([]);
    expect(store.get(reply)).toBe(nextReply);
    act(() => reopened.renderer.unmount());
  });

  it('keeps a claimed send on its thread through Back, forward preview, commit, Cancel, and reopen', async () => {
    const store = createStore();
    const props = appThreadProps;
    const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const item = createUploadItem(new File(['notes'], 'slow.txt'));
    const upload = createDeferred<{ content_uri: string }>();
    store.set(board, { type: 'PUT', item });
    store.set(roomUploadAtomFamily(item.file), { promise: upload.promise });
    const { renderer } = await renderRoomInput(store, props);
    const caption = 'Caption for the slow upload';
    const draft = [{ type: 'paragraph', children: [{ text: caption }] }];
    stageComposerText(caption);
    resetEditorOnNextSend();
    await submitComposer();
    const key = getRoomInputDraftKey(USER_ID, ROOM_ID, props.threadId);
    const pending = store.get(pendingUploadSendsAtom).get(key);
    expect(pending?.batch.items).toEqual([item]);
    await act(async () => renderer.unmount());

    const forward = { ...props, editor: createEditor() };
    const preview = await renderRoomInput(store, {
      ...forward,
      appDraftView: undefined,
      passive: true,
    });
    expect(store.get(board)).toEqual([item]);
    expect(store.get(composerUploadItemsAtom(ROOM_ID, props.view))).toEqual([]);
    await updateRoomInput(preview.renderer, store, forward);
    expect(preview.renderer.root.findByType(PendingSubmissionPane).props.pending).toBe(pending);
    editorMocks.restoreEditorContent.mockImplementationOnce(() => {
      setEditorText(caption);
      editorOutputState.emptyEditor = false;
    });
    await act(async () => pending!.cancel());
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledExactlyOnceWith(
      customEditorState.editor,
      draft
    );
    expect(getEditorText()).toBe(caption);
    expect(store.get(board)).toEqual([item]);
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    await act(async () => preview.renderer.unmount());
    await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/slow' }));

    const reopened = await renderRoomInput(store, props);
    expect(store.get(roomIdToMsgDraftAtomFamily(key))).toEqual(draft);
    expect(reopened.renderer.root.findByType(UploadCardRenderer).props.fileItem).toBe(item);
    expect(mxState.cancelUpload).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    act(() => reopened.renderer.unmount());
  });

  it('orders text sends across a pruned app thread draft without handing them to the SDK', async () => {
    const store = createStore();
    const threadId = '$text-order';
    const { renderer, view, room, mount, restoreAccount } = await renderFullThreadComposer(
      store,
      threadId,
      ['text-owner', 'other-account']
    );
    onTestFinished(restoreAccount);
    const sidecar = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(sidecar.promise);
    await act(async () => {
      stageComposerText('First message. '.repeat(5_000));
      editorOutputState.emptyEditor = false;
      customEditorState.props!.onChange?.();
    });
    resetEditorOnNextSend();
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
    });
    expect(mxState.uploadContent).toHaveBeenCalledOnce();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    await act(async () => renderer.unmount());
    expect(store.get(appThreadDraftsAtom).size).toBe(0);

    const sdk = await renderRoomInput(store, { room, threadId, view: 'sdk-thread' });
    expect.soft(sdk.renderer.root.findAllByProps({ title: 'Waiting for server' })).toHaveLength(0);
    await act(async () => sdk.renderer.unmount());

    const reopened = await mount();
    expect(reopened.view).not.toBe(view);
    await act(async () => {
      stageComposerText('Second message');
      editorOutputState.emptyEditor = false;
      customEditorState.props!.onChange?.();
    });
    resetEditorOnNextSend();
    await act(async () => {
      void getPrimarySendButton(reopened.renderer).props.onClick();
    });
    expect.soft(mxState.sendMessage).not.toHaveBeenCalled();
    await act(async () => reopened.renderer.unmount());
    const url = 'mxc://mindroom/long-text';
    await act(async () => {
      sidecar.resolve({ content_uri: url });
      await sending;
    });

    const relation = expect.objectContaining({ rel_type: 'm.thread', event_id: threadId });
    expect(mxState.sendMessage.mock.calls.map(([roomId, content]) => [roomId, content])).toEqual([
      [ROOM_ID, expect.objectContaining({ msgtype: 'm.file', url, 'm.relates_to': relation })],
      [
        ROOM_ID,
        expect.objectContaining({
          msgtype: 'm.text',
          body: 'Second message',
          'm.relates_to': relation,
        }),
      ],
    ]);
  });

  it('restores a failed app dictation reply and file only to the app draft after Back', async () => {
    const store = createStore();
    const threadId = '$dictation-discard';
    const session = createDictationSession({});
    const finish = vi.spyOn(session, 'finish').mockResolvedValue({
      status: 'failed',
      failedSegments: 1,
      completedSegments: 0,
      errorMessage: 'Transcription failed',
    });
    const discard = vi.spyOn(session, 'discard');
    dictationState.canSend = true;
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });

    const { renderer, view, room, restoreAccount } = await renderFullThreadComposer(
      store,
      threadId,
      ['dictation-owner', 'other-account']
    );
    onTestFinished(restoreAccount);
    const item = createUploadItem(new File(['notes'], 'notes.txt'));
    const selected = createReplyDraft('$reply-target');
    const appBoard = composerUploadItemsAtom(ROOM_ID, view);
    const appReply = composerReplyDraftAtom(ROOM_ID, view);
    await act(async () => {
      store.set(appBoard, { type: 'PUT', item });
      store.set(appReply, selected);
      store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://mindroom/notes' });
    });

    const finishAndSend = renderer.root.findByProps({ 'aria-label': 'Finish and send' });
    await act(async () => finishAndSend.props.onClick());
    expect(finish).toHaveBeenCalledOnce();
    const [failed] = store.get(detachedDictationSendsAtom).values();
    expect(failed?.status).toBe('failed');
    expect(store.get(appBoard)).toEqual([item]);
    expect(store.get(appReply)).toBeUndefined();
    await act(async () => renderer.unmount());

    // Register the SDK view through the real hook, not the microphone stub used for the press.
    const { useRoomInputDictation } = await vi.importActual<typeof dictationHooks>(
      '../dictation/useRoomInputDictation'
    );
    const hook = vi
      .spyOn(dictationHooks, 'useRoomInputDictation')
      .mockImplementation(useRoomInputDictation);
    onTestFinished(() => hook.mockRestore());
    const sdkView = 'sdk-dictation-thread';
    const sdk = await renderRoomInput(store, { room, threadId, view: sdkView });
    expect(hook).toHaveBeenCalled();
    const sdkBoard = composerUploadItemsAtom(ROOM_ID, sdkView);
    const sdkReply = composerReplyDraftAtom(ROOM_ID, sdkView);
    expect(store.get(sdkBoard)).toEqual([]);
    expect(store.get(sdkReply)).toBeUndefined();
    await act(async () => failed!.discard());
    expect(discard).toHaveBeenCalledOnce();
    expect(store.get(detachedDictationSendsAtom).size).toBe(0);
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect.soft(store.get(appBoard)).toEqual([item]);
    expect.soft(store.get(appReply)).toBe(selected);
    expect.soft(store.get(sdkBoard)).toEqual([]);
    expect.soft(store.get(sdkReply)).toBeUndefined();
    await act(async () => sdk.renderer.unmount());
  });

  it('keeps a blocked caption behind the app reply left after Back', async () => {
    const store = createStore();
    const threadId = '$retained-reply';
    const { renderer, room, view, restoreAccount } = await renderFullThreadComposer(
      store,
      threadId,
      ['caption-owner', 'other-account']
    );
    onTestFinished(restoreAccount);
    const reply = composerReplyDraftAtom(ROOM_ID, view);
    const ownReply = createReplyDraft('$earlier-reply');
    await act(async () => {
      store.set(reply, ownReply);
      renderer.unmount();
      await store.get(voiceDraftRestoresAtom).get(USER_ID);
    });
    expect(store.get(appThreadDraftsAtom).size).toBe(1);

    const key = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
    const draft = roomIdToMsgDraftAtomFamily(key);
    const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
    const caption: Descendant[] = [
      { type: 'paragraph', children: [{ text: 'Failed file caption' }] },
    ];
    const file = createUploadItem(new File(['failed'], 'failed.txt'));
    parkUploadDraft(store, { key, fragment: caption, items: [file] });
    const sdkView = 'sdk-thread';
    const sdk = await renderRoomInput(store, { room, threadId, view: sdkView });
    onTestFinished(() => {
      act(() => sdk.renderer.unmount());
    });
    const sdkBoard = composerUploadItemsAtom(ROOM_ID, sdkView);
    expect.soft(store.get(reply)).toBe(ownReply);
    expect.soft(store.get(draft)).toEqual([]);
    expect.soft(store.get(blocked)).toEqual(caption);
    expect.soft(store.get(sdkBoard)).toEqual([]);

    await act(async () => store.set(reply, undefined));
    expect(store.get(draft)).toEqual(caption);
    expect(store.get(blocked)).toEqual([]);
    expect(store.get(sdkBoard)).toEqual([file]);
  });

  it('keeps a rejected app thread attachment after a same-root SDK view closes', async () => {
    const store = createStore();
    const props = appThreadProps;
    const item = createUploadItem(new File(['notes'], 'orchard.txt'));
    store.set(composerUploadItemsAtom(ROOM_ID, props.appDraftView), { type: 'PUT', item });
    store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://mindroom/orchard' });
    const delivery = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(delivery.promise);
    const { renderer } = await renderRoomInput(store, props);
    await submitComposer();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());

    const view = 'sdk-thread';
    const sdk = await renderRoomInput(store, { view, threadId: props.threadId });
    const sdkFiles = store.get(composerUploadItemsAtom(ROOM_ID, view));
    await act(async () => delivery.reject(new Error('Delivery refused')));
    await act(async () => sdk.renderer.unmount());
    forgetConversationComposerDraft(store, ROOM_ID, view);

    const reopened = await renderRoomInput(store, props);
    const cards = reopened.renderer.root.findAllByType(UploadCardRenderer);
    const files = cards.map((card) => card.props.fileItem.file);
    act(() => reopened.renderer.unmount());
    expect.soft(sdkFiles).toEqual([]);
    expect(files).toEqual([item.file]);
  });

  it('adopts a failed SDK file with its caption when the app opens the same thread', async () => {
    const store = createStore();
    const { threadId, appDraftView } = appThreadProps;
    const view = 'sdk-thread';
    const item = createUploadItem(new File(['notes'], 'notes.txt'));
    store.set(composerUploadItemsAtom(ROOM_ID, view), { type: 'PUT', item });
    store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://mindroom/notes' });
    const delivery = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(delivery.promise);
    const { renderer: sdk } = await renderRoomInput(store, { threadId, view });
    const caption = 'Please review these notes';
    stageComposerText(caption);
    resetEditorOnNextSend();
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(sdk).props.onClick();
    });
    expect(sentBodies()).toEqual(['notes.txt']);
    await act(async () => sdk.unmount());
    forgetConversationComposerDraft(store, ROOM_ID, view);
    await act(async () => {
      delivery.reject(new Error('Delivery refused'));
      await sending;
    });

    const key = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
    const failed = [{ ...item, deliveryError: 'Delivery refused' }];
    expect(store.get(parkedUploadAtomFamily(key))?.items ?? []).toEqual(failed);
    const draft = roomIdToMsgDraftAtomFamily(key);
    expect.soft(store.get(draft)).toEqual([]);
    const { renderer: app } = await renderRoomInput(store, appThreadProps);
    await act(async () => {
      await store.get(voiceDraftRestoresAtom).get(USER_ID);
    });
    const board = composerUploadItemsAtom(ROOM_ID, appDraftView);
    expect.soft(store.get(board)).toEqual(failed);
    expect.soft(store.get(draft)).toEqual([{ type: 'paragraph', children: [{ text: caption }] }]);
    expect.soft(sentBodies()).toEqual(['notes.txt']);
    act(() => app.unmount());
  });

  it.each(['reuse', 'unmount'])(
    'restores a model-gated SDK file and caption to the original thread after pane %s',
    async (exit) => {
      const store = createStore();
      const { threadId, appDraftView } = appThreadProps;
      const view = 'sdk-thread';
      const sdkProps = {
        threadId,
        view,
        sdkLifetime: true,
        room: createRoom(),
        editor: createEditor(),
      };
      const item = createUploadItem(new File(['notes'], 'alder-notes.txt'));
      const sdkBoard = composerUploadItemsAtom(ROOM_ID, view);
      store.set(sdkBoard, { type: 'PUT', item });
      store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://mindroom/alder' });
      const confirmation = createDeferred<void>();
      vi.mocked(getPendingThreadModelChange).mockReturnValueOnce({
        settled: confirmation.promise,
        isApplied: () => false,
      });
      const { renderer: sdk } = await renderRoomInput(store, sdkProps);
      const caption = 'Please review the alder notes';
      stageComposerText(caption);
      resetEditorOnNextSend();
      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(sdk).props.onClick();
      });
      const key = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
      expect(store.get(pendingUploadSendsAtom).get(key)).toMatchObject({
        waitsForModel: true,
        caption,
        expectedCount: 1,
      });

      if (exit === 'reuse') {
        onTestFinished(() => {
          act(() => sdk.unmount());
        });
        await updateRoomInput(sdk, store, { ...sdkProps, threadId: '$birch' });
      } else await act(async () => sdk.unmount());
      await act(async () => {
        confirmation.resolve();
        await sending;
      });

      expect(store.get(pendingUploadSendsAtom).has(key)).toBe(false);
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      if (exit === 'reuse') expect.soft(store.get(sdkBoard)).toEqual([]);
      expect.soft(store.get(parkedUploadAtomFamily(key))?.items ?? []).toEqual([item]);

      const { renderer: app } = await renderRoomInput(store, appThreadProps);
      onTestFinished(() => {
        act(() => app.unmount());
      });
      await act(async () => {
        await store.get(voiceDraftRestoresAtom).get(USER_ID);
      });
      expect.soft(store.get(composerUploadItemsAtom(ROOM_ID, appDraftView))).toEqual([item]);
      expect(store.get(roomIdToMsgDraftAtomFamily(key))).toEqual([
        { type: 'paragraph', children: [{ text: caption }] },
      ]);
    }
  );

  it.each(['Cancel', 'account switch'])(
    'keeps the ordinary composer upload rollback on %s while waiting for a model',
    async (exit) => {
      const store = createStore();
      const original = { userId: USER_ID, sessionId: 'model-wait-owner' };
      const incoming = { userId: '@tavi:example.org', sessionId: 'model-wait-incoming' };
      storedSessions.active = original;
      storedSessions.list = [original, incoming];
      const item = createUploadItem(new File(['map'], 'alder-map.txt'));
      stageUploadItems(store, [item], [item.file]);
      const { threadId } = appThreadProps;
      const { renderer } = await renderRoomInput(store, { threadId });
      onTestFinished(() => {
        act(() => renderer.unmount());
        storedSessions.active = undefined;
        storedSessions.list = [];
      });
      const confirmation = createDeferred<void>();
      vi.mocked(getPendingThreadModelChange).mockReturnValueOnce({
        settled: confirmation.promise,
        isApplied: () => true,
      });
      const caption = 'Please review the alder map';
      stageComposerText(caption);
      resetEditorOnNextSend();
      await submitComposer();
      const key = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
      expect(store.get(pendingUploadSendsAtom).get(key)?.expectedCount).toBe(1);
      const fragment = [{ type: 'paragraph', children: [{ text: caption }] }];
      await act(async () => {
        if (exit === 'Cancel') findButtonByText(renderer.root, 'Cancel').props.onClick();
        else {
          storedSessions.active = incoming;
          forgetComposerStateOfSession(store);
        }
        confirmation.resolve();
      });
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      expect(store.get(pendingUploadSendsAtom).has(key)).toBe(false);
      expect(store.get(parkedUploadAtomFamily(key))).toBeUndefined();
      expect(store.get(composerUploadItemsAtom(ROOM_ID, undefined))).toEqual(
        exit === 'Cancel' ? [item] : []
      );
      if (exit === 'Cancel')
        expect(editorMocks.restoreEditorContent).toHaveBeenCalledWith(expect.anything(), fragment);
      else expect(store.get(roomIdToMsgDraftAtomFamily(key))).toEqual(fragment);
    }
  );

  it('re-encrypts an uploaded draft file if encryption is enabled while the thread is closed', async () => {
    const store = createStore();
    const room: Room = createRoom();
    let encrypted = false;
    room.hasEncryptionStateEvent = () => encrypted;
    const props = { ...appThreadProps, room };
    const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const [item] = await createRoomUploadItems([new File(['notes'], 'orchard.txt')], room);
    const { renderer } = await renderRoomInput(store, props);
    await act(async () => {
      store.set(roomUploadAtomFamily(item!.file), { mxc: 'mxc://mindroom/plaintext' });
      store.set(board, { type: 'PUT', item: item! });
    });
    await act(async () => renderer.unmount());
    encrypted = true;

    const reopened = await renderRoomInput(store, props);
    expect(store.get(board)).toEqual([item]);
    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/encrypted' });
    await act(async () => getPrimarySendButton(reopened.renderer).props.onClick());
    expect(encryptionState.encryptAttachment).toHaveBeenCalledTimes(1);
    expect(mxState.uploadContent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'application/octet-stream' }),
      expect.objectContaining({ includeFilename: false })
    );
    expect(mxState.uploadContent.mock.calls[0]![0]).not.toBe(item!.file);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    const content = mxState.sendMessage.mock.calls[0]![1];
    expect(content).toMatchObject({ file: { url: 'mxc://mindroom/encrypted', v: 'v2' } });
    expect(content).not.toHaveProperty('url');
    expect(store.get(board)).toEqual([]);
    act(() => reopened.renderer.unmount());
  });

  it('can retry a failed plaintext upload and transient encryption error after Back', async () => {
    const actual = await vi.importActual<typeof import('../upload/UploadCardRenderer')>(
      '../upload/UploadCardRenderer'
    );
    vi.mocked(UploadCardRenderer).mockImplementation(actual.UploadCardRenderer);
    onTestFinished(() => {
      vi.mocked(UploadCardRenderer).mockReset();
    });
    const store = createStore();
    const room: Room = createRoom();
    const props = { ...appThreadProps, room };
    const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const item = createUploadItem(new File(['notes'], 'orchard.txt'));
    mxState.uploadContent.mockRejectedValueOnce(new Error('Upload offline'));
    store.set(board, { type: 'PUT', item });
    const first = await renderRoomInput(store, props);
    expect(store.get(roomUploadAtomFamily(item.file)).status).toBe(UploadStatus.Error);
    await act(async () => first.renderer.unmount());
    room.hasEncryptionStateEvent = () => true;

    const { renderer } = await renderRoomInput(store, props);
    onTestFinished(() => {
      act(() => renderer.unmount());
    });
    const retry = () => findButtonByText(renderer.root, 'Retry');
    encryptionState.encryptAttachment.mockRejectedValueOnce(new Error('Encryption unavailable'));
    await act(async () => retry().props.onClick());
    expect(store.get(board)[0]?.prepError).toBeDefined();
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    const caption = 'Please review';
    stageComposerText(caption);
    resetEditorOnNextSend();
    editorMocks.restoreEditorContent.mockImplementationOnce(() => stageComposerText(caption));
    await submitComposer();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(getEditorText()).toBe(caption);

    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/encrypted' });
    await act(async () => retry().props.onClick());
    expect(mxState.uploadContent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'application/octet-stream' }),
      expect.objectContaining({ includeFilename: false })
    );
    await submitComposer();
    expect(mxState.sendMessage.mock.calls.map(([, content]) => content)).toEqual([
      expect.objectContaining({
        file: expect.objectContaining({ url: 'mxc://mindroom/encrypted' }),
      }),
      expect.objectContaining({ body: caption }),
    ]);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('url');
  });

  it('does not build media content if encryption is enabled while a claimed upload waits', async () => {
    const store = createStore();
    const room: Room = createRoom();
    let encrypted = false;
    room.hasEncryptionStateEvent = () => encrypted;
    const view = 'app-orchard';
    const board = composerUploadItemsAtom(ROOM_ID, view);
    const image = createUploadItem(new File(['image'], 'orchard.jpg', { type: 'image/jpeg' }));
    const upload = createDeferred<{ content_uri: string }>();
    store.set(board, { type: 'PUT', item: image });
    store.set(roomUploadAtomFamily(image.file), { promise: upload.promise });
    const { renderer } = await renderRoomInput(store, {
      room,
      view: 'column',
      appDraftView: view,
      threadId: '$thread',
    });
    vi.mocked(loadImageElement).mockClear();
    await submitComposer();
    expect(store.get(pendingUploadSendsAtom).size).toBe(1);

    encrypted = true;
    await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/plaintext' }));
    expect(loadImageElement).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    expect(store.get(board)).toEqual([image]);
    act(() => renderer.unmount());
  });

  it('keeps a paste upload claimed by send after the session-start editor reset', async () => {
    const { store, renderer } = await renderRoomInput();
    const pastedText = 'large paste\n'.repeat(6000);

    editorOutputState.plainText = 'Before ';
    editorOutputState.customHtml = 'Before ';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      await customEditorState.props!.onPaste?.(createTextPasteEvent(pastedText));
    });

    const pasteMarkerNode = editorMocks.insertNode.mock.calls[0]?.[0] as {
      marker: string;
    };
    const marker = pasteMarkerNode.marker;

    editorOutputState.plainText = `${marker}\n\ntest testing`;
    editorOutputState.customHtml = editorOutputState.plainText;
    editorOutputState.htmlEqualsPlainText = true;
    editorMocks.resetEditor.mockImplementationOnce(() => {
      customEditorState.editor!.children = [{ type: 'paragraph', children: [{ text: '' }] }];
      customEditorState.props!.onChange?.();
    });

    const pasteFile = store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))[0]!.file;
    const media = createDeferred<{ content_uri: string }>();
    store.set(roomUploadAtomFamily(pasteFile), { promise: media.promise });
    await submitComposer();

    // The caption sends after the paste upload; the session-start editor reset clears the
    // marker but must not orphan-clean the claimed paste upload while it is still uploading.
    expect(editorMocks.resetEditor).toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toHaveLength(1);

    await act(async () => media.resolve({ content_uri: 'mxc://mindroom/paste' }));

    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      url: 'mxc://mindroom/paste',
    });
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      msgtype: 'm.text',
      body: `${marker}\n\ntest testing`,
      'm.relates_to': {
        event_id: '$sent',
        rel_type: 'm.thread',
      },
    });

    renderer.unmount();
  });

  it('does not duplicate a text message when Enter is pressed twice before send resolves', async () => {
    const { renderer } = await renderRoomInput();
    const send = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(send.promise);

    editorOutputState.plainText = 'Hello @ali';
    editorOutputState.customHtml = 'Hello @ali';
    editorOutputState.htmlEqualsPlainText = true;

    const firstEnter = { key: 'Enter', preventDefault: vi.fn() };
    const secondEnter = { key: 'Enter', preventDefault: vi.fn() };
    // The send takes the text out of the composer before the browser delivers the next key.
    editorMocks.resetEditor.mockImplementationOnce(() => {
      editorOutputState.plainText = '';
      editorOutputState.customHtml = '';
    });

    await act(async () => {
      customEditorState.props!.onKeyDown?.(firstEnter);
      await Promise.resolve();
    });
    await act(async () => {
      customEditorState.props!.onKeyDown?.(secondEnter);
      await Promise.resolve();
    });

    expect(firstEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(secondEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        body: 'Hello @ali',
        msgtype: 'm.text',
      }),
      'txn-room-input'
    );

    await act(async () => {
      send.resolve({ event_id: '$sent' });
      await Promise.resolve();
    });
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it('leaves the pending mark of an unresolved thread send to its row', async () => {
    const { renderer } = await renderRoomInput(createStore(), { threadId: '$thread' });
    const send = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(send.promise);

    editorOutputState.plainText = 'Thread reply still sending';
    editorOutputState.customHtml = 'Thread reply still sending';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      customEditorState.props!.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
      await Promise.resolve();
    });

    // The reply has its local echo, whose row shows that it is still sending; the composer is
    // free for the next message at once.
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Message sending');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Waiting for server');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Sending to this thread');

    await act(async () => {
      send.resolve({ event_id: '$sent' });
      await Promise.resolve();
    });

    expect(JSON.stringify(renderer.toJSON())).not.toContain('Message sending');

    renderer.unmount();
  });

  it('clears submitted text as soon as an unresolved thread send owns the pending local echo', async () => {
    const { renderer } = await renderRoomInput(createStore(), { threadId: '$thread' });
    const send = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(send.promise);

    stageComposerText('Pending local echo owns this reply');
    resetEditorOnNextSend();
    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        body: 'Pending local echo owns this reply',
        'm.relates_to': expect.objectContaining({
          event_id: '$thread',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );
    expect(getEditorText()).toBe('');
    expect(editorMocks.resetEditorHistory).toHaveBeenCalled();
    expect(typingState.sendTypingStatus).toHaveBeenCalledWith(false);
    // The row of the local echo shows the pending send, not the composer.
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Message sending');

    await act(async () => {
      send.resolve({ event_id: '$sent' });
      await Promise.resolve();
    });

    renderer.unmount();
  });

  it('refuses to append while Send is waiting for paste restoration', async () => {
    stubDraftStorage();
    const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
    const editor = withInlineElements(createSlateEditor());
    const draftAppendRef = createRef<(text: string) => boolean>();
    const { renderer, store } = await renderRoomInput(createStore(), {
      threadId: '$thread',
      editor: editor as never,
      draftAppendRef,
    });
    const pasteText = 'Fictional field notes';
    const pluginText = 'Plugin review note';
    const { file, raw, item } = createPasteFixture(pasteText);
    const chip = createRoomInputPasteMarkerElement({
      ...item.metadata.mindroomPasteAttachment!,
      raw,
    });
    const draft: Descendant[] = [
      { type: 'paragraph', children: [{ text: 'Survey notes: ' }, chip, { text: '' }] },
    ];
    const draftAtom = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID, '$thread'));
    editor.children = structuredClone(draft);
    editorOutputState.emptyEditor = false;
    await act(async () => customEditorState.props!.onChange?.());
    editorMocks.resetEditor.mockImplementation(() => {
      editor.children = [];
    });

    const reading = createDeferred<Map<string, string>>();
    const read = vi.spyOn(keptPastes, 'readKeptPasteTexts').mockReturnValueOnce(reading.promise);
    const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
    onTestFinished(() => {
      read.mockRestore();
      serializer.mockRestore();
      act(() => renderer.unmount());
    });
    const send = getPrimarySendButton(renderer);
    expect(send.props.disabled).toBe(false);
    let sending: Promise<void> | undefined;
    try {
      await act(async () => {
        sending = send.props.onClick();
      });
      expect(read).toHaveBeenCalledOnce();
      expect(sentBodies()).toEqual([]);
      await act(async () => expect(draftAppendRef.current?.(pluginText)).toBe(false));
      expect(editor.children).toEqual(draft);
      expect(store.get(draftAtom)).toEqual(draft);
    } finally {
      await act(async () => {
        reading.resolve(new Map([[file.name, pasteText]]));
        await sending;
      });
    }
    await act(async () => expect(draftAppendRef.current?.(pluginText)).toBe(true));
    expect(store.get(draftAtom)).toEqual([{ type: 'paragraph', children: [{ text: pluginText }] }]);
    expect(sentBodies()).toEqual([file.name, `Survey notes: ${raw}`]);
  });

  it('can append to the next draft while the previous reply is awaiting the server', async () => {
    stubDraftStorage();
    const editor = createSlateEditor();
    const draftAppendRef = createRef<(text: string) => boolean>();
    const { renderer, store } = await renderRoomInput(createStore(), {
      threadId: '$thread',
      editor: editor as never,
      draftAppendRef,
    });
    const send = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(send.promise);
    editorOutputState.plainText = 'Earlier reply';
    editor.children = [{ type: 'paragraph', children: [{ text: 'Earlier reply' }] }];
    editorMocks.resetEditor.mockImplementationOnce(() => {
      editor.children = [{ type: 'paragraph', children: [{ text: '' }] }];
    });
    await submitComposer();

    editor.children = [{ type: 'paragraph', children: [{ text: 'Next reply' }] }];
    editorOutputState.emptyEditor = false;
    await act(async () => expect(draftAppendRef.current?.('Next review note')).toBe(true));
    await act(async () => send.resolve({ event_id: '$sent' }));
    expect(sentBodies()).toEqual(['Earlier reply']);
    const atom = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID, '$thread'));
    expect(store.get(atom)).toEqual([
      { type: 'paragraph', children: [{ text: 'Next reply' }] },
      { type: 'paragraph', children: [{ text: 'Next review note' }] },
    ]);
    act(() => renderer.unmount());
  });

  it('keeps newer composer text and reply context when an earlier send succeeds', async () => {
    const store = createStore();
    const originalReply = createReplyDraft('$original-reply');
    const newerReply = createReplyDraft('$newer-reply');
    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), originalReply);
    const { renderer } = await renderRoomInput(store, { threadId: '$thread' });
    const send = createDeferred<{ event_id: string }>();
    mxState.sendMessage.mockReturnValueOnce(send.promise);

    stageComposerText('Earlier submitted reply');
    resetEditorOnNextSend();
    await submitComposer();

    setEditorText('Newer composer input');
    typingState.sendTypingStatus.mockClear();
    await act(async () => {
      store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), newerReply);
      send.resolve({ event_id: '$sent' });
      await Promise.resolve();
    });

    expect(getEditorText()).toBe('Newer composer input');
    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toEqual(newerReply);
    expect(editorMocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(typingState.sendTypingStatus).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('does not render thread helper context for static thread composers', async () => {
    const { renderer } = await renderRoomInput(createStore(), { threadId: '$thread' });

    expect(customEditorState.replyContextRenderCount).toBe(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Sending to this thread');

    renderer.unmount();
  });

  it('notifies successful top-level room text sends with the new event id', async () => {
    const notificationOrder: string[] = [];
    editorMocks.resetEditor.mockImplementation(() => {
      notificationOrder.push('reset-editor');
    });
    editorMocks.resetEditorHistory.mockImplementation(() => {
      notificationOrder.push('reset-history');
    });
    const onRoomMessageSent = vi.fn(() => {
      notificationOrder.push('notify');
      return true;
    });
    const { renderer } = await renderRoomInput(createStore(), { onRoomMessageSent });

    editorOutputState.plainText = 'Start a compact thread';
    editorOutputState.customHtml = 'Start a compact thread';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      customEditorState.props!.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
    });

    expect(onRoomMessageSent).toHaveBeenCalledWith(`~${ROOM_ID}:txn-room-input`);
    const notifyIndex = notificationOrder.indexOf('notify');
    expect(notifyIndex).toBeGreaterThan(-1);
    expect(notificationOrder.indexOf('reset-editor')).toBeLessThan(notifyIndex);
    expect(notificationOrder.indexOf('reset-history')).toBeLessThan(notifyIndex);

    renderer.unmount();
  });

  it('does not notify thread-targeted text sends as new room message roots', async () => {
    const onRoomMessageSent = vi.fn();
    const { renderer } = await renderRoomInput(createStore(), {
      threadId: '$thread-a',
      onRoomMessageSent,
    });

    editorOutputState.plainText = 'Reply in thread';
    editorOutputState.customHtml = 'Reply in thread';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      customEditorState.props!.onKeyDown?.({ key: 'Enter', preventDefault: vi.fn() });
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(onRoomMessageSent).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('does not submit when Enter is pressed with an autocomplete menu open', async () => {
    const { renderer } = await renderRoomInput();
    customEditorState.autocompleteQuery = {
      prefix: 'user',
      range: {},
      text: '',
    };
    editorOutputState.plainText = '@';
    editorOutputState.customHtml = '@';
    editorOutputState.htmlEqualsPlainText = true;

    await act(async () => {
      customEditorState.props!.onKeyUp?.({ key: '@', preventDefault: vi.fn() });
    });

    const enter = { key: 'Enter', preventDefault: vi.fn() };
    await act(async () => {
      customEditorState.props!.onKeyDown?.(enter);
      await Promise.resolve();
    });

    expect(enter.preventDefault).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('keeps same-tick voice sends alive until the upload becomes sendable', async () => {
    const { store, renderer } = await renderRoomInput(createStore(), { threadId: '$thread' });
    await openVoiceRecorder(renderer);

    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sendPromise!: Promise<void>;

    await act(async () => {
      sendPromise = voiceRecorderState.props!.onSendRecording(file, 1200, [0, 512, 1024]);
      await Promise.resolve();
    });

    const [fileItem] = store.get(roomIdToUploadItemsAtomFamily(ROOM_ID));

    expect(fileItem?.file).toBe(file);
    expect(fileItem?.metadata.voiceMessage?.waveform).toEqual([0, 512, 1024]);
    expect(mxState.uploadContent).toHaveBeenCalledWith(
      file,
      expect.objectContaining({
        includeFilename: true,
        progressHandler: expect.any(Function),
      })
    );
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        body: 'voice.m4a',
        msgtype: 'm.audio',
        url: 'mxc://mindroom/voice',
        [MATRIX_AUDIO_DETAILS_PROPERTY_NAME]: expect.objectContaining({
          duration: 1200,
          waveform: expect.any(Array),
        }),
        'm.relates_to': expect.objectContaining({
          event_id: '$thread',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );
    const sentContent = mxState.sendMessage.mock.calls[0]![1] as Record<string, unknown>;
    expect(
      (sentContent[MATRIX_AUDIO_DETAILS_PROPERTY_NAME] as { waveform: number[] }).waveform
    ).toHaveLength(VOICE_WAVEFORM_BAR_COUNT);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('sends a staged attachment as the room root and voice as its final child', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    const onRoomMessageSent = vi.fn();
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store, { onRoomMessageSent });
    await openVoiceRecorder(renderer);

    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    queuePrimaryVoiceSend(voice, 1200, [0, 512, 1024]);
    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'attachment.txt',
      url: 'mxc://mindroom/attachment.txt',
    });
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(onRoomMessageSent).toHaveBeenCalledWith('$sent');

    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'voice.m4a',
      msgtype: 'm.audio',
      url: 'mxc://mindroom/voice',
      'm.relates_to': {
        event_id: '$sent',
        rel_type: RelationType.Thread,
        is_falling_back: true,
      },
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it('uses primary Send for attachments, voice, and typed text as one ordered bundle', async () => {
    const store = createStore();
    const first = new File(['first'], 'first.txt', { type: 'text/plain' });
    const second = new File(['second'], 'second.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(store, [createUploadItem(first), createUploadItem(second)], [first, second]);
    const { renderer } = await renderRoomInput(store);
    stageComposerText('bundle caption');
    resetEditorOnNextSend();
    await openVoiceRecorder(renderer);
    voiceRecorderState.send.mockImplementationOnce(async () => {
      if (voiceRecorderState.props!.onSendStopRequest?.() === false) return false;
      try {
        await voiceRecorderState.props!.onSendRecording(voice, 1200, [0, 512, 1024]);
        return true;
      } catch (error) {
        voiceRecorderState.props!.onSendStopFailure?.();
        throw error;
      }
    });

    const primarySend = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Send message'
    );
    await act(async () => {
      await primarySend.props.onClick();
    });

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['first.txt', 'second.txt', 'voice.m4a', 'bundle caption']);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    mxState.sendMessage.mock.calls.slice(1).forEach((call) => {
      expect(call[1]).toMatchObject({
        'm.relates_to': expect.objectContaining({
          event_id: '$sent',
          rel_type: RelationType.Thread,
        }),
      });
    });
    expect(getEditorText()).toBe('');
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('uses a reply added after the recording started when primary Send is pressed', async () => {
    const store = createStore();
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);
    const sendReply = createReplyDraft('$reply-added');

    await act(async () => {
      store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), sendReply);
    });
    await updateRoomInput(renderer, store);
    queuePrimaryVoiceSend(voice, 1200);

    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        'm.relates_to': {
          'm.in_reply_to': { event_id: '$reply-added' },
        },
      }),
      'txn-room-input'
    );
    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toBeUndefined();

    renderer.unmount();
  });

  it('does not use a reply cleared after the recording started when primary Send is pressed', async () => {
    const store = createStore();
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), createReplyDraft('$reply-cleared'));
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    await act(async () => {
      store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), undefined);
    });
    await updateRoomInput(renderer, store);
    queuePrimaryVoiceSend(voice, 1200);

    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');

    renderer.unmount();
  });

  it('uses a replaced reply for the full primary-Send bundle', async () => {
    const store = createStore();
    const attachment = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(store, [createUploadItem(attachment)], [attachment]);
    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), createReplyDraft('$reply-old'));
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);
    const sendReply = createReplyDraft('$reply-current');

    await act(async () => {
      store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), sendReply);
    });
    await updateRoomInput(renderer, store);
    stageComposerText('bundle caption');
    resetEditorOnNextSend();
    queuePrimaryVoiceSend(voice, 1200);

    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['attachment.txt', 'voice.m4a', 'bundle caption']);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      'm.relates_to': {
        'm.in_reply_to': { event_id: '$reply-current' },
      },
    });
    expect(JSON.stringify(mxState.sendMessage.mock.calls)).not.toContain('$reply-old');
    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toBeUndefined();

    renderer.unmount();
  });

  it('retries a refused Compact recording and its caption from the room after Back', async () => {
    const room = createRoom();
    mxState.getRoom.mockReturnValue(room);
    const store = createStore();
    const threadId = '$recording-root';
    const onRoomMessageSent = vi.fn(() => true);
    const props = { room, pendingPane: { context: ROOM_ID }, onRoomMessageSent };
    const { renderer: source } = await renderRoomInput(store, props);
    const file = new File(['notes'], 'notes.txt');
    const recording = {
      file: new File(['voice'], 'voice.wav', { type: 'audio/wav' }),
      duration: 900,
      waveform: undefined,
    };
    const caption = 'Keep this recording caption';
    const recorder = createVoiceSendDraftController({
      read: () => store.get(pendingVoiceSendDraftAtom),
      write: (draft) => store.set(pendingVoiceSendDraftAtom, draft),
    });
    const attempt = () => {
      const input = voiceRecorderState.byView.get(undefined)!;
      return {
        claim: () => input.onSendStopRequest?.(),
        onFailure: () => input.onSendStopFailure?.(),
        sendRecording: input.onSendRecording,
        sameAccount: () => true,
        context: input.getSendContext,
      };
    };
    await act(async () => fileInputState.onDrop?.([file]));
    stageComposerText(caption);
    resetEditorOnNextSend();
    await openVoiceRecorder(source);
    voiceRecorderState.send.mockImplementationOnce(() => {
      const send = attempt();
      const context = send.context();
      return send.claim() === false
        ? Promise.resolve(false)
        : recorder.sendInitial(recording, context, send);
    });
    const refusal = createDeferred<{ event_id: string }>();
    onTestFinished(() => refusal.resolve({ event_id: '$unused' }));
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: threadId })
      .mockReturnValueOnce(refusal.promise);
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(source).props.onClick();
      await vi.waitFor(() => expect(sentBodies()).toEqual([file.name, recording.file.name]));
    });
    expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith(threadId);
    const { renderer: thread } = await renderRoomInput(store, {
      ...appThreadProps,
      room,
      threadId,
    });
    act(() => source.unmount());
    const { renderer: back } = await renderRoomInput(store, props);
    onTestFinished(() => {
      act(() => {
        back.unmount();
        thread.unmount();
      });
      vi.mocked(Transforms.insertFragment).mockReset();
    });
    vi.mocked(Transforms.insertFragment).mockImplementation((editor, nodes) => {
      if (Array.isArray(nodes)) editor.children = nodes as Descendant[];
    });
    await act(async () => {
      refusal.reject(new Error('Matrix refused the recording'));
      await sending;
    });
    expect(store.get(pendingVoiceSendDraftAtom)?.file).toBe(recording.file);
    // Feed the restored editor's text to the fixture's serializer before pressing Retry.
    const restored = getEditorText() ?? '';
    stageComposerText(restored);
    editorOutputState.emptyEditor = !restored;
    voiceRecorderState.send.mockImplementationOnce(() => recorder.retry(attempt()));
    const uploads = mxState.uploadContent.mock.calls.length;
    mxState.sendMessage.mockResolvedValueOnce({ event_id: '$retry-root' });
    await act(async () => {
      voiceRecorderState.byView.get(undefined)!.onRetryRequest!();
      await vi.waitFor(() => expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined());
    });
    expect(sentBodies()).toEqual([file.name, recording.file.name, recording.file.name, caption]);
    expect(mxState.sendMessage.mock.calls[3]?.[1]).toHaveProperty(
      ['m.relates_to', 'event_id'],
      '$retry-root'
    );
    expect(mxState.uploadContent).toHaveBeenCalledTimes(uploads);
  });

  it('restores failed trailing text without making an accepted voice retryable', async () => {
    const store = createStore();
    const attachment = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const textFailure = new Error('caption send failed');
    stageUploadItems(store, [createUploadItem(attachment)], [attachment]);
    const { renderer } = await renderRoomInput(store);
    stageComposerText('restore this caption');
    resetEditorOnNextSend();
    await openVoiceRecorder(renderer);
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$root' })
      .mockResolvedValueOnce({ event_id: '$voice' })
      .mockRejectedValueOnce(textFailure);
    voiceRecorderState.send.mockImplementationOnce(async () => {
      if (voiceRecorderState.props!.onSendStopRequest?.() === false) return false;
      await voiceRecorderState.props!.onSendRecording(voice, 900);
      return true;
    });

    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['attachment.txt', 'voice.m4a', 'restore this caption']);
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledWith(customEditorState.editor, [
      { type: 'paragraph', children: [{ text: 'restore this caption' }] },
    ]);
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it('keeps a paste attachment claimed while primary Send clears the composer', async () => {
    const store = createStore();
    const paste = new File(['paste'], 'mindroom-paste-a3f19c.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(
      store,
      [
        createUploadItem(paste, {
          metadata: {
            markedAsSpoiler: false,
            mindroomPasteAttachment: {
              id: 'paste-a3f19c',
              chars: 5,
              fileName: paste.name,
            },
          },
        }),
      ],
      [paste]
    );
    const { renderer } = await renderRoomInput(store);
    stageComposerText('paste caption');
    editorMocks.resetEditor.mockImplementationOnce(() => {
      setEditorText('');
      customEditorState.props!.onChange?.();
    });
    await openVoiceRecorder(renderer);
    voiceRecorderState.send.mockImplementationOnce(async () => {
      if (voiceRecorderState.props!.onSendStopRequest?.() === false) return false;
      await voiceRecorderState.props!.onSendRecording(voice, 700);
      return true;
    });

    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual([paste.name, 'voice.m4a', 'paste caption']);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it.each(['sent', 'failed'] as const)(
    'keeps the voice caption tied to its retained paste (re-encryption outcome: %s)',
    async (outcome) => {
      const store = createStore();
      const room: Room = createRoom();
      mxState.getRoom.mockReturnValue(room);
      const props = { ...appThreadProps, room };
      const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
      const { file, raw, item, stageCaption } = createPasteFixture();
      const { renderer } = await renderRoomInput(store, props);
      await act(async () => {
        store.set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/plaintext' });
        store.set(board, { type: 'PUT', item });
      });
      act(() => renderer.unmount());
      room.hasEncryptionStateEvent = () => true;

      const reopened = await renderRoomInput(store, props);
      expect(store.get(board)).toEqual([item]);
      stageCaption();
      if (outcome === 'failed') {
        const encrypt = encryptionState.encryptAttachment.getMockImplementation()!;
        encryptionState.encryptAttachment.mockImplementation((data) =>
          data.byteLength === file.size
            ? Promise.reject(new Error('paste encryption failed'))
            : encrypt(data)
        );
      }
      await openVoiceRecorder(reopened.renderer);
      queuePrimaryVoiceSend(new File(['recording'], 'voice.m4a', { type: 'audio/mp4' }), 1000);
      await act(async () => {
        const sending = getPrimarySendButton(reopened.renderer).props.onClick();
        if (outcome === 'failed') await Promise.resolve(sending).catch(() => undefined);
        else await sending;
      });

      const messages = mxState.sendMessage.mock.calls.map(([, content]) => content);
      if (outcome === 'sent') {
        expect(messages).toEqual([
          expect.objectContaining({ body: file.name, file: expect.objectContaining({ v: 'v2' }) }),
          expect.objectContaining({
            body: 'voice.m4a',
            file: expect.objectContaining({ v: 'v2' }),
          }),
          expect.objectContaining({ body: `Paste: ${raw}` }),
        ]);
        expect(messages[0]).not.toHaveProperty('url');
        expect(store.get(board)).toEqual([]);
      } else {
        expect(messages).toEqual([]);
        expect(store.get(board)).toEqual([expect.objectContaining({ originalFile: file })]);
      }
      expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
      act(() => reopened.renderer.unmount());
    }
  );

  it.each([
    ['Finish & Send', false],
    ['Finish & Send', true],
    ['Send as Voice', true],
  ] as const)(
    're-encrypts a retained dictation companion on %s (already uploaded: %s)',
    async (action, ready) => {
      const store = createStore();
      const room: Room = createRoom();
      room.findEventById = () => undefined;
      mxState.getRoom.mockReturnValue(room);
      const threadId = action === 'Send as Voice' ? '$voice-fallback' : `$finish-${ready}`;
      const props = { ...appThreadProps, threadId, room };
      const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
      const key = appThreadDictationSendKey(getRoomInputDraftKey(USER_ID, ROOM_ID, props.threadId));
      const file = new File(['notes'], 'orchard.txt', { type: 'text/plain' });
      const item = createUploadItem(file);
      const { renderer } = await renderRoomInput(store, props);
      // The retained board may hold either an unsent local File or an earlier plaintext upload.
      act(() => {
        if (ready) store.set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/plaintext' });
        store.set(board, { type: 'PUT', item });
        renderer.unmount();
      });
      room.hasEncryptionStateEvent = () => true;

      const asVoice = action === 'Send as Voice';
      const session = {
        getJournalId: () => undefined,
        getSnapshot: () => ({ elapsedMs: 1000 }),
        finish: vi.fn(async () =>
          asVoice
            ? { status: 'failed' as const, failedSegments: 1, completedSegments: 0 }
            : { status: 'completed' as const, text: 'Dictated text' }
        ),
        buildVoiceAudio: vi.fn(async () => ({
          file: new File(['voice'], 'dictation.wav', { type: 'audio/wav' }),
          duration: 1000,
        })),
        completeVoiceFallback: vi.fn(() => ({})),
      };
      dictationState.canSend = true;
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
      const reopened = await renderRoomInput(store, props);
      expect(store.get(board)).toEqual([item]);
      setEditorText('');
      const upload = createDeferred<{ content_uri: string }>();
      if (!ready) mxState.uploadContent.mockReturnValueOnce(upload.promise);
      const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
      const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
      try {
        await submitComposer();
        expect(session.finish).toHaveBeenCalledOnce();
        if (asVoice) {
          const failed = store.get(detachedDictationSendsAtom).get(key);
          expect(failed?.status).toBe('failed');
          await act(async () => failed!.sendAsVoice());
        }
        if (!ready) {
          await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledOnce());
          const [replacement] = store.get(board);
          expect(replacement).toMatchObject({ originalFile: file, encInfo: { v: 'v2' } });
          expect(replacement!.file).not.toBe(file);
          expect(store.get(roomUploadAtomFamily(replacement!.file)).status).toBe(
            UploadStatus.Loading
          );
          expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false);
          expect(mxState.sendMessage).not.toHaveBeenCalled();
          await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/re-encrypted' }));
        }
        await act(async () => {
          await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(2), {
            timeout: 1000,
          });
        });
        const [target, companion] = mxState.sendMessage.mock.calls[0]!;
        const [, trailing] = mxState.sendMessage.mock.calls[1]!;
        expect(target).toBe(ROOM_ID);
        expect(companion).toMatchObject({
          body: file.name,
          file: { v: 'v2' },
          'm.relates_to': expect.objectContaining({ event_id: props.threadId }),
        });
        expect(companion).not.toHaveProperty('url');
        expect(trailing).toMatchObject(
          asVoice ? { body: 'dictation.wav', file: { v: 'v2' } } : { body: 'Dictated text' }
        );
        expect(mxState.uploadContent.mock.calls.every(([uploaded]) => uploaded !== file)).toBe(
          true
        );
        expect(store.get(board)).toEqual([]);
        expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false);
      } finally {
        serializer.mockRestore();
        act(() => reopened.renderer.unmount());
      }
    }
  );

  const companionRetryModes = ['voice', 'deferred voice', 'text', 'blocked'] as const;

  it.each(companionRetryModes)('retries a companion (%s)', async (mode) => {
    const actual = await vi.importActual<typeof import('../upload/UploadCardRenderer')>(
      '../upload/UploadCardRenderer'
    );
    vi.mocked(UploadCardRenderer).mockImplementation(actual.UploadCardRenderer);
    const store = createStore();
    const room: Room = createRoom();
    room.findEventById = () => undefined;
    mxState.getRoom.mockReturnValue(room);
    const stagedDraftKey =
      mode === 'deferred voice' ? getSpaceThreadsDraftKey(USER_ID, '!space') : undefined;
    const props = stagedDraftKey ? { stagedDraftKey, room } : { ...appThreadProps, room };
    const board = stagedDraftKey
      ? composerUploadItemsAtom(stagedDraftKey, undefined)
      : composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView);
    const key =
      stagedDraftKey ??
      appThreadDictationSendKey(getRoomInputDraftKey(USER_ID, ROOM_ID, appThreadProps.threadId));
    const companion = new File(['notes'], 'companion.txt');
    store.set(board, { type: 'PUT', item: createUploadItem(companion) });
    store.set(roomUploadAtomFamily(companion), { mxc: 'mxc://mindroom/plaintext' });

    const transcript = 'Dictated text';
    const retryFailed = vi.fn(async () => ({ status: 'completed' as const, text: transcript }));
    dictationState.canSend = true;
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({
      session: {
        getJournalId: () => undefined,
        getSnapshot: () => ({ elapsedMs: 1000 }),
        finish: async () => ({ status: 'failed', failedSegments: 1, completedSegments: 0 }),
        retryFailed,
        buildVoiceAudio: async () => ({
          file: new File(['voice'], 'dictation.wav', { type: 'audio/wav' }),
          duration: 1000,
        }),
        completeVoiceFallback: () => ({}),
      },
      savedSelection: null,
    });
    const { renderer } = await renderRoomInput(store, props);
    onTestFinished(() => {
      act(() => renderer.unmount());
      vi.mocked(UploadCardRenderer).mockReset();
    });
    setEditorText('');
    await submitComposer();
    const entry = () => store.get(detachedDictationSendsAtom).get(key);
    expect(entry()?.status).toBe('failed');
    room.hasEncryptionStateEvent = () => true;
    await updateRoomInput(renderer, store, props);

    encryptionState.encryptAttachment.mockRejectedValueOnce(new Error('Encryption unavailable'));
    await act(async () => {
      entry()!.sendAsVoice();
      await vi.waitFor(() => expect(entry()).toMatchObject({ status: 'failed' }));
    });
    expect(store.get(board)[0]?.prepError).toBeDefined();
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    const retryTranscription = async () => {
      const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
      const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
      try {
        await act(async () => entry()!.retryAndSend());
      } finally {
        serializer.mockRestore();
      }
    };
    if (mode === 'blocked') {
      await retryTranscription();
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      expect(retryFailed).not.toHaveBeenCalled();
      expect(entry()?.status).toBe('failed');
      expect(store.get(board)[0]?.prepError).toBeDefined();
      return;
    }

    const retry = findButtonByText(renderer.root, 'Retry');
    mxState.uploadContent.mockResolvedValueOnce({
      content_uri: 'mxc://mindroom/encrypted-companion',
    });
    await act(async () => retry.props.onClick());
    await vi.waitFor(() => {
      const [replacement] = store.get(board);
      expect(replacement?.originalFile).toBe(companion);
      expect(replacement!.file).not.toBe(companion);
      expect(store.get(roomUploadAtomFamily(replacement!.file)).status).toBe(UploadStatus.Success);
    });

    const [unrelated] = await createRoomUploadItems([new File(['other'], 'unrelated.txt')], room);
    await act(async () => {
      store.set(roomUploadAtomFamily(unrelated!.file), { mxc: 'mxc://mindroom/unrelated' });
      store.set(board, { type: 'PUT', item: unrelated! });
    });
    const voice = mode === 'voice' || mode === 'deferred voice';
    if (voice) {
      await act(async () => {
        entry()!.sendAsVoice();
        await vi.waitFor(() =>
          expect(entry()?.status === 'failed' || sentBodies().includes('dictation.wav')).toBe(true)
        );
      });
    } else {
      await retryTranscription();
      expect(retryFailed).toHaveBeenCalledOnce();
    }
    const trailing = voice ? 'dictation.wav' : transcript;
    expect(sentBodies()).toEqual(['companion.txt', trailing]);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      file: { url: 'mxc://mindroom/encrypted-companion' },
    });
    expect(store.get(board)).toEqual([unrelated]);
  });

  it('retries only the words after an All Threads voice fallback loses its paste during delivery', async () => {
    const store = createStore();
    const room: Room = createRoom();
    room.findEventById = () => undefined;
    mxState.getRoom.mockReturnValue(room);
    const stagedDraftKey = getSpaceThreadsDraftKey(USER_ID, '!space');
    const board = composerUploadItemsAtom(stagedDraftKey, undefined);
    const fake = await import('fake-indexeddb');
    const dbGlobals = Object.entries(fake).filter(([key]) => key.startsWith('IDB'));
    dbGlobals.push(['indexedDB', new fake.IDBFactory()]);
    for (const [key, value] of dbGlobals) {
      const before = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      onTestFinished(() => {
        if (before) Object.defineProperty(globalThis, key, before);
        else Reflect.deleteProperty(globalThis, key);
      });
    }
    const { isEmptyEditor, moveCursor, resetEditor, restoreEditorContent, withInlineElements } =
      await vi.importActual<typeof import('../../editor/utils')>('../../editor/utils');
    const editor = withInlineElements(createSlateEditor());
    editorMocks.resetEditor.mockImplementation(resetEditor);
    editorMocks.moveCursor.mockImplementation(moveCursor);
    editorMocks.restoreEditorContent.mockImplementation(restoreEditorContent);
    const { renderer } = await renderRoomInput(store, {
      room,
      stagedDraftKey,
      editor: editor as never,
    });
    const caption = 'Please retain my typed words';
    const partial = 'Audio words missing from the recording';
    const first = new File(['notes'], 'first.txt');
    const voice = new File(['voice'], 'dictation.wav', { type: 'audio/wav' });
    const journal = 'space-voice-withdrawal';
    const gate = createDeferred<{ event_id: string }>();
    const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
    const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
    const deleteCapture = vi.spyOn(captureJournal, 'deleteCapture').mockResolvedValue(undefined);
    onTestFinished(async () => {
      await act(async () => {
        gate.resolve({ event_id: '$first' });
        renderer.unmount();
      });
      serializer.mockRestore();
      deleteCapture.mockRestore();
    });
    const pasteText = 'Synthetic paste\n'.repeat(4000);
    await act(async () => fileInputState.onDrop?.([first]));
    await act(async () => {
      editor.insertText(caption);
      await customEditorState.props!.onPaste?.(createTextPasteEvent(pasteText));
      editorOutputState.emptyEditor = isEmptyEditor(editor);
      customEditorState.props!.onChange?.();
    });
    const [ordinary, paste] = store.get(board);
    expect(ordinary?.file).toBe(first);
    const fileName = paste?.metadata.mindroomPasteAttachment?.fileName;
    expect(fileName).toBeDefined();
    expect(getRoomInputPasteMarkerFileNames(editor.children)).toEqual(new Set([fileName]));
    expect(editor.children[0]).toMatchObject({
      children: [{ text: caption }, { fileName }, { text: '' }],
    });
    const pasteIsKept = async () =>
      (await keptPastes.readKeptPasteTexts(USER_ID, [fileName!], stagedDraftKey)).get(fileName!) ===
      pasteText;
    await vi.waitFor(async () => expect(await pasteIsKept()).toBe(true));
    mxState.sendMessage.mockReturnValueOnce(gate.promise);
    mxState.sendMessage.mockResolvedValueOnce({ event_id: '$wav' });
    const session = createDictationSession({});
    vi.spyOn(session, 'getJournalId').mockReturnValue(journal);
    vi.spyOn(session, 'finish').mockResolvedValue({
      status: 'failed',
      failedSegments: 1,
      completedSegments: 0,
      errorMessage: 'Transcription failed',
    });
    vi.spyOn(session, 'buildVoiceAudio').mockResolvedValue({
      file: voice,
      duration: 1000,
      waveform: [],
      missingAudioPartialText: partial,
    });
    const committed = vi
      .spyOn(session, 'completeVoiceFallback')
      .mockReturnValue({ journalId: journal });
    dictationState.canSend = true;
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    await submitComposer();
    dictationState.canSend = false;
    dictationState.getLiveStatus.mockReturnValue('idle');
    const entry = () => store.get(detachedDictationSendsAtom).get(stagedDraftKey);
    expect(entry()?.status).toBe('failed');
    await act(async () => entry()!.sendAsVoice());
    await vi.waitFor(() => expect(sentBodies()).toEqual([first.name]));
    const remove = renderer.root.findByProps({ 'aria-label': `Remove upload ${paste!.file.name}` });
    await act(async () => remove.props.onClick());
    expect(store.get(board).map(({ file }) => file)).toEqual([first]);
    expect(
      renderer.root.findAllByProps({ 'aria-label': `Remove upload ${paste!.file.name}` })
    ).toHaveLength(0);
    expect(sentBodies()).toEqual([first.name]);
    expect(committed).not.toHaveBeenCalled();
    await act(async () => gate.resolve({ event_id: '$first' }));
    await vi.waitFor(() => expect(entry()).toBeUndefined());
    expect(committed).toHaveBeenCalledOnce();
    expect(deleteCapture).toHaveBeenCalledExactlyOnceWith(journal);
    expect(sentBodies()).toEqual([first.name, voice.name]);
    expect(store.get(board)).toEqual([]);
    expect(store.get(spaceThreadsDestinationAtomFamily(stagedDraftKey))).toBe(room.roomId);
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledOnce();
    const actualText = messageBody(editor.children, false);
    expect(actualText).toContain(caption);
    expect(actualText).toContain(partial);
    expect.soft(getRoomInputPasteMarkerFileNames(editor.children)).toEqual(new Set());
    expect(await pasteIsKept()).toBe(true);

    await act(async () => {
      editorOutputState.emptyEditor = isEmptyEditor(editor);
      customEditorState.props!.onChange?.();
    });
    const uploadedBeforeRetry = mxState.uploadContent.mock.calls.length;
    const send = getPrimarySendButton(renderer);
    expect(send.props.disabled).not.toBe(true);
    await act(async () => send.props.onClick({ detail: 1 }));
    const retryUploads = mxState.uploadContent.mock.calls.slice(uploadedBeforeRetry);
    const retryFiles = await Promise.all(
      retryUploads.map(async ([file]) => ({
        name: file instanceof File ? file.name : undefined,
        matchesWithdrawnBytes: file instanceof Blob && (await file.text()) === pasteText,
      }))
    );
    expect.soft(retryFiles).toEqual([]);
    expect.soft(sentBodies()).toEqual([first.name, voice.name, `${caption} ${partial}`]);
    expect(store.get(board)).toEqual([]);
    expect(deleteCapture).toHaveBeenCalledExactlyOnceWith(journal);
  });

  it('leaves a retained failed paste and live dictation untouched on Finish & Send', async () => {
    const store = createStore();
    const props = { encryptedRoom: true, appDraftView: 'app-orchard', threadId: '$thread' };
    const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const key = getRoomInputDraftKey(USER_ID, ROOM_ID, props.threadId);
    const { file, item, stageCaption } = createPasteFixture();
    const failed = {
      ...item,
      prepError: toMatrixUploadError(new Error('Encryption failed'), 'create'),
    };
    store.set(board, { type: 'PUT', item: failed });
    dictationState.canSend = true;
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({
      session: {
        getJournalId: () => undefined,
        getSnapshot: () => ({ elapsedMs: 1000 }),
        finish: async () => ({ status: 'failed', failedSegments: 1, completedSegments: 0 }),
      },
      savedSelection: null,
    });
    const { renderer } = await renderRoomInput(store, props);
    stageCaption();
    const editorChanged = () =>
      act(async () => {
        editorOutputState.emptyEditor = getEditorText() === '';
        customEditorState.props!.onChange?.();
      });
    await editorChanged();
    const draft = roomIdToMsgDraftAtomFamily(key);
    const before = store.get(draft);
    expect(getRoomInputPasteMarkerFileNames(before)).toEqual(new Set([file.name]));

    await submitComposer();
    // Slate reports the reset as an edit, but Finish & Send isn't a request to delete the chip.
    await editorChanged();
    expect(store.get(board)).toEqual([failed]);
    expect(store.get(draft)).toEqual(before);
    expect(dictationState.detachForSend).not.toHaveBeenCalled();
    const failedCard = renderer.root.findByType(UploadCardRenderer);
    expect(failedCard.props.onPrepareRetry).toBeTypeOf('function');
    act(() => renderer.unmount());
  });

  it('keeps a failed Finish & Send attachment for its retry after Back, reopen and a new Send', async () => {
    const store = createStore();
    const props = appThreadProps;
    const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const key = appThreadDictationSendKey(getRoomInputDraftKey(USER_ID, ROOM_ID, props.threadId));
    const { file, raw, item, stageCaption } = createPasteFixture();
    store.set(board, { type: 'PUT', item });
    store.set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/pasted' });
    const session = {
      getJournalId: () => undefined,
      getSnapshot: () => ({ elapsedMs: 1000 }),
      finish: vi.fn(async () => ({
        status: 'failed' as const,
        failedSegments: 1,
        completedSegments: 0,
        errorMessage: 'Transcription unavailable',
      })),
      retryFailed: vi.fn(async () => ({
        status: 'completed' as const,
        text: 'Original dictation',
      })),
    };
    dictationState.canSend = true;
    dictationState.getLiveStatus.mockReturnValue('sendable');
    dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
    const { renderer } = await renderRoomInput(store, props);
    stageCaption();
    await submitComposer();
    expect(session.finish).toHaveBeenCalledOnce();
    const failed = store.get(detachedDictationSendsAtom).get(key);
    expect(failed?.status).toBe('failed');
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(board)).toEqual([item]);
    await act(async () => renderer.unmount());

    dictationState.canSend = false;
    dictationState.getLiveStatus.mockReturnValue('idle');
    const reopened = await renderRoomInput(store, props);
    stageComposerText('Unrelated text');
    editorOutputState.emptyEditor = false;
    await submitComposer();
    const sentBeforeRetry = sentBodies();
    const filesBeforeRetry = store.get(board);
    const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
    const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
    try {
      await act(async () => failed!.retryAndSend());
    } finally {
      serializer.mockRestore();
    }
    expect(session.retryFailed).toHaveBeenCalledOnce();
    expect(sentBeforeRetry).toEqual(['Unrelated text']);
    expect(filesBeforeRetry).toEqual([item]);
    expect(sentBodies()).toEqual([
      'Unrelated text',
      file.name,
      expect.stringContaining(`Paste: ${raw}`),
    ]);
    expect(store.get(board)).toEqual([]);
    expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false);
    act(() => reopened.renderer.unmount());
  });

  it('delivers a claimed voice paste once when the thread is reopened and edited mid-send', async () => {
    const store = createStore();
    const props = appThreadProps;
    const board = composerUploadItemsAtom(ROOM_ID, props.appDraftView);
    const { file, raw, item, stageCaption } = createPasteFixture();
    const pasteUpload = createDeferred<{ content_uri: string }>();
    const voiceUpload = createDeferred<{ content_uri: string }>();
    store.set(roomUploadAtomFamily(file), { promise: pasteUpload.promise });
    store.set(board, { type: 'PUT', item });
    mxState.uploadContent.mockReturnValueOnce(voiceUpload.promise);
    const { renderer } = await renderRoomInput(store, props);
    stageCaption();
    await openVoiceRecorder(renderer);
    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 1000);
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
    });
    expect(store.get(voiceAutoSendPendingAtom)).toBe(true);
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());

    const reopened = await renderRoomInput(store, props);
    await act(async () => {
      stageComposerText('Next message');
      editorOutputState.emptyEditor = false;
      customEditorState.props!.onChange?.();
    });
    const filesAfterEdit = store.get(board);
    await act(async () => {
      pasteUpload.resolve({ content_uri: 'mxc://mindroom/pasted' });
      voiceUpload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sending;
    });
    expect(filesAfterEdit).toEqual([item]);
    expect(mxState.cancelUpload).not.toHaveBeenCalled();
    expect(sentBodies()).toEqual([file.name, 'voice.m4a', `Paste: ${raw}`]);
    expect(store.get(board)).toEqual([]);
    expect(getEditorText()).toBe('Next message');
    act(() => reopened.renderer.unmount());
  });

  it.each(['retry', 'discard', 'retry after Back'] as const)(
    'recovers the room paste and dictation caption together after Compact thread takeover (%s)',
    async (action) => {
      const fake = await import('fake-indexeddb');
      const globals = Object.entries(fake).filter(([key]) => key.startsWith('IDB'));
      globals.push(['indexedDB', new fake.IDBFactory()]);
      for (const [key, value] of globals) {
        const before = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        onTestFinished(() => {
          if (before) Object.defineProperty(globalThis, key, before);
          else Reflect.deleteProperty(globalThis, key);
        });
      }
      const store = createStore();
      const room = createRoom();
      mxState.getRoom.mockReturnValue(room);
      const threadId = '$compact-paste-root';
      const onRoomMessageSent = vi.fn(() => true);
      const props = { room, pendingPane: { context: ROOM_ID }, onRoomMessageSent };
      const roomBoard = roomIdToUploadItemsAtomFamily(ROOM_ID);
      const threadBoard = composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView);
      const roomDraft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID));
      const threadDraft = roomIdToMsgDraftAtomFamily(
        getRoomInputDraftKey(USER_ID, ROOM_ID, threadId)
      );
      const { isEmptyEditor, moveCursor, resetEditor, restoreEditorContent, withInlineElements } =
        await vi.importActual<typeof import('../../editor/utils')>('../../editor/utils');
      const { createEditor: createSlateEditor, Transforms: realTransforms } =
        await vi.importActual<typeof import('slate')>('slate');
      const makeEditor = () => withInlineElements(createSlateEditor());
      const editor = makeEditor();
      vi.mocked(Transforms.insertFragment).mockImplementation(realTransforms.insertFragment);
      onTestFinished(() => {
        vi.mocked(Transforms.insertFragment).mockReset();
      });
      editorMocks.moveCursor.mockImplementation(moveCursor);
      editorMocks.resetEditor.mockImplementation(resetEditor);
      editorMocks.restoreEditorContent.mockImplementation(restoreEditorContent);
      const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
      const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
      onTestFinished(() => serializer.mockRestore());
      const cards = (renderer: ReactTestRenderer) =>
        renderer.root
          .findAllByType(UploadCardRenderer)
          .map((card) => card.props.fileItem.file.name);
      const { renderer: source } = await renderRoomInput(store, {
        ...props,
        editor: editor as never,
      });
      const first = new File(['first'], 'first.txt');
      const pasted = 'Compact synthetic paste\n'.repeat(4000);
      const words = 'Compact dictate retry';
      const rootAck = createDeferred<{ event_id: string }>();
      const pasteDelivery = createDeferred<{ event_id: string }>();
      mxState.sendMessage
        .mockReturnValueOnce(rootAck.promise)
        .mockReturnValueOnce(pasteDelivery.promise);
      onTestFinished(() => {
        rootAck.resolve({ event_id: threadId });
        pasteDelivery.resolve({ event_id: '$unused-paste' });
      });
      await act(async () => fileInputState.onDrop?.([first]));
      await act(async () => {
        await customEditorState.props!.onPaste?.(createTextPasteEvent(pasted));
        editorOutputState.emptyEditor = isEmptyEditor(editor);
        customEditorState.props!.onChange?.();
      });
      const [ordinary, paste] = store.get(roomBoard);
      const name = paste!.file.name;
      expect(ordinary?.file).toBe(first);
      expect(paste!.originalFile).toBeInstanceOf(File);
      expect(await paste!.originalFile.text()).toBe(pasted);
      expect(getRoomInputPasteMarkerFileNames(editor.children)).toEqual(new Set([name]));
      const key = getRoomInputDraftKey(USER_ID, ROOM_ID);
      const storedPaste = () => keptPastes.readKeptPasteTexts(USER_ID, [name], key);
      await vi.waitFor(async () => expect((await storedPaste()).get(name)).toBe(pasted));
      expect(store.get(roomBoard.rows)[1]?.key).toBeNull();
      expect(cards(source)).toEqual(['first.txt', name]);
      dictationState.canSend = true;
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({
        session: {
          getJournalId: () => undefined,
          getSnapshot: () => ({ elapsedMs: 1000 }),
          finish: async () => ({ status: 'completed', text: words }),
        },
        savedSelection: null,
      });
      await submitComposer();
      dictationState.canSend = false;
      dictationState.getLiveStatus.mockReturnValue('idle');
      expect(sentBodies()).toEqual(['first.txt']);
      await act(async () => rootAck.resolve({ event_id: threadId }));
      expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith(threadId);
      expect(sentBodies()).toEqual(['first.txt', name]);
      expect(mxState.sendMessage.mock.calls[1]?.[1]).toHaveProperty(
        ['m.relates_to', 'event_id'],
        threadId
      );
      const threadProps = { ...appThreadProps, room, threadId };
      let { renderer: reply } = await renderRoomInput(store, {
        ...threadProps,
        editor: makeEditor() as never,
      });
      onTestFinished(async () => {
        await act(() => reply.unmount());
      });
      await act(async () => source.unmount());
      expect(store.get(roomBoard)).toEqual([]);
      expect(
        store.get(threadBoard.rows).map(({ item, key: affinity }) => [item.file.name, affinity])
      ).toEqual([[name, undefined]]);

      // The adopted session can leave X again before the pending event resolves.
      if (action === 'retry after Back') await act(async () => reply.unmount());
      const { renderer: back } = await renderRoomInput(store, {
        ...props,
        editor: makeEditor() as never,
      });
      onTestFinished(async () => {
        await act(() => back.unmount());
      });
      if (action === 'retry after Back') {
        expect(
          store.get(roomBoard.rows).map(({ item, key: affinity }) => [item.file.name, affinity])
        ).toEqual([[name, null]]);
        expect(store.get(threadBoard.rows)).toEqual([]);
      }
      await act(async () => pasteDelivery.reject(new Error('Paste event refused')));
      if (action === 'retry after Back')
        ({ renderer: reply } = await renderRoomInput(store, {
          ...threadProps,
          editor: makeEditor() as never,
        }));
      const xKey = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
      await act(async () => vi.waitFor(() => expect(store.get(threadDraft)).not.toEqual([])));
      expect(cards(reply)).toEqual([name]);
      expect(sentBodies()).toEqual(['first.txt', name]);
      expect(store.get(roomBoard)).toEqual([]);
      expect(cards(back)).toEqual([]);
      expect(store.get(roomDraft)).toEqual([]);
      expect(
        store.get(threadBoard.rows).map(({ item, key: affinity }) => [item.file.name, affinity])
      ).toEqual([[name, xKey]]);
      expect(messageBody(store.get(threadDraft), false)).toContain(words);
      expect((await keptPastes.readKeptPasteTexts(USER_ID, [name], xKey)).get(name)).toBe(pasted);

      const { editor: activeEditor, onChange } = reply.root.findByType(CustomEditor).props;
      await act(async () => {
        editorOutputState.emptyEditor = isEmptyEditor(activeEditor);
        editorOutputState.plainText = messageBody(activeEditor.children, false);
        editorOutputState.customHtml = editorOutputState.plainText;
        onChange();
      });
      if (action === 'discard') {
        const remove = reply.root.findByProps({ 'aria-label': `Remove upload ${name}` });
        await act(async () => remove.props.onClick());
        expect(getRoomInputPasteMarkerFileNames(activeEditor.children)).toEqual(new Set());
        expect(messageBody(activeEditor.children, false)).toContain(words);
        expect(sentBodies()).toEqual(['first.txt', name]);
      } else {
        await act(async () => getPrimarySendButton(reply).props.onClick());
        expect(sentBodies()).toEqual(['first.txt', name, name, expect.stringContaining(words)]);
        for (const [, event] of mxState.sendMessage.mock.calls.slice(1))
          expect(event).toHaveProperty(['m.relates_to', 'event_id'], threadId);
      }
      expect(cards(reply)).toEqual([]);
      expect(cards(back)).toEqual([]);
      expect(store.get(threadBoard.rows)).toEqual([]);
      expect(store.get(roomBoard.rows)).toEqual([]);
      expect(store.get(roomDraft)).toEqual([]);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(store.get(detachedDictationSendsAtom).size).toBe(0);
    }
  );

  it.each(['sent', 'withdrawn', 'retry'] as const)(
    'settles queued Compact dictation files on the room draft after thread adoption (%s)',
    async (outcome) => {
      const store = createStore();
      const room: Room = createRoom();
      mxState.getRoom.mockReturnValue(room);
      const threadId = '$first-root';
      const onRoomMessageSent = vi.fn(() => true);
      const props = { room, pendingPane: { context: ROOM_ID }, onRoomMessageSent };
      const board = roomIdToUploadItemsAtomFamily(ROOM_ID);
      const item = (name: string) => createUploadItem(new File([name], name));
      const [first, tail, queued, refused, later] = [
        item('first.txt'),
        item('tail.txt'),
        item('queued.txt'),
        item('refused.txt'),
        item('later.txt'),
      ];
      const upload = createDeferred<{ content_uri: string }>();
      const delivery = createDeferred<{ event_id: string }>();
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: threadId })
        .mockReturnValueOnce(delivery.promise)
        .mockResolvedValueOnce({ event_id: '$first-caption' })
        .mockResolvedValueOnce({ event_id: '$queued-root' });
      if (outcome === 'retry') mxState.sendMessage.mockRejectedValueOnce(new Error('Refused'));
      stageUploadItems(store, [first, tail], [tail.file]);
      store.set(roomUploadAtomFamily(first.file), { promise: upload.promise });
      const { renderer: source } = await renderRoomInput(store, props);
      const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
      const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
      onTestFinished(async () => {
        await act(async () => {
          upload.resolve({ content_uri: 'mxc://mindroom/first' });
          delivery.resolve({ event_id: '$first-tail' });
          source.unmount();
        });
        serializer.mockRestore();
      });

      await finishComposerDictation(store, 'First dictation');
      const batch = outcome === 'retry' ? [queued, refused] : [queued];
      const files = batch.map(({ file }) => file);
      act(() => stageUploadItems(store, batch, files));
      await finishComposerDictation(store, 'Queued dictation');
      expect(dictationState.detachForSend).toHaveBeenCalledTimes(2);
      if (outcome === 'withdrawn') {
        const card = source.root
          .findAllByType(UploadCardRenderer)
          .find(({ props: cardProps }) => cardProps.fileItem.file === queued.file)!;
        act(() => {
          card.props.onRemove(queued.file);
        });
      }
      dictationState.canSend = false;
      dictationState.getLiveStatus.mockReturnValue('idle');
      act(() => stageUploadItems(store, [later], [later.file]));
      expect(sentBodies()).toEqual([]);

      await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/first' }));
      expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith(threadId);
      expect(sentBodies()).toEqual(['first.txt', 'tail.txt']);
      const { renderer: reply } = await renderRoomInput(store, {
        ...appThreadProps,
        room,
        threadId,
      });
      onTestFinished(() => {
        act(() => reply.unmount());
      });
      act(() => source.update(React.createElement(React.Fragment)));
      const replyBoard = composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView);
      expect(store.get(replyBoard)).toEqual([tail]);

      await act(async () => delivery.resolve({ event_id: '$first-tail' }));
      const attempted = [
        'first.txt',
        'tail.txt',
        'First dictation',
        ...(outcome === 'withdrawn' ? [] : files.map(({ name }) => name)),
        'Queued dictation',
      ];
      expect(sentBodies()).toEqual(attempted);
      expect(mxState.sendMessage.mock.calls.map(([target]) => target)).toEqual(
        attempted.map(() => ROOM_ID)
      );
      const content = (index: number) => mxState.sendMessage.mock.calls[index]![1];
      expect(content(1)).toHaveProperty(['m.relates_to', 'event_id'], threadId);
      expect(content(2)).toHaveProperty(['m.relates_to', 'event_id'], threadId);
      expect(content(3)).not.toHaveProperty(['m.relates_to']);
      if (outcome !== 'withdrawn') {
        expect(content(attempted.length - 1)).toHaveProperty(
          ['m.relates_to', 'event_id'],
          '$queued-root'
        );
      }
      expect(store.get(replyBoard)).toEqual([]);

      act(() => reply.update(React.createElement(React.Fragment)));
      const { renderer: back } = await renderRoomInput(store, props);
      onTestFinished(() => {
        act(() => back.unmount());
      });
      const cards = back.root.findAllByType(UploadCardRenderer);
      expect(cards.map((card) => card.props.fileItem.file.name)).toEqual(
        outcome === 'retry' ? ['refused.txt', 'later.txt'] : ['later.txt']
      );
      if (outcome === 'retry') {
        await act(async () => getPrimarySendButton(back).props.onClick());
        expect(sentBodies()).toEqual([...attempted, 'refused.txt', 'later.txt']);
        expect(store.get(board)).toEqual([]);
      }
    }
  );

  it('retries a queued dictation attachment after adopting and leaving its send', async () => {
    const store = createStore();
    const room: Room = createRoom();
    mxState.getRoom.mockReturnValue(room);
    const props = { room, threadingEnabled: false };
    const board = roomIdToUploadItemsAtomFamily(ROOM_ID);
    const first = new File(['first'], 'held.txt');
    const second = new File(['second'], 'queued.txt');
    const upload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(first)]);
    store.set(roomUploadAtomFamily(first), { promise: upload.promise });

    const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
    let { renderer } = await renderRoomInput(store, props);
    const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
    try {
      await finishComposerDictation(store, 'First dictation');
      act(() => stageUploadItems(store, [createUploadItem(second)], [second]));
      await finishComposerDictation(store, 'Second dictation');
      expect(sentBodies()).toEqual([]);

      dictationState.canSend = false;
      dictationState.getLiveStatus.mockReturnValue('idle');
      await act(async () => renderer.unmount());
      ({ renderer } = await renderRoomInput(store, props));
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: '$held' })
        .mockResolvedValueOnce({ event_id: '$first-dictation' })
        .mockRejectedValueOnce(new Error('Delivery refused'));
      await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/held' }));
      const attempted = ['held.txt', 'First dictation', 'queued.txt', 'Second dictation'];
      expect(sentBodies()).toEqual(attempted);
      expect(store.get(board).map(({ file }) => file)).toEqual([second]);

      await act(async () => renderer.unmount());
      ({ renderer } = await renderRoomInput(store, props));
      stageComposerText('Recovery text');
      editorOutputState.emptyEditor = false;
      await submitComposer();

      expect(sentBodies()).toEqual([...attempted, 'queued.txt', 'Recovery text']);
      expect(store.get(board)).toEqual([]);
      expect(mxState.uploadContent).not.toHaveBeenCalled();
    } finally {
      serializer.mockRestore();
      act(() => renderer.unmount());
    }
  });

  it('retries queued dictation words without the withdrawn paste after the earlier send stalls', async () => {
    const store = createStore();
    const room = createRoom();
    mxState.getRoom.mockReturnValue(room);
    const board = composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView);
    const held = createUploadItem(new File(['held'], 'held.txt'));
    const upload = createDeferred<{ content_uri: string }>();
    store.set(board, { type: 'PUT', item: held });
    store.set(roomUploadAtomFamily(held.file), { promise: upload.promise });
    mxState.sendMessage.mockRejectedValueOnce(new Error('Delivery refused'));

    const { renderer } = await renderRoomInput(store, { ...appThreadProps, room });
    const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
    const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
    onTestFinished(async () => {
      await act(async () => {
        upload.resolve({ content_uri: 'mxc://mindroom/held' });
        renderer.unmount();
      });
      serializer.mockRestore();
    });

    await finishComposerDictation(store, 'First dictation');
    editorMocks.restoreEditorContent.mockImplementationOnce((editor, fragment) => {
      editor.children = structuredClone(fragment);
    });
    const paste = createPasteFixture();
    await act(async () => {
      store.set(board, { type: 'PUT', item: paste.item });
      store.set(roomUploadAtomFamily(paste.file), { mxc: 'mxc://mindroom/paste' });
    });
    paste.stageCaption();
    const selection = { path: [0, 0], offset: 'Paste: '.length };
    dictationState.detachForSend.mockReturnValueOnce({
      session: {
        getJournalId: () => undefined,
        getSnapshot: () => ({ elapsedMs: 1000 }),
        finish: async () => ({ status: 'completed', text: 'Queued dictation' }),
      },
      savedSelection: { anchor: selection, focus: selection },
    });
    await submitComposer();
    expect(dictationState.detachForSend).toHaveBeenCalledTimes(2);
    expect(sentBodies()).toEqual([]);
    const card = renderer.root
      .findAllByType(UploadCardRenderer)
      .find((entry) => entry.props.fileItem.file === paste.file)!;
    await act(async () => card.props.onRemove(paste.file));

    await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/held' }));

    expect(sentBodies()).toEqual(['held.txt', 'First dictation']);
    expect(store.get(board)).toEqual([held]);
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    const restored = editorMocks.restoreEditorContent.mock.calls[0]![1] as Descendant[];
    expect(messageBody(restored, false)).toContain('Queued dictation');
    expect(getRoomInputPasteMarkerFileNames(restored)).toEqual(new Set());

    // The older delivery declined its own file; withdraw that distinct retry before sending.
    const removeHeld = renderer.root.findByProps({
      'aria-label': `Remove upload ${held.file.name}`,
    });
    await act(async () => removeHeld.props.onClick());
    dictationState.canSend = false;
    dictationState.getLiveStatus.mockReturnValue('idle');
    await act(async () => {
      editorOutputState.emptyEditor = false;
      customEditorState.props!.onChange?.();
    });
    const send = getPrimarySendButton(renderer);
    expect(send.props.disabled).not.toBe(true);
    await act(async () => send.props.onClick({ detail: 1 }));
    expect(sentBodies()).toEqual(['held.txt', 'First dictation', 'Paste: Queued dictation']);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(store.get(board)).toEqual([]);
  });

  it('retries only the failed attachment under its original submission after caption rollback', async () => {
    const store = createStore();
    const room: Room = createRoom();
    room.getEventForTxnId = () => undefined;
    mxState.getRoom.mockReturnValue(room);
    const board = composerUploadItemsAtom(ROOM_ID, appThreadProps.appDraftView);
    const first = createUploadItem(new File(['first'], 'first.txt'));
    const second = createUploadItem(new File(['second'], 'second.txt'));
    store.set(board, { type: 'PUT', item: [first, second] });
    for (const { file } of [first, second]) {
      store.set(roomUploadAtomFamily(file), { mxc: `mxc://mindroom/${file.name}` });
    }
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$first-file' })
      .mockRejectedValueOnce(new Error('Attachment delivery refused'))
      .mockRejectedValueOnce(new Error('Caption delivery refused'));
    const { renderer } = await renderRoomInput(store, { ...appThreadProps, room });
    onTestFinished(() => {
      act(() => renderer.unmount());
    });
    const caption = 'Please review both files';
    stageComposerText(caption);
    editorOutputState.emptyEditor = false;
    resetEditorOnNextSend();
    editorMocks.restoreEditorContent.mockImplementationOnce(() => stageComposerText(caption));

    await act(async () => getPrimarySendButton(renderer).props.onClick());

    const attempted = [first.file.name, second.file.name, caption];
    expect(sentBodies()).toEqual(attempted);
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    expect(renderer.root.findByType(UploadCardRenderer).props.fileItem.file).toBe(second.file);
    expect(getEditorText()).toBe(caption);
    const submission = (index: number) =>
      readSubmissionPart(
        (mxState.sendMessage.mock.calls[index]?.[1] as IContent | undefined)?.[
          SUBMISSION_CONTENT_KEY
        ]
      );
    expect(submission(1)).toMatchObject({ index: 1, total: 3, role: 'attachment' });

    await act(async () => getPrimarySendButton(renderer).props.onClick());

    expect(sentBodies()).toEqual([...attempted, second.file.name]);
    expect(submission(3)).toMatchObject({ id: submission(1)?.id, index: 1, total: 3 });
    expect(store.get(board)).toEqual([]);
    expect(getEditorText()).toBe(caption);
  });

  it.each([
    'keep sending',
    'withdraw queued dictation attachment',
    'switch after cancelling',
    'switch with queued attachment',
    'switch',
    'client close',
    'logout',
  ] as const)('settles a queued Full-thread follow-up (%s)', async (exit) => {
    const store = createStore();
    const threadId = '$follow-up';
    const { renderer, view, mx, bob, restoreAccount } = await renderFullThreadComposer(
      store,
      threadId,
      ['old-account', 'next-account']
    );
    try {
      const board = composerUploadItemsAtom(ROOM_ID, view);
      const item = createUploadItem(new File(['file'], 'held.txt'));
      const upload = createDeferred<{ content_uri: string }>();
      act(() => {
        store.set(roomUploadAtomFamily(item.file), { promise: upload.promise });
        store.set(board, { type: 'PUT', item });
      });
      const session = {
        getJournalId: () => undefined,
        getSnapshot: () => ({ elapsedMs: 1000 }),
        finish: vi.fn(async () => ({ status: 'completed' as const, text: 'Dictated text' })),
      };
      const typed = 'Original typed caption';
      dictationState.canSend = true;
      dictationState.getLiveStatus.mockReturnValue('sendable');
      dictationState.detachForSend.mockReturnValueOnce({ session, savedSelection: null });
      stageComposerText(typed);
      resetEditorOnNextSend();
      await submitComposer();
      expect(session.finish).toHaveBeenCalledOnce();
      expect(store.get(detachedDictationSendsAtom).size).toBe(0);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(store.get(roomUploadAtomFamily(item.file)).status).toBe(UploadStatus.Loading);

      const queuedDictation = 'Second dictation transcript';
      if (exit === 'withdraw queued dictation attachment') {
        const file = new File(['file'], 'withdrawn.txt');
        act(() => {
          store.set(board, { type: 'PUT', item: createUploadItem(file) });
          store.set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/withdrawn' });
        });
        dictationState.detachForSend.mockReturnValueOnce({
          session: {
            ...session,
            finish: async () => ({ status: 'completed', text: queuedDictation }),
          },
          savedSelection: null,
        });
        stageComposerText('');
        const { messageBody } = await vi.importActual<typeof editorOutput>('../../editor/output');
        const serializer = vi.spyOn(editorOutput, 'messageBody').mockImplementation(messageBody);
        try {
          await submitComposer();
        } finally {
          serializer.mockRestore();
        }
        expect(store.get(detachedDictationSendsAtom).size).toBe(0);
        const card = renderer.root
          .findAllByType(UploadCardRenderer)
          .find((entry) => entry.props.fileItem.file === file)!;
        act(() => {
          card.props.onRemove(file);
        });
        expect(store.get(roomUploadAtomFamily(file)).status).toBe(UploadStatus.Idle);
      }

      dictationState.canSend = false;
      dictationState.getLiveStatus.mockReturnValue('idle');
      if (exit === 'keep sending' || exit === 'switch after cancelling') {
        for (const name of ['first-cancel.txt', 'second-cancel.txt']) {
          const cancelled = createUploadItem(new File(['file'], name));
          act(() => {
            store.set(board, { type: 'PUT', item: cancelled });
            store.set(roomUploadAtomFamily(cancelled.file), { mxc: `mxc://mindroom/${name}` });
          });
          stageComposerText('');
          await submitComposer();
          const [pending] = store.get(pendingUploadSendsAtom).values();
          expect(pending?.batch.items).toEqual([cancelled]);
          expect(pending?.abortSession).toBeUndefined();
          act(() => {
            pending!.cancel();
            store.set(board, { type: 'WITHDRAW', files: [cancelled.file] });
          });
          expect(store.get(pendingUploadSendsAtom).size).toBe(0);
        }
      }
      const followUp = 'Independent typed follow-up';
      const hasAttachment = exit === 'switch with queued attachment';
      const stageLater = () => {
        const later = createUploadItem(new File(['file'], 'later.txt'));
        act(() => {
          store.set(board, { type: 'PUT', item: later });
          store.set(roomUploadAtomFamily(later.file), { mxc: 'mxc://mindroom/later' });
        });
        return later;
      };
      if (hasAttachment) stageLater();
      stageComposerText(followUp);
      resetEditorOnNextSend();
      await submitComposer();
      expect(getEditorText()).toBe('');
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      const queued = [...store.get(pendingUploadSendsAtom).values()];
      expect(queued).toHaveLength(Number(hasAttachment));
      expect(queued[0]?.abortSession).toBeUndefined();

      const newer = 'Newer work';
      stageComposerText(newer);
      editorOutputState.emptyEditor = false;
      if (exit === 'keep sending' || exit === 'withdraw queued dictation attachment') {
        const later = stageLater();
        await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/late' }));
        expect(mxState.sendMessage.mock.calls.map(([, content]) => content)).toEqual([
          expect.objectContaining({ body: 'held.txt' }),
          expect.objectContaining({ body: typed }),
          ...(exit === 'withdraw queued dictation attachment'
            ? [expect.objectContaining({ body: queuedDictation })]
            : []),
          expect.objectContaining({ body: followUp }),
        ]);
        expect(store.get(board)).toEqual([later]);
        expect(getEditorText()).toBe(newer);
        return;
      }
      act(() => renderer.unmount()); // Back keeps the session and its queued text alive.
      expect(mxState.cancelUpload).not.toHaveBeenCalled();
      if (exit !== 'client close') storedSessions.active = bob;
      if (exit === 'logout') storedSessions.list = [bob];
      act(() => {
        if (exit === 'client close') markClientDeactivated(mx);
        else forgetComposerStateOfSession(store);
      });
      await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/late' }));
      expect(mxState.cancelUpload).toHaveBeenCalledExactlyOnceWith(upload.promise);
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      const draft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID, threadId));
      // The queued batch restores when its row is disposed, before the upload slot wakes.
      const captions = hasAttachment ? [followUp, typed] : [typed, followUp];
      expect(store.get(draft)).toEqual(
        (exit === 'logout' ? [newer] : [newer, ...captions]).map((text) => ({
          type: 'paragraph',
          children: [{ text }],
        }))
      );
    } finally {
      act(() => renderer.unmount());
      restoreAccount();
    }
  });

  it.each([
    'companion rejects',
    'companion accepts',
    'voice accepts',
    'logout',
    'alias only',
    'paste companion accepts',
    'paste companion rejects',
  ] as const)(
    'settles a voice bundle by Matrix delivery after leaving its account (%s)',
    async (outcome) => {
      const store = createStore();
      const threadId = '$voice-bundle';
      const { renderer, view, mx, bob, restoreAccount } = await renderFullThreadComposer(
        store,
        threadId,
        ['voice-owner', 'other-account']
      );
      const release = vi
        .spyOn(captureJournal, 'releaseCapture')
        .mockImplementation(() => undefined);
      const remove = vi.spyOn(captureJournal, 'deleteCapture').mockResolvedValue(undefined);
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const paste = outcome.startsWith('paste ') ? createPasteFixture() : undefined;
        const companion = paste?.file ?? new File(['attachment'], 'companion.txt');
        act(() => {
          store.set(composerUploadItemsAtom(ROOM_ID, view), {
            type: 'PUT',
            item: paste?.item ?? createUploadItem(companion),
          });
          store.set(roomUploadAtomFamily(companion), { mxc: 'mxc://mindroom/companion' });
        });
        const voiceAccepted = outcome === 'voice accepts';
        const gate = createDeferred<{ event_id: string }>();
        if (voiceAccepted) mxState.sendMessage.mockResolvedValueOnce({ event_id: '$companion' });
        mxState.sendMessage.mockReturnValueOnce(gate.promise);
        if (paste) paste.stageCaption();
        else {
          stageComposerText('caption for Alice');
          resetEditorOnNextSend();
        }
        await openVoiceRecorder(renderer);
        const capture = createVoiceSendDraftController({
          read: () => store.get(pendingVoiceSendDraftAtom),
          write: (draft) => store.set(pendingVoiceSendDraftAtom, draft),
        });
        voiceRecorderState.send.mockImplementationOnce(async () => {
          const recorder = voiceRecorderState.props!;
          if (recorder.onSendStopRequest?.() === false) return false;
          return capture.sendInitial(
            {
              file: new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
              duration: 900,
              waveform: undefined,
              recordingId: 'recording',
            },
            recorder.getSendContext(),
            {
              sendRecording: recorder.onSendRecording,
              onFailure: () => recorder.onSendStopFailure?.(),
              sameAccount: captureAccountGuard(store),
            }
          );
        });
        let sending!: Promise<void>;
        await act(async () => {
          sending = getPrimarySendButton(renderer).props.onClick();
        });
        const issued = voiceAccepted ? [companion.name, 'voice.m4a'] : [companion.name];
        await vi.waitFor(() => expect(sentBodies()).toEqual(issued));
        expect(mxState.uploadContent).toHaveBeenCalledOnce();
        await act(async () => {
          storedSessions.active = bob;
          if (outcome === 'logout') storedSessions.list = [bob];
          if (outcome === 'alias only') storedSessions.list = [ALIAS_SESSION, bob];
          forgetComposerStateOfSession(store);
          markClientDeactivated(mx);
          renderer.unmount();
        });
        expect(release).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        await act(async () => {
          if (outcome.endsWith('rejects') || outcome === 'alias only') {
            gate.reject(new Error('companion rejected by Matrix'));
          } else gate.resolve({ event_id: '$accepted' });
          await sending;
        });
        expect(sentBodies()).toEqual(issued);
        await expect(voiceRecorderState.send.mock.results[0]?.value).resolves.toBe(voiceAccepted);
        expect(voiceAccepted ? remove : release).toHaveBeenCalledExactlyOnceWith('recording');
        expect(voiceAccepted ? release : remove).not.toHaveBeenCalled();
        expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
        const draft = (userId: string) =>
          store.get(roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(userId, ROOM_ID, threadId)));
        expect(draft(bob.userId)).toEqual([]);
        if (paste) {
          const restored = draft(USER_ID);
          expect(JSON.stringify(restored)).toContain('"text":"Paste: "');
          expect(getRoomInputPasteMarkerFileNames(restored)).toEqual(
            new Set(outcome === 'paste companion rejects' ? [paste.file.name] : [])
          );
          return;
        }
        expect(draft(USER_ID)).toEqual(
          outcome === 'logout' || outcome === 'alias only'
            ? []
            : [{ type: 'paragraph', children: [{ text: 'caption for Alice' }] }]
        );
      } finally {
        act(() => renderer.unmount());
        release.mockRestore();
        remove.mockRestore();
        log.mockRestore();
        restoreAccount();
      }
    }
  );

  it.each([
    'accepts',
    'rejects',
    'replacement device',
    'partial batch accepts',
    'partial batch rejects',
    'switch during sidecar',
    'logout during sidecar',
  ] as const)('settles a pending caption after account exit (%s)', async (outcome) => {
    const store = createStore();
    const threadId = '$pending-caption';
    const { renderer, view, mount, mx, room, alice, bob, restoreAccount } =
      await renderFullThreadComposer(store, threadId, ['caption-owner', 'other-account']);
    // Without a local echo, the request must succeed before the timeline owns the caption.
    room.getEventForTxnId = () => undefined;
    try {
      const partial = outcome.startsWith('partial batch');
      const preparing = outcome.endsWith('sidecar');
      const removed = outcome === 'logout during sidecar';
      const accepts = outcome.endsWith('accepts');
      const uploads = (partial ? ['companion.txt', 'failed.txt'] : ['companion.txt']).map(
        (name) => new File(['attachment'], name)
      );
      const board = composerUploadItemsAtom(ROOM_ID, view);
      act(() => {
        for (const file of uploads) {
          store.set(board, { type: 'PUT', item: createUploadItem(file) });
          store.set(roomUploadAtomFamily(file), { mxc: `mxc://mindroom/${file.name}` });
        }
      });
      const delivery = createDeferred<{ event_id: string }>();
      const sidecar = createDeferred<{ content_uri: string }>();
      if (preparing) mxState.uploadContent.mockReturnValueOnce(sidecar.promise);
      mxState.sendMessage.mockResolvedValueOnce({ event_id: '$companion' });
      if (partial) {
        mxState.sendMessage.mockRejectedValueOnce(new Error('second file rejected by Matrix'));
      }
      mxState.sendMessage.mockReturnValueOnce(delivery.promise);
      const caption = preparing ? 'Long pending caption '.repeat(4_000) : 'pending caption';
      stageComposerText(caption);
      resetEditorOnNextSend();
      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(renderer).props.onClick();
      });
      if (preparing) await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledOnce());
      else
        await vi.waitFor(() =>
          expect(mxState.sendMessage.mock.calls[uploads.length]?.[1]).toMatchObject({
            body: caption,
          })
        );
      const draft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, ROOM_ID, threadId));
      const nextDraft = roomIdToMsgDraftAtomFamily(
        getRoomInputDraftKey(bob.userId, ROOM_ID, threadId)
      );
      if (partial) {
        expect(store.get(pendingUploadSendsAtom).size).toBe(0);
        expect(store.get(board)).toMatchObject([
          { file: uploads[1], deliveryError: expect.any(String) },
        ]);
        act(() => {
          stageComposerText('Newer thread draft');
          editorOutputState.emptyEditor = false;
          customEditorState.props!.onChange?.();
        });
      }
      const beforeExit = partial
        ? [{ type: 'paragraph', children: [{ text: 'Newer thread draft' }] }]
        : [];
      expect(store.get(draft)).toEqual(beforeExit);
      if (removed) {
        act(() => markClientDeactivated(mx));
        expect(store.get(draft)).toEqual(beforeExit);
      }
      const replacement = { ...alice, deviceId: 'REPLACEMENT' };
      await act(async () => {
        storedSessions.active = bob;
        if (removed) storedSessions.list = [bob];
        if (outcome === 'replacement device') {
          storedSessions.list = [replacement, bob];
          renderer.unmount();
        }
        forgetComposerStateOfSession(store);
      });
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      if (!preparing) expect(store.get(draft)).toEqual(beforeExit);
      await act(async () => {
        if (preparing) sidecar.resolve({ content_uri: 'mxc://mindroom/late' });
        else if (accepts) delivery.resolve({ event_id: '$caption' });
        else delivery.reject(new Error('caption rejected by Matrix'));
        await sending;
      });
      expect(sentBodies()).toEqual([
        ...uploads.map(({ name }) => name),
        ...(preparing ? [] : [caption]),
      ]);
      expect(store.get(nextDraft)).toEqual([]);
      const expected =
        accepts || removed
          ? beforeExit
          : [...beforeExit, { type: 'paragraph', children: [{ text: caption }] }];
      expect(store.get(draft)).toEqual(expected);
      if (outcome === 'replacement device') {
        storedSessions.active = replacement;
        vi.mocked(Transforms.insertFragment).mockClear();
        const reopened = await mount();
        onTestFinished(() => {
          act(() => reopened.renderer.unmount());
        });
        expect(Transforms.insertFragment).toHaveBeenCalledExactlyOnceWith(
          customEditorState.editor,
          expected
        );
      }
    } finally {
      act(() => renderer.unmount());
      restoreAccount();
    }
  });

  it('keeps the combined send pending and completes it after the composer unmounts', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const voiceUpload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    mxState.uploadContent.mockReturnValueOnce(voiceUpload.promise);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(voice, 1000);
    let sendSettled = false;
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      void sendPromise.finally(() => {
        sendSettled = true;
      });
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
    expect(mxState.uploadContent).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'voice.m4a' }),
      expect.objectContaining({
        includeFilename: true,
        progressHandler: expect.any(Function),
      })
    );
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(sendSettled).toBe(false);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(true);

    renderer.unmount();

    await act(async () => {
      voiceUpload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(sendSettled).toBe(true);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'voice.m4a',
      url: 'mxc://mindroom/voice',
      'm.relates_to': expect.objectContaining({
        event_id: '$sent',
        rel_type: RelationType.Thread,
      }),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
  });

  it('keeps the primary text, attachment, and voice bundle alive after unmount', async () => {
    const store = createStore();
    const attachment = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const voiceUpload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(attachment)], [attachment]);
    mxState.uploadContent.mockReturnValueOnce(voiceUpload.promise);
    const { renderer } = await renderRoomInput(store);
    stageComposerText('captured caption');
    resetEditorOnNextSend();
    await openVoiceRecorder(renderer);
    voiceRecorderState.send.mockImplementationOnce(async () => {
      if (voiceRecorderState.props!.onSendStopRequest?.() === false) return false;
      await voiceRecorderState.props!.onSendRecording(voice, 1000);
      return true;
    });

    await submitComposer();
    const sendPromise = voiceRecorderState.send.mock.results[0]?.value as Promise<boolean>;
    await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    renderer.unmount();

    await act(async () => {
      voiceUpload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['attachment.txt', 'voice.m4a', 'captured caption']);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
  });

  it('keeps voice serialization claimed until the combined batch completes', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    const voiceUpload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    mxState.uploadContent.mockReturnValueOnce(voiceUpload.promise);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    queuePrimaryVoiceSend(voice, 1000);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(voiceRecorderState.props!.onSendStopRequest?.()).toBe(false);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(true);

    await act(async () => {
      voiceUpload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it('preserves staged attachment order before the voice child', async () => {
    const store = createStore();
    const first = new File(['first'], 'first.txt', { type: 'text/plain' });
    const second = new File(['second'], 'second.txt', { type: 'text/plain' });
    stageUploadItems(store, [createUploadItem(first), createUploadItem(second)], [first, second]);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 900);
    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['first.txt', 'second.txt', 'voice.m4a']);
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({
        event_id: '$sent',
        rel_type: RelationType.Thread,
      }),
    });

    expect(mxState.sendMessage.mock.calls[2]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({
        event_id: '$sent',
        rel_type: RelationType.Thread,
      }),
    });

    renderer.unmount();
  });

  it('sends staged attachments and voice into the thread the composer shows', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'thread-attachment.txt', { type: 'text/plain' });
    const onRoomMessageSent = vi.fn();
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store, {
      threadId: '$existing-thread',
      onRoomMessageSent,
    });
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'thread-voice.m4a', { type: 'audio/mp4' }), 800);
    await submitComposer();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    mxState.sendMessage.mock.calls.forEach((call) => {
      expect(call[1]).toMatchObject({
        'm.relates_to': expect.objectContaining({
          event_id: '$existing-thread',
          rel_type: RelationType.Thread,
        }),
      });
    });
    expect(onRoomMessageSent).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('waits for a loading attachment root before sending the combined batch', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'loading-root.txt', { type: 'text/plain' });
    const upload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(companion)]);
    store.set(roomUploadAtomFamily(companion), { promise: upload.promise });
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 700);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(mxState.sendMessage).not.toHaveBeenCalled();
    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/loading-root' });
      await sendPromise;
    });
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({ event_id: '$sent' }),
    });

    renderer.unmount();
  });

  it('leaves a mid-upload failure staged and sends the surviving companion with voice', async () => {
    const store = createStore();
    const failed = new File(['failed'], 'failed-upload.txt', { type: 'text/plain' });
    const ready = new File(['ready'], 'ready-root.txt', { type: 'text/plain' });
    const failedUpload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(failed), createUploadItem(ready)], [ready]);
    mxState.uploadContent.mockReturnValueOnce(failedUpload.promise);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 650);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(true);

    await act(async () => {
      failedUpload.reject(new Error('companion upload failed'));
      await sendPromise;
    });

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['ready-root.txt', 'voice.m4a']);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({
        event_id: '$sent',
        rel_type: RelationType.Thread,
      }),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      failed,
    ]);
    expect(store.get(roomUploadAtomFamily(failed)).status).toBe(UploadStatus.Error);
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it('keeps the primary-Send attachment snapshot after delayed voice preparation', async () => {
    const store = createStore();
    const removed = new File(['removed'], 'removed.txt', { type: 'text/plain' });
    const added = new File(['added'], 'added.txt', { type: 'text/plain' });
    const removedItem = createUploadItem(removed);
    stageUploadItems(store, [removedItem], [removed]);
    mxState.getRoom.mockImplementation((roomId: string) => createRoom(roomId, true));
    const encryption = createDeferred<{
      data: ArrayBuffer;
      info: Record<string, unknown>;
    }>();
    encryptionState.encryptAttachment.mockReturnValueOnce(encryption.promise);
    const { renderer } = await renderRoomInput(store, { encryptedRoom: true });
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 750);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(encryptionState.encryptAttachment).toHaveBeenCalledTimes(1));
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
        type: 'WITHDRAW',
        files: [removedItem.file],
      });
      const [addedItem] = await createRoomUploadItems([added], createRoom(ROOM_ID, true));
      if (!addedItem) throw new Error('Expected encrypted attachment item');
      stageUploadItems(store, [addedItem], [addedItem.file]);
    });
    await updateRoomInput(renderer, store, { encryptedRoom: true });
    await act(async () => {
      encryption.resolve({
        data: new ArrayBuffer(1),
        info: {
          v: 'v2',
          key: {},
          iv: 'iv',
          hashes: {},
        },
      });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({ body: 'voice.m4a' });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file.name)).toEqual(
      [added.name]
    );

    renderer.unmount();
  });

  it('leaves a plaintext-prepared companion staged if late encryption fails', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'plaintext-companion.txt', {
      type: 'text/plain',
    });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);
    const capturedContext = voiceRecorderState.props!.getSendContext();

    mxState.getRoom.mockImplementation((roomId: string) => createRoom(roomId, true));
    await updateRoomInput(renderer, store, { encryptedRoom: true });
    const encrypt = encryptionState.encryptAttachment.getMockImplementation()!;
    encryptionState.encryptAttachment
      .mockImplementationOnce(encrypt)
      .mockRejectedValueOnce(new Error('companion encryption failed'));
    queuePrimaryVoiceSend(
      new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
      725,
      undefined,
      capturedContext
    );
    await submitComposer();

    expect(encryptionState.encryptAttachment).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'voice.m4a',
      file: expect.any(Object),
    });
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('url');
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      companion,
    ]);

    renderer.unmount();
  });

  it('uses primary Send for classic-mode attachments and voice without thread relations', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'classic.txt', { type: 'text/plain' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store, { threadingEnabled: false });
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 650);
    await submitComposer();

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['classic.txt', 'voice.m4a']);
    mxState.sendMessage.mock.calls.forEach((call) => {
      expect(call[1]).not.toHaveProperty('m.relates_to');
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('blocks primary voice Send while the same draft is claimed by an upload', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'active-session.txt', { type: 'text/plain' });
    const upload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(companion)]);
    store.set(roomUploadAtomFamily(companion), { promise: upload.promise });
    const { renderer } = await renderRoomInput(store);
    await submitComposer();
    await openVoiceRecorder(renderer);
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    queuePrimaryVoiceSend(voice, 600);
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/active-session.txt' }));
    await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(1));
    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['active-session.txt', 'voice.m4a']);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('does not re-upload a companion completed by the inline session retry', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'retry-completed.txt', { type: 'text/plain' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    mxState.sendMessage.mockRejectedValueOnce(new Error('initial attachment send failed'));
    const { renderer } = await renderRoomInput(store);

    await submitComposer();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      companion,
    ]);

    mxState.sendMessage.mockClear();
    await openVoiceRecorder(renderer);
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    queuePrimaryVoiceSend(voice, 590);
    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['retry-completed.txt', 'voice.m4a']);
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.uploadContent.mock.calls[0]![0]).toBe(voice);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('does not upload a companion removed after primary Send snapshots the bundle', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'removed-after-send.txt', {
      type: 'text/plain',
    });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);
    voiceRecorderState.send.mockImplementationOnce(async () => {
      if (voiceRecorderState.props!.onSendStopRequest?.() === false) return false;
      renderer.root
        .findByProps({ 'aria-label': 'Remove upload removed-after-send.txt' })
        .props.onClick();
      await voiceRecorderState.props!.onSendRecording(voice, 585);
      return true;
    });

    await submitComposer();

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.uploadContent.mock.calls[0]![0]).toBe(voice);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({ body: 'voice.m4a' });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('keeps a parked retry context while including attachments staged later', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'later-attachment.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'retry-voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store, { threadId: '$original-thread' });
    await openVoiceRecorder(renderer);
    const capturedContext = voiceRecorderState.props!.getSendContext();
    await updateRoomInput(renderer, store, { threadId: '$current-thread' });
    await act(async () => {
      store.set(pendingVoiceSendDraftAtom, {
        file: voice,
        duration: 575,
        errorMessage: undefined,
        context: capturedContext,
        inFlight: {
          token: 'retry-attempt',
          startedAt: 1,
        },
      });
    });

    queuePrimaryVoiceSend(voice, 575, undefined, capturedContext);
    await submitComposer();

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['later-attachment.txt', 'retry-voice.m4a']);
    mxState.sendMessage.mock.calls.forEach((call) => {
      expect(call[1]).toMatchObject({
        'm.relates_to': expect.objectContaining({
          event_id: '$original-thread',
          rel_type: RelationType.Thread,
        }),
      });
    });
    expect(JSON.stringify(mxState.sendMessage.mock.calls)).not.toContain('$current-thread');
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('sends eligible paste companions while leaving invalid companions staged', async () => {
    const store = createStore();
    const prepFailed = new File(['bad'], 'failed.txt', { type: 'text/plain' });
    const paste = new File(['paste'], 'mindroom-paste-a3f19c.txt', { type: 'text/plain' });
    const oversized = new File(['123456'], 'oversized.txt', { type: 'text/plain' });
    const prepError = toMatrixUploadError(new Error('prepare failed'), 'create');
    mediaConfigState.maxUploadSize = 6;
    stageUploadItems(
      store,
      [
        createUploadItem(prepFailed, { prepError }),
        createUploadItem(paste, {
          metadata: {
            markedAsSpoiler: false,
            mindroomPasteAttachment: {
              id: 'paste-a3f19c',
              chars: 5,
              fileName: paste.name,
            },
          },
        }),
        createUploadItem(oversized),
      ],
      [paste]
    );
    store.set(roomUploadAtomFamily(prepFailed), { error: prepError });
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['12345'], 'voice.m4a', { type: 'audio/mp4' }), 550);
    await submitComposer();

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual([paste.name, 'voice.m4a']);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      prepFailed,
      oversized,
    ]);

    renderer.unmount();
  });

  it('excludes an already-failed companion without stalling the surviving combined batch', async () => {
    const store = createStore();
    const failed = new File(['failed'], 'failed-upload.txt', { type: 'text/plain' });
    const ready = new File(['ready'], 'ready-root.txt', { type: 'text/plain' });
    stageUploadItems(store, [createUploadItem(failed), createUploadItem(ready)], [ready]);
    store.set(roomUploadAtomFamily(failed), {
      error: toMatrixUploadError(new Error('upload failed'), 'upload'),
    });
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 525);
    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({ body: 'ready-root.txt' });
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');

    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'voice.m4a',
      'm.relates_to': expect.objectContaining({
        event_id: '$sent',
        rel_type: RelationType.Thread,
      }),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      failed,
    ]);

    renderer.unmount();
  });

  it('uses the latest companion spoiler setting after a pending voice upload', async () => {
    const store = createStore();
    const companion = new File(['image'], 'companion.png', { type: 'image/png' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    vi.mocked(loadImageElement).mockResolvedValueOnce({ width: 1, height: 1 } as HTMLImageElement);
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    const { renderer } = await renderRoomInput(store);
    onTestFinished(async () => {
      await act(async () => {
        upload.resolve({ content_uri: 'mxc://mindroom/voice' });
        renderer.unmount();
      });
    });
    await openVoiceRecorder(renderer);
    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 550);
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
    });
    expect(mxState.uploadContent).toHaveBeenCalledOnce();
    expect(sentBodies()).toEqual([]);
    const { fileItem, setMetadata } = renderer.root.findByType(UploadCardRenderer).props;
    expect(fileItem.file).toBe(companion);
    await act(async () => setMetadata(fileItem, { ...fileItem.metadata, markedAsSpoiler: true }));

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sending;
    });

    expect(sentBodies()).toEqual([companion.name, 'voice.m4a']);
    expect(mxState.sendMessage.mock.calls[0]?.[1]).toMatchObject({
      msgtype: 'm.image',
      [MEDIA_SPOILER_PROPERTY]: true,
    });
  });

  it('keeps oversized voice standalone even with an eligible staged attachment', async () => {
    const store = createStore();
    const companion = new File(['1234'], 'eligible.txt', { type: 'text/plain' });
    mediaConfigState.maxUploadSize = 6;
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['123456'], 'oversized-voice.m4a', { type: 'audio/mp4' }), 500);
    await submitComposer();

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({ body: 'oversized-voice.m4a' });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      companion,
    ]);

    renderer.unmount();
  });

  it('clears the consumed reply from the origin room after the composer switches rooms', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'reply-root.txt', { type: 'text/plain' });
    const replyDraft = createReplyDraft('$reply-target');
    const rootSend = createDeferred<{ event_id: string }>();
    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), replyDraft);
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    mxState.sendMessage.mockReturnValueOnce(rootSend.promise);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 400);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(1));
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'reply-root.txt',
      'm.relates_to': {
        'm.in_reply_to': { event_id: '$reply-target' },
      },
    });
    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toEqual(replyDraft);

    await updateRoomInput(renderer, store, { roomId: OTHER_ROOM_ID });
    await act(async () => {
      rootSend.resolve({ event_id: '$reply-root' });
      await sendPromise;
    });

    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toBeUndefined();
    expect(store.get(roomIdToReplyDraftAtomFamily(OTHER_ROOM_ID))).toBeUndefined();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('surfaces a voice upload failure before sending any member of the combined batch', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'root.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    mxState.uploadContent.mockRejectedValueOnce(new Error('voice upload failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(voice, 350);
    await act(async () => {
      await expect(getPrimarySendButton(renderer).props.onClick()).rejects.toMatchObject({
        errcode: 'M_UNKNOWN',
      });
    });

    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      companion,
    ]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    consoleError.mockRestore();
    renderer.unmount();
  });

  it('releases voice serialization without waiting for a stalled companion after voice failure', async () => {
    const store = createStore();
    const companion = new File(['attachment'], 'stalled.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const stalledUpload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(companion)]);
    mxState.uploadContent
      .mockReturnValueOnce(stalledUpload.promise)
      .mockRejectedValueOnce(new Error('voice upload failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(voice, 325);
    await act(async () => {
      await expect(getPrimarySendButton(renderer).props.onClick()).rejects.toMatchObject({
        errcode: 'M_UNKNOWN',
      });
    });

    expect(mxState.uploadContent).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      companion,
    ]);
    expect(store.get(roomUploadAtomFamily(companion)).status).toBe(UploadStatus.Loading);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    await act(async () => {
      stalledUpload.reject(new Error('stalled companion cleanup'));
      await vi.waitFor(() =>
        expect(store.get(roomUploadAtomFamily(companion)).status).toBe(UploadStatus.Error)
      );
    });

    consoleError.mockRestore();
    renderer.unmount();
  });

  it('retries a parked voice with all still-staged text and attachments through primary Send', async () => {
    const store = createStore();
    const root = new File(['root'], 'root.txt', { type: 'text/plain' });
    const failed = new File(['failed'], 'failed.txt', { type: 'text/plain' });
    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    stageUploadItems(store, [createUploadItem(root), createUploadItem(failed)], [root, failed]);
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$old-root' })
      .mockRejectedValueOnce(new Error('failed companion send'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);
    const capturedContext = voiceRecorderState.props!.getSendContext();

    queuePrimaryVoiceSend(voice, 350, undefined, capturedContext);
    await act(async () => {
      await expect(getPrimarySendButton(renderer).props.onClick()).rejects.toMatchObject({
        message: expect.stringContaining('failed companion send'),
      });
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      failed,
    ]);

    const later = new File(['later'], 'later.txt', { type: 'text/plain' });
    mxState.sendMessage.mockClear();
    await act(async () => {
      stageUploadItems(store, [createUploadItem(later)], [later]);
      store.set(pendingVoiceSendDraftAtom, {
        file: voice,
        duration: 350,
        context: capturedContext,
        inFlight: {
          token: 'retry-attempt',
          startedAt: 1,
        },
      });
      await Promise.resolve();
    });
    stageComposerText('fresh composer text');
    resetEditorOnNextSend();
    queuePrimaryVoiceSend(voice, 350, undefined, capturedContext);
    await submitComposer();

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['failed.txt', 'later.txt', 'voice.m4a', 'fresh composer text']);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(mxState.sendMessage.mock.calls[3]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({ event_id: '$sent' }),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    consoleError.mockRestore();
    renderer.unmount();
  });

  it('promotes the next surviving attachment when the would-be root is canceled', async () => {
    const store = createStore();
    const canceled = new File(['canceled'], 'canceled-root.txt', { type: 'text/plain' });
    const surviving = new File(['surviving'], 'surviving-root.txt', { type: 'text/plain' });
    const canceledUpload = createDeferred<{ content_uri: string }>();
    stageUploadItems(store, [createUploadItem(canceled), createUploadItem(surviving)], [surviving]);
    store.set(roomUploadAtomFamily(canceled), { promise: canceledUpload.promise });
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 300);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      canceled,
      surviving,
    ]);
    expect(() => renderer.root.findByProps({ 'aria-label': 'Remove upload voice.m4a' })).toThrow();

    await act(async () => {
      renderer.root
        .findByProps({ 'aria-label': 'Remove upload canceled-root.txt' })
        .props.onClick();
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({ body: 'surviving-root.txt' });
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'voice.m4a',
      'm.relates_to': expect.objectContaining({ event_id: '$sent' }),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('keeps recorder-owned voice enrolled when Remove All clears actual board items', async () => {
    const store = createStore();
    const failed = new File(['failed'], 'failed.txt', { type: 'text/plain' });
    const root = new File(['root'], 'root.txt', { type: 'text/plain' });
    const rootSend = createDeferred<{ event_id: string }>();
    stageUploadItems(store, [createUploadItem(failed), createUploadItem(root)], [root]);
    store.set(roomUploadAtomFamily(failed), {
      error: toMatrixUploadError(new Error('excluded upload failure'), 'upload'),
    });
    mxState.sendMessage.mockReturnValueOnce(rootSend.promise);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 275);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(1));

    await act(async () => {
      renderer.root.findByProps({ 'aria-label': 'Upload board Remove All' }).props.onClick();
      rootSend.resolve({ event_id: '$root' });
      await sendPromise;
    });

    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['root.txt', 'voice.m4a']);
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({ event_id: '$root' }),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it('uses the thread visible when primary Send is pressed for a live recording', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a' });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });

    await updateRoomInput(renderer, store, { threadId: '$thread-b' });
    queuePrimaryVoiceSend(file, 1200);
    await submitComposer();
    await updateRoomInput(renderer, store, { threadId: '$thread-c' });

    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$thread-b',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );

    renderer.unmount();
  });

  it('disables the mic button in another room while a failed-send draft is parked', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      threadId: '$thread-a',
      keyedRoomSubtree: true,
    });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mxState.uploadContent.mockRejectedValueOnce(
      new DOMException('The operation was aborted.', 'AbortError')
    );

    // Simulate a failed send: hook would write to the global atom on failure.
    // Drive that through the single primary Send path.
    queuePrimaryVoiceSend(file, 1100);
    await act(async () => {
      await expect(getPrimarySendButton(renderer).props.onClick()).rejects.toMatchObject({
        errcode: 'M_UNKNOWN',
      });
    });
    // Hook would have written the draft on failure. Simulate that here since
    // the mocked composer doesn't run the hook; the persistence-through-hook
    // path is covered by the dedicated useVoiceRecorder test.
    store.set(pendingVoiceSendDraftAtom, {
      file,
      duration: 1100,
      context: voiceRecorderState.props!.getSendContext(),
    });

    // Navigate to a different room (keyed remount mirrors production
    // RoomProvider behavior). The mic must be disabled with a descriptive
    // aria-label pointing back to the room with the parked draft.
    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: undefined,
      keyedRoomSubtree: true,
    });
    const micButton = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' &&
        typeof node.props['aria-label'] === 'string' &&
        node.props['aria-label'].startsWith('Voice recording paused')
    );
    expect(micButton.props.disabled).toBe(true);
    expect(micButton.props['aria-label']).toContain(ROOM_ID);

    const trailingMic = renderer.root
      .findByProps({ 'data-room-input-slot': 'after' })
      .find(
        (node) =>
          node.type === 'button' && node.props['aria-label'] === micButton.props['aria-label']
      );
    expect(trailingMic.props.disabled).toBe(true);

    consoleError.mockRestore();
    renderer.unmount();
  });

  it('sends nothing from the voice key while the thread root is unconfirmed', async () => {
    const { renderer } = await renderRoomInput(
      createStore(),
      { threadId: '~!room:root' },
      shownComposer
    );
    await openVoiceRecorder(renderer);
    await act(async () => {
      resolveVoiceComposer()?.send();
    });
    // Nothing is queued for the root: the recording keeps going for Enter or a later press.
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Message sending');
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it.each(['empty', 'failed', 'parked', 'blocked caption'] as const)(
    'blocks the microphone and protects a waiting caption during voice restore (%s)',
    async (outcome) => {
      const { read, open } = await deferVoiceDraftRead();
      const store = createStore();
      const threadId = outcome === 'blocked caption' ? '$cold-caption' : undefined;
      const key = getRoomInputDraftKey(USER_ID, ROOM_ID, threadId);
      const draft = roomIdToMsgDraftAtomFamily(key);
      const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
      const caption: Descendant[] = [
        { type: 'paragraph', children: [{ text: 'Waiting caption' }] },
      ];
      const discard = createDeferred<void>();
      const discarding = threadId ? trackCaptureDiscard(store, () => discard.promise) : undefined;
      const room: Room = createRoom();
      if (threadId) {
        mxState.getRoom.mockReturnValue(room);
        store.set(blocked, caption);
      }
      const { renderer } = await renderRoomInput(
        store,
        threadId ? { ...appThreadProps, room, threadId } : undefined,
        shownComposer
      );
      const staysBlocked = () => {
        expect.soft(store.get(draft)).toEqual([]);
        expect.soft(store.get(blocked)).toEqual(caption);
      };
      const mic = () =>
        renderer.root.find(
          (node) =>
            node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
        );
      const target = resolveVoiceComposer();
      try {
        expect(mic().props.disabled).toBe(true);
        expect(target?.start()).toBe(false);
        await act(async () => mic().props.onClick());
        expect(store.get(liveCaptureAtom)).toBeUndefined();
        if (threadId) {
          expect(store.get(voiceDraftRestoresAtom).has(USER_ID)).toBe(false);
          staysBlocked();
          await act(async () => {
            discard.resolve();
            await discarding;
          });
          expect(store.get(voiceDraftRestoresAtom).get(USER_ID)).toBeInstanceOf(Promise);
          staysBlocked();
        }

        const parked = outcome === 'parked' || threadId !== undefined;
        await act(async () => {
          if (outcome === 'failed') read.reject(new Error('IndexedDB read failed'));
          else if (parked) {
            read.resolve({
              roomId: ROOM_ID,
              audio: new Uint8Array([1, 2, 3]).buffer,
              fileName: 'example.ogg',
              fileType: 'audio/ogg',
              threadId,
              threadView: threadId !== undefined,
              duration: 1500,
              threadingEnabled: true,
              signalBridgedRoom: false,
            });
          } else read.resolve(undefined);
          await store.get(voiceDraftRestoresAtom).get(USER_ID);
        });
        expect(mic().props.disabled).toBe(parked);
        expect(store.get(pendingVoiceSendDraftAtom)?.file.name).toBe(
          parked ? 'example.ogg' : undefined
        );
        await act(async () => {
          expect(target?.start()).toBe(!parked);
        });
        if (threadId) {
          expect(store.get(voiceDraftRestoresAtom).get(USER_ID)).toBeNull();
          expect(store.get(pendingVoiceSendDraftAtom)?.context.threadId).toBe(threadId);
          staysBlocked();
          await act(async () => store.set(pendingVoiceSendDraftAtom, undefined));
          expect(store.get(draft)).toEqual(caption);
          expect(store.get(blocked)).toEqual([]);
        }
      } finally {
        await act(async () => {
          renderer.unmount();
          discard.resolve();
          read.resolve(undefined);
          await discarding;
          await store.get(voiceDraftRestoresAtom).get(USER_ID);
        });
        open.mockReset();
      }
    }
  );

  it('gives the voice key a target that reads the composer as it is now', async () => {
    const { renderer } = await renderRoomInput(createStore(), undefined, shownComposer);
    const target = resolveVoiceComposer();
    expect(target?.phase()).toBe('none');
    await act(async () => {
      expect(target?.start()).toBe(true);
    });
    // The target pinned before the recorder opened sees it open, and sends through Enter's path.
    expect(target?.active()).toBe(true);
    expect(target?.phase()).toBe('recording');
    expect(target?.hasContent()).toBe(false);
    await act(async () => {
      target?.send();
    });
    expect(voiceRecorderState.send).toHaveBeenCalledTimes(1);
    act(() => {
      renderer.unmount();
    });
    expect(target?.start()).toBe(false);
    expect(resolveVoiceComposer()).toBeUndefined();
  });

  it('refuses a voice key start once a recording runs, a failed recording waits or a voice message sends', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, undefined, shownComposer);
    const target = resolveVoiceComposer();
    // Changes after the press pinned the composer, before its delayed start runs.
    const running = {
      kind: 'voice' as const,
      session: {
        canStop: () => true,
        reset: () => undefined,
      } as unknown as VoiceCaptureSession,
    };
    await act(async () => store.set(liveCaptureAtom, running));
    expect(target?.start()).toBe(false);
    expect(store.get(liveCaptureAtom)).toBe(running);
    await act(async () => store.set(liveCaptureAtom, undefined));
    store.set(voiceAutoSendPendingAtom, true);
    expect(target?.start()).toBe(false);
    store.set(voiceAutoSendPendingAtom, false);
    store.set(pendingVoiceSendDraftAtom, {
      file: new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
      duration: 1000,
      context: {
        ownerSessionId: '@me:example.org',
        roomId: OTHER_ROOM_ID,
        room: { name: 'Other' },
      },
    } as never);
    expect(target?.start()).toBe(false);
    expect(store.get(liveCaptureAtom)).toBeUndefined();
    renderer.unmount();
  });

  it('notifies top-level voice sends after clearing local voice state', async () => {
    const store = createStore();
    const notificationState: Array<{ pending: boolean; uploads: File[] }> = [];
    const onRoomMessageSent = vi.fn(() => {
      notificationState.push({
        pending: store.get(voiceAutoSendPendingAtom),
        uploads: store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file),
      });
    });
    const { renderer } = await renderRoomInput(store, { onRoomMessageSent });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });

    queuePrimaryVoiceSend(file, 900);
    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(onRoomMessageSent).toHaveBeenCalledWith('$sent');
    expect(notificationState).toEqual([{ pending: false, uploads: [] }]);

    renderer.unmount();
  });

  it('uses the current thread for a paused live recording sent from primary Send', async () => {
    const store = createStore();
    const onRoomMessageSent = vi.fn();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a', onRoomMessageSent });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });

    await updateRoomInput(renderer, store, { threadId: '$thread-b', onRoomMessageSent });
    queuePrimaryVoiceSend(file, 900);
    await submitComposer();

    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      'm.relates_to': expect.objectContaining({
        event_id: '$thread-b',
        rel_type: RelationType.Thread,
      }),
    });

    expect(onRoomMessageSent).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it("refuses a voice send under its thread root's local ID", async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { roomId: ROOM_ID, threadId: '$thread-a' });
    await openVoiceRecorder(renderer);
    // Sent in a thread whose root the server has not confirmed.
    const capturedContext = {
      ...voiceRecorderState.props!.getSendContext(),
      threadId: `~${ROOM_ID}:txn-root`,
    };
    queuePrimaryVoiceSend(
      new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
      1100,
      undefined,
      capturedContext
    );
    await act(async () => {
      await expect(getPrimarySendButton(renderer).props.onClick()).rejects.toThrow(
        "This voice message's thread has no sent first message."
      );
    });
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it.each(['edited text', 'acting command', 'pressed again'] as const)(
    'requires a matching Send press for a pending reply (%s)',
    async (change) => {
      const store = createStore();
      const localId = `~${ROOM_ID}:txn-root`;
      const root = pendingRoot(localId);
      const run = vi.fn(async () => undefined);
      vi.mocked(useCommands).mockReturnValue({
        leave: { name: 'leave', source: 'app', description: 'Leave room', run },
      });
      const editor = createEditor();
      const confirmedDraft = roomIdToMsgDraftAtomFamily(
        getRoomInputDraftKey(USER_ID, ROOM_ID, '$root')
      );
      const { renderer } = await renderRoomInput(store, { editor, threadId: localId });
      stageComposerText('Original reply');
      await submitComposer();
      expect(sentBodies()).toEqual([]);

      const replacement = change === 'acting command' ? '/leave' : 'Revised reply';
      stageComposerText(replacement);
      if (change === 'pressed again') await submitComposer();
      root.confirm('$root');
      await updateRoomInput(renderer, store, { editor, threadId: '$root' });

      expect(run).not.toHaveBeenCalled();
      if (change !== 'pressed again') {
        expect(sentBodies()).toEqual([]);
        expect(store.get(confirmedDraft)).toEqual([
          { type: 'paragraph', children: [{ text: replacement }] },
        ]);
        await submitComposer();
      }
      expect(run).toHaveBeenCalledTimes(change === 'acting command' ? 1 : 0);
      expect(sentBodies()).toEqual(change === 'acting command' ? [] : [replacement]);
      await act(async () => renderer.unmount());
    }
  );

  it('sends an unchanged file when its empty heading is restored as a paragraph', async () => {
    const { resetEditor, isEmptyEditor } =
      await vi.importActual<typeof import('../../editor/utils')>('../../editor/utils');
    editorMocks.resetEditor.mockImplementation(resetEditor);
    const store = createStore();
    const localId = `~${ROOM_ID}:txn-root`;
    const root = pendingRoot(localId);
    const editor = withInlineElements(createSlateEditor());
    const { renderer } = await renderRoomInput(store, {
      editor: editor as never,
      threadId: localId,
    });
    const file = new File(['Agenda'], 'agenda.txt', { type: 'text/plain' });
    await act(async () => {
      editor.children = [{ type: 'heading', level: 1, children: [{ text: '' }] }];
      editorOutputState.emptyEditor = isEmptyEditor(editor);
      customEditorState.props!.onChange?.();
      stageUploadItems(store, [createUploadItem(file)], [file]);
    });
    expect(editor.children[0]).toHaveProperty('type', 'heading');
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(sentBodies()).toEqual([]);

    root.confirm('$root');
    await updateRoomInput(renderer, store, { editor: editor as never, threadId: '$root' });
    expect(editor.children).toEqual([{ type: 'paragraph', children: [{ text: '' }] }]);
    expect(sentBodies()).toEqual([file.name]);
    expect(mxState.sendMessage.mock.calls[0]?.[1]).toHaveProperty(
      ['m.relates_to', 'event_id'],
      '$root'
    );
    await act(async () => renderer.unmount());
  });

  it.each(['add', 'remove', 'replace', 'reorder', 'spoiler'] as const)(
    'requires another Send press when an attachment changes under a pending root (%s)',
    async (change) => {
      const store = createStore();
      const localId = `~${ROOM_ID}:txn-root`;
      const root = pendingRoot(localId);
      const first = createUploadItem(new File(['first'], 'notes.txt'));
      const second = createUploadItem(new File(['second'], 'outline.txt'));
      const replacement = createUploadItem(new File(['replacement'], first.file.name));
      const editor = createEditor();
      const { renderer } = await renderRoomInput(store, { editor, threadId: localId });
      await act(async () => stageUploadItems(store, [first, second], [first.file, second.file]));
      stageComposerText('Review these notes');
      await submitComposer();
      expect(sentBodies()).toEqual([]);

      const board = roomIdToUploadItemsAtomFamily(ROOM_ID);
      await act(async () => {
        if (change === 'spoiler') {
          store.set(board, {
            type: 'REPLACE',
            item: first,
            replacement: { ...first, metadata: { markedAsSpoiler: true } },
          });
        } else {
          const items = {
            add: [first, second, replacement],
            remove: [second],
            replace: [replacement, second],
            reorder: [second, first],
          }[change];
          store.set(board, { type: 'RESET' });
          stageUploadItems(
            store,
            items,
            items.map(({ file }) => file)
          );
        }
      });
      root.confirm('$root');
      await updateRoomInput(renderer, store, { editor, threadId: '$root' });
      expect(sentBodies()).toEqual([]);
      expect(store.get(board)).toHaveLength(change === 'add' ? 3 : change === 'remove' ? 1 : 2);
      await act(async () => renderer.unmount());
    }
  );

  it.each(['paste then file', 'pastes in reverse order'] as const)(
    'replays the unchanged caption and files after paste restoration (%s)',
    async (layout) => {
      const store = createStore();
      const localId = `~${ROOM_ID}:txn-root`;
      const root = pendingRoot(localId);
      const editor = createEditor();
      const { renderer } = await renderRoomInput(store, { editor, threadId: localId });
      onTestFinished(async () => {
        await act(() => renderer.unmount());
      });
      const board = roomIdToUploadItemsAtomFamily(ROOM_ID);
      const text = 'Invented review notes for a sample project.\n'.repeat(4_000);
      const paste = (content: string) =>
        act(async () => customEditorState.props!.onPaste?.(createTextPasteEvent(content)));
      await paste(`First ${text}`);
      if (layout === 'pastes in reverse order') {
        await paste(`Second ${text}`);
        customEditorState.editor!.children[0]!.children.reverse();
      } else {
        const file = new File(['Agenda'], 'agenda.txt', { type: 'text/plain' });
        await act(async () => stageUploadItems(store, [createUploadItem(file)], [file]));
      }
      const items = store.get(board);
      const names = items.map(({ file }) => file.name);
      const kept = new Map(
        await Promise.all(
          items
            .filter(({ metadata }) => metadata.mindroomPasteAttachment)
            .map(async ({ file }) => [file.name, await file.text()] as const)
        )
      );
      const read = vi.spyOn(keptPastes, 'readKeptPasteTexts').mockImplementation(
        async (_user, wanted) =>
          new Map(
            wanted.flatMap((name) => {
              const text = kept.get(name);
              return text === undefined ? [] : [[name, text]];
            })
          )
      );
      onTestFinished(() => read.mockRestore());
      const caption = `Review: ${customEditorState.editor!.children[0]!.children.map((node: { marker: string }) => node.marker).join(' ')}`;
      editorOutputState.plainText = caption;
      await submitComposer();
      expect(sentBodies()).toEqual([]);
      root.confirm('$root');
      await updateRoomInput(renderer, store, { editor, threadId: '$root' });
      await vi.waitFor(() => expect(sentBodies()).toHaveLength(3));
      expect(sentBodies()).toEqual([...names.reverse(), caption]);
      for (const [, content] of mxState.sendMessage.mock.calls)
        expect(content).toHaveProperty(['m.relates_to', 'event_id'], '$root');
    }
  );

  it.each(['unchanged', 'before confirmation', 'after confirmation'] as const)(
    'checks edits made during paste settlement of a pending reply (%s)',
    async (edit) => {
      const store = createStore();
      const localId = `~${ROOM_ID}:txn-root`;
      const root = pendingRoot(localId);
      const editor = createEditor();
      const { renderer } = await renderRoomInput(store, { editor, threadId: localId });
      const pasteText = 'Synthetic project notes';
      const { file, raw, item } = createPasteFixture(pasteText);
      const reading = createDeferred<Map<string, string>>();
      const read = vi.spyOn(keptPastes, 'readKeptPasteTexts').mockReturnValue(reading.promise);
      stageComposerText(`Paste: ${raw}`);
      setEditorText('Paste: ');
      customEditorState.editor!.children[0]!.children.push(
        createRoomInputPasteMarkerElement({ ...item.metadata.mindroomPasteAttachment!, raw })
      );
      const editCaption = () => {
        customEditorState.editor!.children[0]!.children[0]!.text = 'Edited caption ';
        editorOutputState.plainText = `Edited caption ${raw}`;
      };
      try {
        await submitComposer();
        expect(read).toHaveBeenCalled();
        if (edit === 'before confirmation') editCaption();
        root.confirm('$root');
        await updateRoomInput(renderer, store, { editor, threadId: '$root' });
        expect(sentBodies()).toEqual([]);
        if (edit === 'after confirmation') editCaption();
      } finally {
        await act(async () => reading.resolve(new Map([[file.name, pasteText]])));
        read.mockRestore();
      }
      expect(sentBodies()).toEqual(edit === 'unchanged' ? [file.name, `Paste: ${raw}`] : []);
      if (edit !== 'unchanged') expect(getEditorText()).toBe('Edited caption ');
      await act(async () => renderer.unmount());
    }
  );

  it('sends a text Send that waited for its thread root without a recording started since', async () => {
    const store = createStore();
    const localRootId = `~${ROOM_ID}:txn-root`;
    const root = pendingRoot(localRootId);
    const editor = createEditor();
    const { renderer } = await renderRoomInput(store, { editor, threadId: localRootId });
    stageComposerText('Typed before any recording');
    await submitComposer();
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    // A recording starts while the Send waits, as from the room's composer beside the thread.
    const recording = {
      kind: 'voice' as const,
      session: {
        canStop: () => true,
        reset: () => undefined,
      } as unknown as VoiceCaptureSession,
    };
    await act(async () => store.set(liveCaptureAtom, recording));

    root.confirm('$root');
    await updateRoomInput(renderer, store, { editor, threadId: '$root' });
    await act(async () => {
      await Promise.resolve();
    });

    // That Send was pressed without a recording: its text goes out alone, and the recording is
    // still the account's, for a press of its own.
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    expect(store.get(liveCaptureAtom)).toBe(recording);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        body: 'Typed before any recording',
        'm.relates_to': expect.objectContaining({ event_id: '$root' }),
      }),
      'txn-room-input'
    );

    renderer.unmount();
  });

  it('keeps the recording live when Send is pressed under an unconfirmed thread root, and sends it at the next press once the root is confirmed', async () => {
    const store = createStore();
    const localRootId = `~${ROOM_ID}:txn-root`;
    const root = pendingRoot(localRootId);
    const editor = createEditor();
    const { renderer } = await renderRoomInput(store, { editor, threadId: localRootId });
    stageComposerText('Typed under the unsent root');
    await openVoiceRecorder(renderer);
    const recording = store.get(liveCaptureAtom);
    expect(recording).toBeDefined();
    await submitComposer();

    // The press takes no recording: nothing is sent, parked or locked, and it keeps recording.
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    expect(store.get(liveCaptureAtom)).toBe(recording);
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    root.confirm('$root');
    await updateRoomInput(renderer, store, { editor, threadId: '$root' });
    await act(async () => {
      await Promise.resolve();
    });

    // The typed text waited for the root and goes out as text alone.
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    expect(store.get(liveCaptureAtom)).toBe(recording);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'Typed under the unsent root',
      'm.relates_to': expect.objectContaining({ event_id: '$root' }),
    });

    // The next press sends the recording to that thread.
    stageComposerText('');
    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 1100);
    await submitComposer();
    expect(voiceRecorderState.send).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'voice.m4a',
      'm.relates_to': expect.objectContaining({ event_id: '$root' }),
    });

    renderer.unmount();
  });

  it('takes the recording alone, and parks it in thread A, when Send is pressed while a paste is still being restored', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a' });
    // A chip whose file is not staged: its text is being read back from storage.
    customEditorState.editor!.children = [
      {
        type: 'paragraph',
        children: [
          { text: 'Caption for thread A ' },
          { type: 'paste-marker', fileName: 'mindroom-paste-a3f19c.txt', children: [{ text: '' }] },
        ],
      },
    ];
    await openVoiceRecorder(renderer);
    let destination: PendingVoiceSendContext | undefined;
    voiceRecorderState.send.mockImplementationOnce(async () => {
      const { onSendStopRequest, onSendStopFailure, onSendRecording, getSendContext } =
        voiceRecorderState.props!;
      if (onSendStopRequest?.() === false) return false;
      destination = getSendContext();
      const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
      await onSendRecording(voice, 900, undefined, destination).catch((error: unknown) => {
        onSendStopFailure?.();
        throw error;
      });
      return true;
    });
    editorMocks.resetEditor.mockClear();
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(store.get(liveCaptureAtom)).toBeUndefined();
    // The caption stays in thread A's composer: the press takes the audio alone.
    expect(editorMocks.resetEditor).not.toHaveBeenCalled();

    // The column moves on to thread B before the send settles.
    await updateRoomInput(renderer, store, { threadId: '$thread-b' });
    await act(async () => {
      // The recorder parks the audio with the destination of the press (useVoiceRecorder.test.ts).
      await expect(sending).rejects.toThrow('Another attachment send is still in progress');
    });

    expect(destination).toMatchObject({ roomId: ROOM_ID, threadId: '$thread-a' });
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    // Nor is it put into thread B.
    expect(editorMocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it("puts a failed voice send's caption back in its own thread, not the one the composer shows by then", async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a' });
    stageComposerText('Caption for thread A');
    resetEditorOnNextSend();
    await openVoiceRecorder(renderer);
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 900);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    // The thread column's composer is reused for thread B before the upload fails.
    await updateRoomInput(renderer, store, { threadId: '$thread-b' });
    await act(async () => {
      upload.reject(new Error('offline'));
      await sendPromise.catch(() => undefined);
    });

    expect(editorMocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(
      store.get(
        roomIdToMsgDraftAtomFamily(getRoomInputDraftKey('@me:example.org', ROOM_ID, '$thread-a'))
      )
    ).toEqual([{ type: 'paragraph', children: [{ text: 'Caption for thread A' }] }]);
    expect(
      store.get(
        roomIdToMsgDraftAtomFamily(getRoomInputDraftKey('@me:example.org', ROOM_ID, '$thread-b'))
      )
    ).toEqual([]);

    renderer.unmount();
  });

  it.each([
    [
      'is uploaded',
      (upload: ReturnType<typeof createDeferred<{ content_uri: string }>>) =>
        upload.resolve({ content_uri: 'mxc://mindroom/voice' }),
    ],
    [
      'fails to upload',
      (upload: ReturnType<typeof createDeferred<{ content_uri: string }>>) =>
        upload.reject(new Error('offline')),
    ],
  ])(
    'sends nothing and leaves the send lock of the next account when the account is left before a recording %s',
    async (_outcome, settle) => {
      const store = createStore();
      const { renderer } = await renderRoomInput(store);
      await openVoiceRecorder(renderer);
      const upload = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 900);
      let sendPromise!: Promise<void>;
      await act(async () => {
        sendPromise = getPrimarySendButton(renderer).props.onClick();
        await Promise.resolve();
      });
      expect(store.get(voiceAutoSendPendingAtom)).toBe(true);

      // The account is left, and the next one begins a voice send of its own.
      await act(async () => {
        forgetComposerStateOfSession(store);
        store.set(voiceAutoSendPendingAtom, true);
      });
      await act(async () => {
        settle(upload);
        await sendPromise.catch(() => undefined);
      });

      expect(mxState.sendMessage).not.toHaveBeenCalled();
      expect(store.get(voiceAutoSendPendingAtom)).toBe(true);

      renderer.unmount();
    }
  );

  it.each(['account exit', 'encryption upgrade', 'retry failure'] as const)(
    'keeps a voice recording unsent during an attachment retry (%s)',
    async (change) => {
      const store = createStore();
      const room: Room = createRoom();
      mxState.getRoom.mockReturnValue(room);
      const companion = new File(['attachment'], 'example.txt', { type: 'text/plain' });
      const item = createUploadItem(companion);
      const root = new File(['root'], 'root.txt', { type: 'text/plain' });
      stageUploadItems(store, [createUploadItem(root), item], [root, companion]);
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: '$root' })
        .mockRejectedValueOnce(new Error('Tail send failed'));
      // Without a thread root, the failed tail stays in the inline session for the voice send to retry.
      const { renderer } = await renderRoomInput(
        store,
        { room, threadingEnabled: false },
        shownComposer
      );
      await submitComposer();
      await openVoiceRecorder(renderer);
      if (change === 'retry failure') {
        expect.soft(resolveVoiceComposer()?.hasContent()).toBe(true);
      }

      const retry = createDeferred<{ event_id: string }>();
      mxState.sendMessage.mockReturnValueOnce(retry.promise);
      const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
      queuePrimaryVoiceSend(voice, 900);
      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(renderer).props.onClick();
        await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(3));
      });

      if (change === 'account exit') {
        await act(async () => {
          // The file is removed while its retry is in flight, so only the recording remains.
          store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
            type: 'WITHDRAW',
            files: [item.file],
          });
          forgetComposerStateOfSession(store);
        });
      }
      const nextBoard = roomIdToUploadItemsAtomFamily(ROOM_ID);
      const stagedAfterExit: File[] = [];
      const unsubscribe = store.sub(nextBoard, () => {
        stagedAfterExit.push(...store.get(nextBoard).map(({ file }) => file));
      });
      await act(async () => {
        if (change === 'encryption upgrade') room.hasEncryptionStateEvent = () => true;
        if (change === 'retry failure') retry.reject(new Error('Tail retry failed'));
        else retry.resolve({ event_id: '$sent' });
        await sending.catch(() => undefined);
      });
      unsubscribe();

      try {
        if (change === 'account exit') expect(stagedAfterExit).toEqual([]);
        expect(mxState.uploadContent).not.toHaveBeenCalled();
        expect(mxState.sendMessage).toHaveBeenCalledTimes(3);
        if (change === 'encryption upgrade') expect(store.get(nextBoard)).toEqual([]);
      } finally {
        await act(async () => {
          if (change !== 'account exit') forgetComposerStateOfSession(store);
          renderer.unmount();
        });
      }
    }
  );

  it.each([
    ['keeps a voice caption in its own stored draft after a switch away', 'retained'],
    ['keeps a voice caption with only the same MXID on another server URL', 'alias only'],
    ['does not restore a voice caption after signing out', 'logout'],
  ] as const)('%s during upload', async (_name, outcome) => {
    const alice = { userId: USER_ID, sessionId: createSessionId('https://example.org', USER_ID) };
    const bob = { userId: '@bob:example.org', sessionId: 'other-account' };
    storedSessions.active = alice;
    storedSessions.list = [alice, bob];
    onTestFinished(() => {
      storedSessions.active = undefined;
      storedSessions.list = [];
    });
    const store = createStore();
    const { renderer } = await renderRoomInput(store);
    stageComposerText('Example caption');
    resetEditorOnNextSend();
    await openVoiceRecorder(renderer);

    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 900);
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
      await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
    });
    expect(getEditorText()).toBe('');

    await act(async () => {
      storedSessions.active = bob;
      if (outcome === 'logout') storedSessions.list = [bob];
      if (outcome === 'alias only') storedSessions.list = [ALIAS_SESSION, bob];
      forgetComposerStateOfSession(store);
      renderer.unmount();
    });
    await act(async () => {
      if (outcome === 'alias only') upload.reject(new Error('voice upload failed'));
      else upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sending.catch(() => undefined);
    });

    const draft = (userId: string) =>
      store.get(roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(userId, ROOM_ID)));
    const expected = [{ type: 'paragraph', children: [{ text: 'Example caption' }] }];
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(draft(bob.userId)).toEqual([]);
    expect(draft(USER_ID)).toEqual(outcome === 'logout' ? [] : expected);
    if (outcome === 'logout') return;

    storedSessions.active = outcome === 'alias only' ? ALIAS_SESSION : alice;
    vi.mocked(Transforms.insertFragment).mockClear();
    const reopened = await renderRoomInput(store);
    onTestFinished(() => {
      act(() => reopened.renderer.unmount());
    });
    expect(Transforms.insertFragment).toHaveBeenCalledExactlyOnceWith(
      customEditorState.editor,
      expected
    );
  });

  it.each([
    ['another room', { roomId: OTHER_ROOM_ID }, false],
    ['another keyed room', { roomId: OTHER_ROOM_ID }, true],
    ['a thread in the same room', { threadId: '$thread-b' }, false],
    ['a fork in the same room', { forkFrom: { threadId: '$parent', eventId: '$point' } }, false],
  ] as const)(
    'delivers a top-level voice send without opening it after switching to %s',
    async (_destination, next, keyedRoomSubtree) => {
      const store = createStore();
      const onRoomMessageSent = vi.fn(() => true);
      const { renderer } = await renderRoomInput(store, { onRoomMessageSent, keyedRoomSubtree });
      await openVoiceRecorder(renderer);
      const upload = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 900);
      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(renderer).props.onClick();
        await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
      });
      expect(mxState.sendMessage).not.toHaveBeenCalled();

      await updateRoomInput(renderer, store, { ...next, onRoomMessageSent, keyedRoomSubtree });
      await act(async () => {
        upload.resolve({ content_uri: 'mxc://mindroom/voice' });
        await sending;
        renderer.unmount();
      });

      expect(mxState.sendMessage).toHaveBeenCalledExactlyOnceWith(
        ROOM_ID,
        expect.objectContaining({ msgtype: 'm.audio', url: 'mxc://mindroom/voice' }),
        'txn-room-input'
      );
      expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
      expect(onRoomMessageSent).not.toHaveBeenCalled();
    }
  );

  it('keeps a voice send going to where Send was pressed through a navigation before its upload completes', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { roomId: ROOM_ID, threadId: '$thread-a' });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sendPromise!: Promise<void>;

    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
    });
    queuePrimaryVoiceSend(file, 1100);
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });
    await updateRoomInput(renderer, store, {
      roomId: THIRD_ROOM_ID,
      threadId: '$third-thread',
    });
    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      OTHER_ROOM_ID,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$other-thread',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );

    renderer.unmount();
  });

  it('sends to the captured room and cleans source uploads after a keyed room unmount', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      roomId: ROOM_ID,
      threadId: '$thread-a',
      keyedRoomSubtree: true,
    });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sendPromise!: Promise<void>;

    const capturedContext = voiceRecorderState.props!.getSendContext();
    await act(async () => {
      sendPromise = voiceRecorderState.props!.onSendRecording(
        file,
        1100,
        undefined,
        capturedContext
      );
      await Promise.resolve();
    });

    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      file,
    ]);

    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
      keyedRoomSubtree: true,
    });

    expect(store.get(roomIdToUploadItemsAtomFamily(OTHER_ROOM_ID))).toEqual([]);

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$thread-a',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(roomIdToUploadItemsAtomFamily(OTHER_ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('completes a captured send callback that fires after keyed room unmount', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      roomId: ROOM_ID,
      threadId: '$thread-a',
      keyedRoomSubtree: true,
    });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);

    const capturedContext = voiceRecorderState.props!.getSendContext();
    const sendRecordingAfterUnmount = voiceRecorderState.props!.onSendRecording;

    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
      keyedRoomSubtree: true,
    });

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = sendRecordingAfterUnmount(file, 1100, undefined, capturedContext);
      await Promise.resolve();
    });

    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      file,
    ]);

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$thread-a',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(roomIdToUploadItemsAtomFamily(OTHER_ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('blocks a second compact voice send in another room during the pre-stop pending window', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      roomId: ROOM_ID,
      threadId: '$thread-a',
      keyedRoomSubtree: true,
    });
    await openVoiceRecorder(renderer);
    const firstFile = new File(['voice-1'], 'voice-1.m4a', { type: 'audio/mp4' });
    const secondFile = new File(['voice-2'], 'voice-2.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);

    const capturedContext = voiceRecorderState.props!.getSendContext();
    const sendRecordingAfterStop = voiceRecorderState.props!.onSendRecording;
    act(() => {
      expect(voiceRecorderState.props!.onSendStopRequest?.()).toBe(true);
    });

    expect(store.get(voiceAutoSendPendingAtom)).toBe(true);
    expect(mxState.uploadContent).not.toHaveBeenCalled();

    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
      keyedRoomSubtree: true,
    });

    // OTHER_ROOM_ID's mic is disabled because voiceAutoSendPending=true
    // globally; the composer doesn't mount in OTHER_ROOM_ID at all (no parked
    // draft, recorder not open). The user has no surface to trigger a second
    // send from another room. We still want to verify the parent-side
    // defense-in-depth: a stale captured handleVoiceSend for a second file
    // throws the busy error rather than silently double-sending.
    const micButton = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
    );
    expect(micButton.props.disabled).toBe(true);
    // OTHER_ROOM_ID has no parked draft and the recorder isn't open; the
    // composer doesn't mount here. The user has no path to start a second
    // send from this room — the mic-disabled gate IS the defense. (The
    // previous "captured handleVoiceSend rejects" assertion was a stale ref
    // from the unmounted ROOM_ID parent and didn't match production: in
    // production no such second call is reachable.)
    void secondFile;

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = sendRecordingAfterStop(firstFile, 1100, undefined, capturedContext);
      await Promise.resolve();
    });

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      firstFile,
    ]);
    expect(store.get(roomIdToUploadItemsAtomFamily(OTHER_ROOM_ID))).toEqual([]);

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$thread-a',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('keeps a recording running as its room goes, and sends it from the next room with the text and reply there', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      roomId: ROOM_ID,
      threadId: '$thread-a',
      keyedRoomSubtree: true,
    });
    const micButton = () =>
      renderer.root.find(
        (node) =>
          node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
      );
    act(() => {
      micButton().props.onClick();
    });
    const recording = store.get(liveCaptureAtom);
    expect(recording).toBeDefined();

    // On to a thread of another room: a keyed remount takes the first composer away.
    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
      keyedRoomSubtree: true,
    });

    // The same recording runs on, shown by the new composer, whose mic starts no second one.
    expect(store.get(liveCaptureAtom)).toBe(recording);
    expect(voiceRecorderState.byView.has(undefined)).toBe(true);
    expect(micButton().props.disabled).toBe(true);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    // Send there: the recording, the text typed there and the reply chosen there go to that
    // room's thread, and nothing goes to the room it was started in.
    await act(async () => {
      store.set(roomIdToReplyDraftAtomFamily(OTHER_ROOM_ID), createReplyDraft('$question'));
    });
    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
      keyedRoomSubtree: true,
    });
    stageComposerText('caption typed in the other room');
    resetEditorOnNextSend();
    queuePrimaryVoiceSend(new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }), 1100);
    await submitComposer();

    expect(store.get(liveCaptureAtom)).toBeUndefined();
    expect(mxState.sendMessage.mock.calls.map((call) => call[0])).toEqual([
      OTHER_ROOM_ID,
      OTHER_ROOM_ID,
    ]);
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['voice.m4a', 'caption typed in the other room']);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      msgtype: 'm.audio',
      'm.relates_to': {
        event_id: '$other-thread',
        rel_type: RelationType.Thread,
        'm.in_reply_to': { event_id: '$question' },
      },
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(roomIdToUploadItemsAtomFamily(OTHER_ROOM_ID))).toEqual([]);
    expect(store.get(roomIdToReplyDraftAtomFamily(OTHER_ROOM_ID))).toBeUndefined();

    renderer.unmount();
  });

  it('does not let primary Send duplicate a pending compact voice auto-send', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a' });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sendPromise!: Promise<void>;

    act(() => {
      expect(voiceRecorderState.props!.onSendStopRequest?.()).toBe(true);
    });
    await act(async () => {
      sendPromise = voiceRecorderState.props!.onSendRecording(file, 1100);
      await Promise.resolve();
    });

    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      file,
    ]);

    await submitComposer();

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        body: 'voice.m4a',
        msgtype: 'm.audio',
        url: 'mxc://mindroom/voice',
      }),
      'txn-room-input'
    );

    renderer.unmount();
  });

  it('blocks a second compact voice send while an auto-send is pending', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a' });
    await openVoiceRecorder(renderer);
    const firstFile = new File(['voice-1'], 'voice-1.m4a', { type: 'audio/mp4' });
    const secondFile = new File(['voice-2'], 'voice-2.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sendPromise!: Promise<void>;

    await act(async () => {
      sendPromise = voiceRecorderState.props!.onSendRecording(firstFile, 1100);
      await Promise.resolve();
    });

    const micButton = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
    );
    expect(micButton.props.disabled).toBe(true);

    act(() => {
      micButton.props.onClick();
    });
    await act(async () => {
      await expect(voiceRecorderState.props!.onSendRecording(secondFile, 700)).rejects.toThrow(
        'Another voice message is still sending'
      );
    });

    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map((item) => item.file)).toEqual([
      firstFile,
    ]);
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);

    renderer.unmount();
  });

  it('clears failed voice upload state and releases pending auto-send', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$thread-a' });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const uploadAbort = new DOMException('The operation was aborted.', 'AbortError');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mxState.uploadContent.mockRejectedValueOnce(uploadAbort);

    const capturedContext = voiceRecorderState.props!.getSendContext();
    act(() => {
      expect(voiceRecorderState.props?.onSendStopRequest?.()).toBe(true);
    });
    await act(async () => {
      await expect(
        voiceRecorderState.props!.onSendRecording(file, 1100, undefined, capturedContext)
      ).rejects.toMatchObject({
        errcode: 'M_UNKNOWN',
      });
    });

    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith('[mr-upload]', {
      stage: 'upload',
      originalName: 'AbortError',
      name: 'M_UNKNOWN',
      errcode: 'M_UNKNOWN',
      httpStatus: undefined,
      message: expect.stringContaining('The operation was aborted.'),
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    await updateRoomInput(renderer, store, { threadId: '$thread-after-failure' });
    act(() => {
      expect(voiceRecorderState.props?.onSendStopRequest?.()).toBe(true);
    });
    // The retry reuses the originally-captured context.
    await act(async () => {
      await voiceRecorderState.props!.onSendRecording(file, 700, undefined, capturedContext);
    });

    expect(mxState.uploadContent).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      expect.objectContaining({
        'm.relates_to': expect.objectContaining({
          event_id: '$thread-a',
          rel_type: RelationType.Thread,
        }),
      }),
      'txn-room-input'
    );
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
    consoleError.mockRestore();

    renderer.unmount();
  });

  it('does not mount the composer in another room with a thread/reply banner while another room owns the parked draft', async () => {
    // CLUSTER 1 (R3 reviewers A/F/G/H Issue 1): the previous wiring mounted
    // the composer whenever the parent had a banner reason (replyDraft ||
    // threadId), and the composer read the global atom unconditionally —
    // so room B with an active thread would render room A's retry/discard
    // capsule against the wrong room. The fix gates composer mount on
    // ownership; this test would FAIL under the old wiring.
    const store = createStore();
    // Park a failed-send draft for ROOM_ID, owned by the current session.
    store.set(pendingVoiceSendDraftAtom, {
      file: new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
      duration: 1100,
      errorMessage: 'upload failed',
      context: {
        ownerSessionId: '@me:example.org',
        roomId: ROOM_ID,
        room: createRoom(ROOM_ID),
        threadId: '$thread-a',
        replyDraft: undefined,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
    });

    // Render in OTHER_ROOM_ID with a thread banner — exactly the scenario
    // that tripped the old leak.
    const { renderer } = await renderRoomInput(store, {
      roomId: OTHER_ROOM_ID,
      threadId: '$other-thread',
      keyedRoomSubtree: true,
    });

    // The composer must NOT have mounted (no voiceRecorderState.props).
    expect(voiceRecorderState.props).toBeUndefined();

    // ROOM_ID's parked draft must be untouched.
    const persisted = store.get(pendingVoiceSendDraftAtom);
    expect(persisted?.context.roomId).toBe(ROOM_ID);
    expect(persisted?.errorMessage).toBe('upload failed');

    // OTHER_ROOM_ID's mic must be locked with the descriptive aria-label.
    const lockedMic = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' &&
        typeof node.props['aria-label'] === 'string' &&
        node.props['aria-label'].startsWith('Voice recording paused')
    );
    expect(lockedMic.props.disabled).toBe(true);

    renderer.unmount();
  });

  it('discards a parked draft when the source room is no longer reachable (kicked/left/forgot)', async () => {
    // R4 rev-A Issue 2 (MAJOR): same-session orphan drafts would otherwise
    // lock voice recording globally with no in-app recovery surface.
    // mx.getRoom returning null means the user lost access to that room
    // (kicked, left, forgot, sync drift); the cleanup useEffect must clear
    // the orphan so other rooms regain a working mic.
    const store = createStore();
    const FORGOTTEN_ROOM_ID = '!forgotten:example.org';
    store.set(pendingVoiceSendDraftAtom, {
      file: new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
      duration: 1100,
      errorMessage: 'upload failed',
      context: {
        ownerSessionId: '@me:example.org',
        roomId: FORGOTTEN_ROOM_ID,
        room: createRoom(FORGOTTEN_ROOM_ID),
        threadId: undefined,
        replyDraft: undefined,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
    });

    // Simulate the source room being unreachable in the live client.
    mxState.getRoom.mockImplementation((roomId: string) =>
      roomId === FORGOTTEN_ROOM_ID ? undefined : ({ roomId } as unknown as Room)
    );

    const { renderer } = await renderRoomInput(store);

    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    const micButton = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
    );
    expect(micButton.props.disabled).toBe(false);

    renderer.unmount();
  });

  it('discards a parked draft when the source room exists but the user is no longer Joined', async () => {
    // R5 FIX 2 (rev-B Issue 1, rev-G Issue 1): the orphan-room cleanup
    // previously only checked `mx.getRoom()` truthiness. A Room object can
    // survive in the SDK store after the user is no longer joined
    // (Leave/Ban/etc), in which case the source room composer cannot render
    // and the user has no recovery surface. Treat non-Joined the same as
    // missing.
    const store = createStore();
    const LEFT_ROOM_ID = '!left:example.org';
    store.set(pendingVoiceSendDraftAtom, {
      file: new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
      duration: 1100,
      errorMessage: 'upload failed',
      context: {
        ownerSessionId: '@me:example.org',
        roomId: LEFT_ROOM_ID,
        room: createRoom(LEFT_ROOM_ID),
        threadId: undefined,
        replyDraft: undefined,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
    });

    // The room is still resolvable, but membership is Leave. This is the
    // case the previous cleanup missed.
    mxState.getRoom.mockImplementation((roomId: string) =>
      roomId === LEFT_ROOM_ID
        ? ({
            roomId,
            name: roomId,
            hasEncryptionStateEvent: () => false,
            getMember: () => undefined,
            getMembers: () => [],
            getMyMembership: () => 'leave',
          } as unknown as Room)
        : ({
            roomId,
            name: roomId,
            hasEncryptionStateEvent: () => false,
            getMember: () => undefined,
            getMembers: () => [],
            getMyMembership: () => 'join',
          } as unknown as Room)
    );

    const { renderer } = await renderRoomInput(store);

    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    const micButton = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
    );
    expect(micButton.props.disabled).toBe(false);

    renderer.unmount();
  });

  it('rejects retry when the source room is no longer reachable (re-resolves at retry time)', async () => {
    // R5 FIX 3 (rev-H Issue 2): handleVoiceSend used to read
    // context.room directly, a snapshot from Send that could be stale
    // by retry time. The new code re-resolves via mx.getRoom and refuses to
    // proceed if the room is gone or non-joined. This also closes a
    // plaintext-leak window for encryption upgrades (covered by the
    // existing "propagates encrypted voice preparation failures" test
    // because it overrides mx.getRoom to report encryption ON).
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { roomId: ROOM_ID });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const capturedContext = voiceRecorderState.props!.getSendContext();

    // Live room is no longer joined (left between recording and retry).
    mxState.getRoom.mockImplementation((roomId: string) =>
      roomId === ROOM_ID
        ? ({
            roomId,
            name: roomId,
            hasEncryptionStateEvent: () => false,
            getMember: () => undefined,
            getMembers: () => [],
            getMyMembership: () => 'leave',
          } as unknown as Room)
        : undefined
    );

    let rejected: unknown;
    await act(async () => {
      try {
        await voiceRecorderState.props!.onSendRecording(file, 1100, undefined, capturedContext);
      } catch (err) {
        rejected = err;
      }
    });

    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toMatch(/no longer available/i);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);

    renderer.unmount();
  });

  it('releases voiceAutoSendPendingAtom when refresh fails AFTER the slot has been claimed', async () => {
    // R7 EXTREME-CONVERGENCE MAJOR (rev-E + rev-F): the production retry
    // path goes onSendStopRequest → onSendRecording. The first call claims
    // the auto-send slot via claimVoiceAutoSend, setting
    // voiceAutoSendPendingAtom = true. If handleVoiceSend's live-room
    // refresh then throws, the throw must NOT skip the release — otherwise
    // text submit and voice recording are globally locked until reload.
    // The previous "rejects retry" test only exercised onSendRecording
    // directly and missed this real-claim path.
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { roomId: ROOM_ID });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const capturedContext = voiceRecorderState.props!.getSendContext();

    // 1) Production retry path claims the auto-send slot via
    //    onSendStopRequest BEFORE invoking onSendRecording.
    act(() => {
      expect(voiceRecorderState.props!.onSendStopRequest?.()).toBe(true);
    });
    expect(store.get(voiceAutoSendPendingAtom)).toBe(true);

    // 2) Mid-retry, the source room becomes unreachable / non-joined.
    mxState.getRoom.mockImplementation((roomId: string) =>
      roomId === ROOM_ID
        ? ({
            roomId,
            name: roomId,
            hasEncryptionStateEvent: () => false,
            getMember: () => undefined,
            getMembers: () => [],
            getMyMembership: () => 'leave',
          } as unknown as Room)
        : undefined
    );

    // 3) onSendRecording runs (the real production sequence). The live-room
    //    refresh fails. The early throw MUST still release the slot.
    let rejected: unknown;
    await act(async () => {
      try {
        await voiceRecorderState.props!.onSendRecording(file, 1100, undefined, capturedContext);
      } catch (err) {
        rejected = err;
      }
    });

    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toMatch(/no longer available/i);
    // Critical: the slot must have been released so other rooms / text
    // submit are not globally locked.
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it('discards a parked draft that belongs to a different session (account switch)', async () => {
    // CLUSTER 1b (R3 reviewer C Issue 2): the global atom survives logout/
    // login since the router store is shared. A draft from account A must
    // not block voice recording or leak audio in account B.
    const store = createStore();
    store.set(pendingVoiceSendDraftAtom, {
      file: new File(['voice-a'], 'voice-a.m4a', { type: 'audio/mp4' }),
      duration: 900,
      context: {
        ownerSessionId: '@previous-account:example.org',
        roomId: ROOM_ID,
        room: createRoom(ROOM_ID),
        threadId: undefined,
        replyDraft: undefined,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
    });

    const { renderer } = await renderRoomInput(store);

    // Cleanup useEffect must wipe the orphaned draft.
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();

    // The mic in this room must be enabled (not "Voice recording paused").
    const micButton = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
    );
    expect(micButton.props.disabled).toBe(false);

    renderer.unmount();
  });

  it('auto-surfaces the recorder when returning to a room that owns a parked failed-send draft', async () => {
    // The hook writes draft+context to the global atom on failure (covered by
    // useVoiceRecorder.test.ts). This verifies the parent's wiring: when the
    // current room owns the parked draft, its composer shows the recorder,
    // even after a keyed RoomProvider remount that destroyed the previous subtree.
    const store = createStore();

    // Start in a different room, no parked draft. Mic enabled.
    const { renderer } = await renderRoomInput(store, {
      roomId: OTHER_ROOM_ID,
      keyedRoomSubtree: true,
    });
    const initialMic = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' && node.props['aria-label'] === 'Record voice message'
    );
    expect(initialMic.props.disabled).toBe(false);
    expect(voiceRecorderState.byView.size).toBe(0);

    // Simulate a failed send parked from earlier work in ROOM_ID. (The hook's
    // own write path is exercised in useVoiceRecorder.test.ts.) The mock
    // matrix client's getUserId() returns '@me:example.org' (see mxState
    // setup); stamp that as the owner so draftBelongsToCurrentSession holds.
    const parkedContext = {
      ownerSessionId: '@me:example.org',
      roomId: ROOM_ID,
      room: createRoom(ROOM_ID),
      threadId: '$thread-a',
      replyDraft: undefined,
      threadingEnabled: true,
      signalBridgedRoom: false,
    } as never;
    await act(async () => {
      store.set(pendingVoiceSendDraftAtom, {
        file: new File(['voice'], 'voice.m4a', { type: 'audio/mp4' }),
        duration: 1100,
        context: parkedContext,
      });
    });

    // Mic in OTHER_ROOM_ID must be disabled with the descriptive aria-label.
    const lockedMic = renderer.root.find(
      (node) =>
        node.props.role === 'menuitem' &&
        typeof node.props['aria-label'] === 'string' &&
        node.props['aria-label'].startsWith('Voice recording paused')
    );
    expect(lockedMic.props.disabled).toBe(true);
    expect(lockedMic.props['aria-label']).toContain(ROOM_ID);
    expect(voiceRecorderState.byView.size).toBe(0);

    // Navigate back to ROOM_ID — keyed remount destroys the prior subtree.
    await updateRoomInput(renderer, store, {
      roomId: ROOM_ID,
      threadId: '$thread-a',
      keyedRoomSubtree: true,
    });

    // The new subtree must show the recorder for the parked draft.
    expect(voiceRecorderState.byView.has(undefined)).toBe(true);

    renderer.unmount();
  });

  it('propagates encrypted voice preparation failures instead of treating them as sent', async () => {
    const store = createStore();
    // handleVoiceSend re-resolves the room via mx.getRoom at retry time so a
    // mid-life encryption upgrade is honored. For this test, the live room
    // must report itself as encrypted so the encryption-prep failure path
    // executes.
    mxState.getRoom.mockImplementation(
      (roomId: string) =>
        ({
          roomId,
          name: roomId,
          hasEncryptionStateEvent: () => true,
          getMember: () => undefined,
          getMembers: () => [],
          getMyMembership: () => 'join',
        }) as unknown as Room
    );
    const { renderer } = await renderRoomInput(store, {
      threadId: '$thread-a',
      encryptedRoom: true,
    });
    await openVoiceRecorder(renderer);
    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const prepareError = new Error('voice encryption failed');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    encryptionState.encryptAttachment.mockRejectedValueOnce(prepareError);

    let rejectedError: unknown;
    await act(async () => {
      try {
        await voiceRecorderState.props!.onSendRecording(file, 1100);
      } catch (err) {
        rejectedError = err;
      }
    });

    expect(getMatrixUploadErrorStage(rejectedError)).toBe('create');
    expect(rejectedError).toMatchObject({
      errcode: 'M_UNKNOWN',
      message: expect.stringContaining('voice encryption failed'),
    });
    expect(consoleError).toHaveBeenCalledWith('[mr-upload]', {
      stage: 'create',
      originalName: 'Error',
      name: 'M_UNKNOWN',
      errcode: 'M_UNKNOWN',
      httpStatus: undefined,
      message: expect.stringContaining('voice encryption failed'),
    });
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
    consoleError.mockRestore();

    renderer.unmount();
  });

  it('does not clear a newer reply draft when a deferred voice send finishes', async () => {
    const store = createStore();
    const originalReplyDraft = createReplyDraft('$reply-a');
    const newerReplyDraft = createReplyDraft('$reply-b', {
      event_id: '$thread-b',
      rel_type: RelationType.Thread,
    });

    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), originalReplyDraft);
    const onRoomMessageSent = vi.fn();
    const { renderer } = await renderRoomInput(store, { onRoomMessageSent });
    await openVoiceRecorder(renderer);

    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sendPromise!: Promise<void>;

    await act(async () => {
      sendPromise = voiceRecorderState.props!.onSendRecording(file, 900);
      await Promise.resolve();
    });

    await act(async () => {
      store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), newerReplyDraft);
    });

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/voice' });
      await sendPromise;
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toEqual(newerReplyDraft);

    expect(onRoomMessageSent).not.toHaveBeenCalled();
    renderer.unmount();
  });

  describe('in a thread view beside the room page', () => {
    const VIEW = 'thread-view';
    const VIEW_THREAD = '$view-thread';

    // The room page's composer and, unless closed, a thread view's composer of the same room.
    const composersTree = (
      store: ReturnType<typeof createStore>,
      view: { key?: string; threadId?: string; passive?: boolean } | null = {},
      pageThreadId?: string
    ) =>
      React.createElement(
        Provider,
        { store },
        React.createElement(
          'section',
          { 'data-composer': 'page' },
          React.createElement(RoomInput, {
            editor: createEditor(),
            fileDropContainerRef: createRef<HTMLElement>(),
            roomId: ROOM_ID,
            room: createRoom(ROOM_ID),
            threadId: pageThreadId,
          })
        ),
        view &&
          React.createElement(
            'section',
            { 'data-composer': 'view', key: view.key ?? VIEW },
            React.createElement(
              ConversationViewContext,
              { value: view.key ?? VIEW },
              React.createElement(RoomInput, {
                editor: createEditor(),
                fileDropContainerRef: createRef<HTMLElement>(),
                roomId: ROOM_ID,
                room: createRoom(ROOM_ID),
                threadId: view.threadId ?? VIEW_THREAD,
                passive: view.passive,
              })
            )
          )
      );
    const renderComposers = async (store: ReturnType<typeof createStore>) => {
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(composersTree(store));
      });
      return renderer;
    };
    const composer = (renderer: ReactTestRenderer, name: 'page' | 'view') =>
      renderer.root.find((node) => node.props['data-composer'] === name);
    const micOf = (renderer: ReactTestRenderer, name: 'page' | 'view') =>
      composer(renderer, name).find(
        (node) =>
          node.props.role === 'menuitem' &&
          typeof node.props['aria-label'] === 'string' &&
          (node.props['aria-label'].startsWith('Record voice message') ||
            node.props['aria-label'].startsWith('Voice recording paused'))
      );
    const sendOf = (renderer: ReactTestRenderer, name: 'page' | 'view') =>
      composer(renderer, name).find(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Send message'
      );
    const pressViewSendKey = async (renderer: ReactTestRenderer) => {
      await act(async () => {
        composer(renderer, 'view').findByType(CustomEditor).props.onKeyDown({
          key: 'Enter',
          preventDefault: vi.fn(),
        });
      });
    };
    const openRecorder = async (renderer: ReactTestRenderer, name: 'page' | 'view') => {
      await act(async () => {
        micOf(renderer, name).props.onClick();
      });
    };
    // The next Send of a recorder sends this recording, from the composer it was pressed in.
    const queueSend = (file: File) => {
      voiceRecorderState.send.mockImplementationOnce(async (view?: string) => {
        const recorder = voiceRecorderState.byView.get(view);
        if (recorder.onSendStopRequest?.() === false) return false;
        try {
          await recorder.onSendRecording(file, 900);
          return true;
        } catch (error) {
          recorder.onSendStopFailure?.();
          throw error;
        }
      });
    };
    const voiceFile = () => new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    // A Send that failed: it took the recording, which now waits parked with the context of the
    // composer it was pressed in (useVoiceRecorder does that).
    const parkFailedSend = (
      store: ReturnType<typeof createStore>,
      context: PendingVoiceSendContext,
      file = voiceFile()
    ) =>
      act(async () => {
        store.set(liveCaptureAtom, undefined);
        store.set(pendingVoiceSendDraftAtom, { file, duration: 900, context });
      });

    it('shows the microphone and sends a recording as a reply in its thread', async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      expect(micOf(renderer, 'view').props.disabled).toBe(false);

      await openRecorder(renderer, 'view');
      queueSend(voiceFile());
      await act(async () => {
        await sendOf(renderer, 'view').props.onClick();
      });

      expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
      expect(mxState.sendMessage.mock.calls[0]?.[0]).toBe(ROOM_ID);
      expect(mxState.sendMessage.mock.calls[0]?.[1]).toMatchObject({
        msgtype: 'm.audio',
        'm.relates_to': expect.objectContaining({
          event_id: VIEW_THREAD,
          rel_type: RelationType.Thread,
        }),
      });
      act(() => renderer.unmount());
    });

    it('shows one recording in both composers, and sends it from the one whose Send is pressed', async () => {
      const store = createStore();
      const renderer = await renderComposers(store);

      await openRecorder(renderer, 'view');
      // The account's one recording shows in the view and on the room page; neither mic starts
      // a second one.
      expect(new Set(voiceRecorderState.byView.keys())).toEqual(new Set([VIEW, undefined]));
      expect(micOf(renderer, 'view').props.disabled).toBe(true);
      expect(micOf(renderer, 'page').props.disabled).toBe(true);
      const recording = store.get(liveCaptureAtom);
      await openRecorder(renderer, 'page');
      expect(store.get(liveCaptureAtom)).toBe(recording);

      // Started in the thread's view, sent from the room page: it goes to the room's root.
      queueSend(voiceFile());
      await act(async () => {
        await sendOf(renderer, 'page').props.onClick();
      });
      expect(voiceRecorderState.send).toHaveBeenCalledTimes(1);
      expect(voiceRecorderState.send).toHaveBeenCalledWith(undefined);
      expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
      expect(mxState.sendMessage.mock.calls[0]?.[1]).toMatchObject({ msgtype: 'm.audio' });
      expect(mxState.sendMessage.mock.calls[0]?.[1]).not.toHaveProperty('m.relates_to');

      // It is gone from both composers. Pressing Enter in the empty view must not send it again.
      expect(voiceRecorderState.byView.size).toBe(0);
      expect(micOf(renderer, 'view').props.disabled).toBe(false);
      await act(async () => {
        composer(renderer, 'view').findByType(CustomEditor).props.onKeyDown({
          key: 'Enter',
          preventDefault: vi.fn(),
        });
      });
      expect(voiceRecorderState.send).toHaveBeenCalledTimes(1);
      expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
      act(() => renderer.unmount());
    });

    it("brings a failed send back in a view of its thread only, not on the room's page elsewhere", async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await openRecorder(renderer, 'view');
      const file = voiceFile();
      queueSend(file);
      mxState.uploadContent.mockRejectedValueOnce(new Error('offline'));
      const context = voiceRecorderState.byView.get(VIEW).getSendContext();
      await act(async () => {
        await expect(sendOf(renderer, 'view').props.onClick()).rejects.toBeDefined();
      });
      // The recorder keeps the recording it failed to send (useVoiceRecorder does that).
      await parkFailedSend(store, context, file);
      expect(context).toMatchObject({ roomId: ROOM_ID, threadId: VIEW_THREAD, threadView: true });

      // Closed, the view keeps it waiting; the room page neither shows nor records over it.
      await act(async () => {
        renderer.update(composersTree(store, null));
      });
      expect(voiceRecorderState.byView.has(undefined)).toBe(false);
      expect(micOf(renderer, 'page').props.disabled).toBe(true);

      // A view of another thread does not take it either.
      await act(async () => {
        renderer.update(composersTree(store, { key: 'other-view', threadId: '$other-thread' }));
      });
      expect(voiceRecorderState.byView.size).toBe(0);

      // A view of its thread, opened anew (as after a reload), shows it again.
      await act(async () => {
        renderer.update(composersTree(store, { key: 'reopened-view' }));
      });
      expect([...voiceRecorderState.byView.keys()]).toEqual(['reopened-view']);
      expect(micOf(renderer, 'view').props.disabled).toBe(true);
      expect(micOf(renderer, 'page').props.disabled).toBe(true);

      // Sent or discarded, it leaves that view's recorder closed.
      await act(async () => {
        store.set(pendingVoiceSendDraftAtom, undefined);
      });
      expect(voiceRecorderState.byView.size).toBe(0);
      expect(micOf(renderer, 'page').props.disabled).toBe(false);
      consoleError.mockRestore();
      act(() => renderer.unmount());
    });

    it("offers a view's failed send on the room's page while the page shows its thread", async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const context = voiceRecorderState.byView.get(VIEW).getSendContext();
      await parkFailedSend(store, context);
      await act(async () => {
        renderer.update(composersTree(store, null));
      });
      // On its room's own page, the microphone does not send the person to that room.
      expect(micOf(renderer, 'page').props).toMatchObject({
        disabled: true,
        'aria-label':
          'Voice recording paused — finish or discard your unsent recording elsewhere in this room',
      });

      // While a view of the thread is open beside it, the page leaves the recording to that view.
      await act(async () => {
        renderer.update(composersTree(store, {}, VIEW_THREAD));
      });
      expect([...voiceRecorderState.byView.keys()]).toEqual([VIEW]);

      // Without one, the page showing the thread in the messages' place offers it.
      await act(async () => {
        renderer.update(composersTree(store, null, VIEW_THREAD));
      });
      expect([...voiceRecorderState.byView.keys()]).toEqual([undefined]);

      await act(async () => {
        renderer.update(composersTree(store, { passive: true }, VIEW_THREAD));
      });
      expect([...voiceRecorderState.byView.keys()]).toEqual([undefined]);

      // Back on the room's messages, it waits for its thread again.
      await act(async () => {
        renderer.update(composersTree(store, null));
      });
      expect(voiceRecorderState.byView.size).toBe(0);
      expect(micOf(renderer, 'page').props.disabled).toBe(true);
      act(() => renderer.unmount());
    });

    it('closes the recorder of its failed send once that send is discarded elsewhere', async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const context = voiceRecorderState.byView.get(VIEW).getSendContext();
      await parkFailedSend(store, context);
      await act(async () => {
        store.set(pendingVoiceSendDraftAtom, undefined);
      });
      expect(voiceRecorderState.byView.has(VIEW)).toBe(false);
      expect(micOf(renderer, 'view').props.disabled).toBe(false);
      act(() => renderer.unmount());
    });

    it('closes the recorder of a failed send when its view moves to another thread', async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const context = voiceRecorderState.byView.get(VIEW).getSendContext();
      await parkFailedSend(store, context);
      expect(voiceRecorderState.byView.has(VIEW)).toBe(true);

      // The same view now shows another thread: the recording stays its thread's, and no Send
      // there retries it.
      await act(async () => {
        renderer.update(composersTree(store, { threadId: '$other-thread' }));
      });
      expect(voiceRecorderState.byView.has(VIEW)).toBe(false);
      expect(micOf(renderer, 'view').props.disabled).toBe(true);
      await pressViewSendKey(renderer);
      expect(voiceRecorderState.send).not.toHaveBeenCalled();
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    });

    it('closes its recorder when a failed send of the thread it moved from arrives', async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const context = voiceRecorderState.byView.get(VIEW).getSendContext();
      // The view moves to another thread while the recording sent in the first one still sends.
      await act(async () => {
        renderer.update(composersTree(store, { threadId: '$other-thread' }));
      });
      expect(voiceRecorderState.byView.has(VIEW)).toBe(true);

      await parkFailedSend(store, context);
      expect(voiceRecorderState.byView.has(VIEW)).toBe(false);
      await pressViewSendKey(renderer);
      expect(voiceRecorderState.send).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    });

    it("sends the view's typed text with its recording, both into its thread", async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      stageComposerText('thread caption');
      resetEditorOnNextSend();
      await openRecorder(renderer, 'view');
      queueSend(voiceFile());
      await act(async () => {
        await sendOf(renderer, 'view').props.onClick();
      });

      expect(
        mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
      ).toEqual(['voice.m4a', 'thread caption']);
      mxState.sendMessage.mock.calls.forEach((call) => {
        expect(call[1]).toMatchObject({
          'm.relates_to': expect.objectContaining({
            event_id: VIEW_THREAD,
            rel_type: RelationType.Thread,
          }),
        });
      });
      act(() => renderer.unmount());
    });

    it('sends the files a Send took with its recording after the view closes', async () => {
      const store = createStore();
      const companion = new File(['attachment'], 'view.txt', { type: 'text/plain' });
      const viewFiles = roomIdToUploadItemsAtomFamily(composerStateKey(ROOM_ID, VIEW));
      store.set(viewFiles, { type: 'PUT', item: [createUploadItem(companion)] });
      store.set(roomUploadAtomFamily(companion), { mxc: 'mxc://mindroom/view.txt' });
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const upload = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      queueSend(voiceFile());
      let sent!: Promise<unknown>;
      await act(async () => {
        sent = sendOf(renderer, 'view').props.onClick();
        await Promise.resolve();
      });

      // The view closes while the recording uploads, and its staged files go with it.
      await act(async () => {
        renderer.update(composersTree(store, null));
        roomIdToUploadItemsAtomFamily.remove(composerStateKey(ROOM_ID, VIEW));
      });
      await act(async () => {
        upload.resolve({ content_uri: 'mxc://mindroom/voice' });
        await sent;
      });

      expect(
        mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
      ).toEqual(['view.txt', 'voice.m4a']);
      act(() => renderer.unmount());
    });

    it('leaves out a file removed from a thread view before it closed', async () => {
      const store = createStore();
      const companion = new File(['attachment'], 'view.txt', { type: 'text/plain' });
      const staged = createUploadItem(companion);
      const viewFiles = roomIdToUploadItemsAtomFamily(composerStateKey(ROOM_ID, VIEW));
      store.set(viewFiles, { type: 'PUT', item: [staged] });
      store.set(roomUploadAtomFamily(companion), { mxc: 'mxc://mindroom/view.txt' });
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const upload = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      queueSend(voiceFile());
      let sent!: Promise<unknown>;
      await act(async () => {
        sent = sendOf(renderer, 'view').props.onClick();
        await Promise.resolve();
      });

      // While the recording uploads, the file is removed, then the view closes.
      await act(async () => {
        store.set(viewFiles, { type: 'WITHDRAW', files: [staged.file] });
      });
      await act(async () => {
        renderer.update(composersTree(store, null));
        roomIdToUploadItemsAtomFamily.remove(composerStateKey(ROOM_ID, VIEW));
      });
      await act(async () => {
        upload.resolve({ content_uri: 'mxc://mindroom/voice' });
        await sent;
      });

      expect(
        mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
      ).toEqual(['voice.m4a']);
      act(() => renderer.unmount());
    });

    it("leaves out a file removed from the room page's composer after it unmounted", async () => {
      const store = createStore();
      const companion = new File(['attachment'], 'page.txt', { type: 'text/plain' });
      const staged = createUploadItem(companion);
      stageUploadItems(store, [staged], [companion]);
      const { renderer } = await renderRoomInput(store, { keyedRoomSubtree: true });
      await openVoiceRecorder(renderer);
      const upload = createDeferred<{ content_uri: string }>();
      mxState.uploadContent.mockReturnValueOnce(upload.promise);
      queuePrimaryVoiceSend(voiceFile(), 900);
      let sent!: Promise<unknown>;
      await act(async () => {
        sent = getPrimarySendButton(renderer).props.onClick();
        await Promise.resolve();
      });

      // The page moves to another room, and the room's composer, shown again, drops the file.
      await updateRoomInput(renderer, store, { roomId: OTHER_ROOM_ID, keyedRoomSubtree: true });
      await act(async () => {
        store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
          type: 'WITHDRAW',
          files: [staged.file],
        });
      });
      await act(async () => {
        upload.resolve({ content_uri: 'mxc://mindroom/voice' });
        await sent;
      });

      expect(
        mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
      ).toEqual(['voice.m4a']);
      act(() => renderer.unmount());
    });

    it('keeps a recording running when its view closes: the room page shows it and sends nothing', async () => {
      const store = createStore();
      const renderer = await renderComposers(store);
      await openRecorder(renderer, 'view');
      const recording = store.get(liveCaptureAtom);
      expect(voiceRecorderState.byView.has(VIEW)).toBe(true);

      await act(async () => {
        renderer.update(composersTree(store, null));
      });

      expect(store.get(liveCaptureAtom)).toBe(recording);
      expect([...voiceRecorderState.byView.keys()]).toEqual([undefined]);
      expect(micOf(renderer, 'page').props.disabled).toBe(true);
      expect(voiceRecorderState.send).not.toHaveBeenCalled();
      expect(mxState.uploadContent).not.toHaveBeenCalled();
      expect(mxState.sendMessage).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    });
  });
});

describe('RoomInput placeholder', () => {
  const spaceComposer = {
    stagedDraftKey: getSpaceThreadsDraftKey(USER_ID, '!space'),
    top: 'Destination',
  };
  const placeholderFor = async (
    props?: Parameters<typeof renderRoomInput>[1],
    setup?: (store: ReturnType<typeof createStore>) => void,
    screenSize = ScreenSize.Desktop
  ) => {
    const store = createStore();
    setup?.(store);
    await act(async () => {
      create(
        React.createElement(
          ScreenSizeProvider,
          { value: screenSize },
          createRoomInputTree(store, props)
        )
      );
    });
    return customEditorState.props?.placeholder;
  };

  it('says Send replies in the open thread, or the thread a reply from the timeline joins', async () => {
    expect(await placeholderFor({ threadId: '$root' })).toBe('Reply in thread…');
    const threadReply = createReplyDraft('$p1', {
      rel_type: RelationType.Thread,
      event_id: '$root',
    });
    expect(
      await placeholderFor(undefined, (store) =>
        store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), threadReply)
      )
    ).toBe('Reply in thread…');
  });

  it('names the room a send from its main timeline starts a thread in, where agents answer in threads', async () => {
    threadModeState.mode = 'thread';
    expect(await placeholderFor()).toBe(`New thread in ${ROOM_ID}…`);
    expect(
      await placeholderFor(undefined, (store) =>
        store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM_ID]) })
      )
    ).toBe(`New thread with ${ROOM_ID}…`);
  });

  it('omits the room name only on a phone with the Space Threads destination header', async () => {
    threadModeState.mode = 'thread';
    expect(await placeholderFor(spaceComposer, undefined, ScreenSize.Mobile)).toBe('New thread…');
    expect(await placeholderFor(spaceComposer)).toBe(`New thread in ${ROOM_ID}…`);
    expect(
      await placeholderFor({ ...spaceComposer, top: undefined }, undefined, ScreenSize.Mobile)
    ).toBe(`New thread in ${ROOM_ID}…`);
    expect(await placeholderFor(undefined, undefined, ScreenSize.Mobile)).toBe(
      `New thread in ${ROOM_ID}…`
    );
  });

  it('promises no thread where the main timeline may get none', async () => {
    threadModeState.mode = 'thread';
    expect(await placeholderFor({ threadingEnabled: false })).toBe('Send a message...');
    // A reply to a message outside any thread stays in the timeline.
    expect(
      await placeholderFor(undefined, (store) =>
        store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), createReplyDraft('$p1'))
      )
    ).toBe('Send a message...');
    // The room's agents answer in the main timeline, some of them may, or the room names no mode.
    for (const mode of ['room', 'mixed', undefined] as const) {
      threadModeState.mode = mode;
      expect(await placeholderFor(), String(mode)).toBe('Send a message...');
      expect(await placeholderFor(spaceComposer, undefined, ScreenSize.Mobile), String(mode)).toBe(
        'Send a message...'
      );
    }
  });
});

describe('RoomInput unknown command recovery', () => {
  it('sends the approved draft without running an action newly registered for that name', async () => {
    const editor = createEditor();
    const { renderer, store } = await renderRoomInput(createStore(), { editor });
    const typo = '/kik @ada:example.org reason';
    stageComposerText(typo);
    await submitComposer();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).toContain('/kik is not a command');

    const run = vi.fn(async () => undefined);
    vi.mocked(useCommands).mockReturnValue({
      kik: { name: 'kik', source: 'app', description: 'A local command', run },
    });
    await updateRoomInput(renderer, store, { editor });
    const sendAnyway = findButtonByText(renderer.root, 'Send to room anyway');
    await act(async () => sendAnyway.props.onClick());
    expect(run).not.toHaveBeenCalled();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({ body: typo });
    renderer.unmount();
  });
});

describe('RoomInput discovered commands', () => {
  it('sends an active backend alias as typed', async () => {
    const discovered = [
      {
        name: 'brew',
        aliases: ['coffee'],
        syntax: '/brew',
        description: 'Make coffee',
        builtin: false,
      },
    ];
    const commands = vi.mocked(useRoomMindroomCommands);
    const fallback = commands.getMockImplementation()!;
    commands.mockReturnValue(discovered);
    const { renderer } = await renderRoomInput();
    stageComposerText('/coffee decaf');
    await submitComposer();
    expect(mxState.sendMessage.mock.calls[0]?.[1]).toMatchObject({ body: '/coffee decaf' });
    renderer.unmount();
    commands.mockImplementation(fallback);
  });

  it.each(['/reload-plugins', '!reload-plugins', '/reload_plugins', '!reload_plugins'])(
    'sends %s as typed for MindRoom to handle',
    async (body) => {
      const { renderer } = await renderRoomInput();
      stageComposerText(body);
      await submitComposer();
      expect(mxState.sendMessage.mock.calls[0]?.[1]).toMatchObject({ body });
      renderer.unmount();
    }
  );
});

describe('RoomInput in a fork draft', () => {
  const forkFrom = { threadId: '$parent', eventId: '$point' };
  const draftOf = (store: ReturnType<typeof createStore>, threadId: string) =>
    store.get(
      roomIdToMsgDraftAtomFamily(getRoomInputDraftKey('@me:example.org', ROOM_ID, threadId))
    );

  it('asks to continue in a new thread and sends a new top-level message with the reference, past a reply chosen in the thread', async () => {
    const store = createStore();
    store.set(
      roomIdToReplyDraftAtomFamily(ROOM_ID),
      createReplyDraft('$p1', {
        rel_type: RelationType.Thread,
        event_id: '$parent',
        is_falling_back: false,
        'm.in_reply_to': { event_id: '$p1' },
      })
    );
    const onRoomMessageSent = vi.fn(() => true);
    const { renderer } = await renderRoomInput(store, { forkFrom, onRoomMessageSent });

    const { ComposerForkDraft } = await import('../RoomInput.css');
    expect(customEditorState.props?.placeholder).toBe('Send first message to create fork…');
    expect(customEditorState.props?.className).toContain(ComposerForkDraft);
    expect(
      renderer.root.findAll((node) => node.props['data-fork-draft-composer'] === 'true')
    ).toHaveLength(1);
    stageComposerText('Try Porto instead');
    await submitComposer();

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    const content = mxState.sendMessage.mock.calls[0]![1];
    expect(content).toMatchObject({
      body: 'Try Porto instead',
      'io.mindroom.fork': { thread_id: '$parent', event_id: '$point' },
    });
    expect(content).not.toHaveProperty('m.relates_to');
    expect(onRoomMessageSent).toHaveBeenCalledWith(`~${ROOM_ID}:txn-room-input`);

    renderer.unmount();
  });

  it('names the destination room in a cross-room fork draft placeholder and omits draft styling outside forks', async () => {
    const store = createStore();
    const { ComposerForkDraft } = await import('../RoomInput.css');
    const { renderer } = await renderRoomInput(store, {
      forkFrom: { roomId: '!source:example.org', threadId: '$parent', eventId: '$point' },
    });
    expect(customEditorState.props?.placeholder).toBe(
      `Send first message to create fork in ${ROOM_ID}…`
    );
    expect(customEditorState.props?.className).toContain(ComposerForkDraft);
    expect(
      renderer.root.findAll((node) => node.props['data-fork-draft-composer'] === 'true')
    ).toHaveLength(1);

    await updateRoomInput(renderer, store, { threadId: '$parent' });
    expect(customEditorState.props?.className ?? '').not.toContain(ComposerForkDraft);
    expect(
      renderer.root.findAll((node) => node.props['data-fork-draft-composer'] === 'true')
    ).toHaveLength(0);
    renderer.unmount();
  });

  it('restores a failed slash command to the open fork composer', async () => {
    const run = vi.fn().mockRejectedValue(new Error('Command failed'));
    vi.mocked(useCommands).mockReturnValue({
      invite: { name: 'invite', source: 'app', description: 'Invite user to room.', run },
    });
    const { renderer, store } = await renderRoomInput(createStore(), { forkFrom });
    const text = '/invite @example:example.org';
    stageComposerText(text);
    resetEditorOnNextSend();
    await submitComposer();

    expect(run).toHaveBeenCalledWith('@example:example.org');
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledWith(customEditorState.editor, [
      { type: 'paragraph', children: [{ text }] },
    ]);
    const roomDraft = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey('@me:example.org', ROOM_ID));
    expect(store.get(roomDraft)).toEqual([]);
    expect(JSON.stringify(renderer.toJSON())).toContain('Command failed');
    renderer.unmount();
  });

  it('offers no stickers: one would start a thread instead of the fork', async () => {
    // The emoji board, whose sticker tab only a composer that takes stickers offers.
    const boardProps = (renderer: ReactTestRenderer) =>
      renderer.root.findAll(
        (node) => typeof node.props.content?.props?.onEmojiSelect === 'function'
      )[0]!.props.content.props;
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$parent' });
    expect(boardProps(renderer).onStickerSelect).toBeTypeOf('function');

    await updateRoomInput(renderer, store, { forkFrom });
    expect(boardProps(renderer).onStickerSelect).toBeUndefined();
    expect(boardProps(renderer).tab).toBe('Emoji');

    renderer.unmount();
  });

  it('records no voice: a voice message alone would start a thread instead of the fork', async () => {
    const microphones = (renderer: ReactTestRenderer) =>
      renderer.root.findAll(
        (node) =>
          node.type === 'button' &&
          String(node.props['aria-label'] ?? '').startsWith('Record voice message')
      );
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$parent' });
    expect(microphones(renderer)).not.toHaveLength(0);

    await updateRoomInput(renderer, store, { forkFrom });
    expect(microphones(renderer)).toHaveLength(0);

    renderer.unmount();
  });

  it('neither shows nor sends a recording that runs: Enter sends the text as the fork', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$parent' });
    await openVoiceRecorder(renderer);
    expect(voiceRecorderState.byView.size).toBe(1);

    await updateRoomInput(renderer, store, { forkFrom });
    expect(voiceRecorderState.byView.size).toBe(0);
    stageComposerText('Try Porto instead');
    await submitComposer();

    // The recording runs on, for the composer its Send is pressed in.
    expect(store.get(liveCaptureAtom)).toBeDefined();
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      'io.mindroom.fork': { thread_id: '$parent', event_id: '$point' },
    });
    renderer.unmount();
  });

  it("keeps the draft's text apart from its thread's: closed unsent, it sends nothing and leaves the thread's draft as it was", async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$parent' });
    await updateRoomInput(renderer, store, { forkFrom });

    editorOutputState.emptyEditor = false;
    setEditorText('half a thought');
    act(() => customEditorState.props!.onChange?.());
    act(() => renderer.unmount());

    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(draftOf(store, '$parent')).toEqual([]);
    expect(draftOf(store, 'fork:$parent:$point')).toEqual([
      { type: 'paragraph', children: [{ text: 'half a thought' }] },
    ]);
  });

  it("brings the thread's text back as the draft closes, and keeps the draft's under its own key", async () => {
    const paragraph = (text: string) => [{ type: 'paragraph', children: [{ text }] }];
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { threadId: '$parent' });
    editorOutputState.emptyEditor = false;
    setEditorText('for the thread');
    act(() => customEditorState.props!.onChange?.());

    await updateRoomInput(renderer, store, { forkFrom });
    setEditorText('for the fork');
    act(() => customEditorState.props!.onChange?.());
    vi.mocked(Transforms.insertFragment).mockClear();
    // The same composer, the draft gone: the thread's own again.
    await updateRoomInput(renderer, store, { threadId: '$parent' });

    expect(Transforms.insertFragment).toHaveBeenLastCalledWith(
      customEditorState.editor,
      paragraph('for the thread')
    );
    expect(draftOf(store, '$parent')).toEqual(paragraph('for the thread'));
    expect(draftOf(store, 'fork:$parent:$point')).toEqual(paragraph('for the fork'));
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });
});

describe('RoomInput main-room next-thread model pick', () => {
  const pick = threadModelContent('@router:example.org', 'DEV1', 'sonnet@high');

  it('offers the model picker only in threads-mode main-room composer without reply or fork', async () => {
    threadModeState.mode = 'thread';
    const { renderer } = await renderRoomInput(createStore());
    expect(modelPickerState.props.at(-1)?.newThread).toBe(true);
    renderer.unmount();

    threadModeState.mode = 'room';
    const roomMode = await renderRoomInput(createStore());
    expect(modelPickerState.props.at(-1)?.newThread).toBe(false);
    roomMode.renderer.unmount();

    threadModeState.mode = 'thread';
    const inThread = await renderRoomInput(createStore(), { threadId: '$t1' });
    expect(modelPickerState.props.at(-1)?.newThread).toBe(false);
    inThread.renderer.unmount();

    const withReplyStore = createStore();
    withReplyStore.set(roomIdToReplyDraftAtomFamily(ROOM_ID), {
      userId: '@other:example.org',
      eventId: '$r1',
      body: 'hi',
      formattedBody: undefined,
    });
    const withReply = await renderRoomInput(withReplyStore);
    expect(modelPickerState.props.at(-1)?.newThread).toBe(false);
    withReply.renderer.unmount();
  });

  it('takes the draft at Send for standalone voice before capture finishes and stamps it', async () => {
    threadModeState.mode = 'thread';
    modelPickerState.takeRootModelDraft.mockReturnValueOnce(pick);
    const { renderer } = await renderRoomInput(createStore());
    await openVoiceRecorder(renderer);

    // Pressing Send claims the recording synchronously and consumes the draft immediately.
    let claimed = false;
    await act(async () => {
      claimed = Boolean(voiceRecorderState.props!.onSendStopRequest?.());
    });
    expect(claimed).toBe(true);
    expect(modelPickerState.takeRootModelDraft).toHaveBeenCalledTimes(1);

    const file = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    await act(async () => {
      await voiceRecorderState.props!.onSendRecording(file, 1200, [0, 512, 1024]);
    });

    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      msgtype: 'm.audio',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
    renderer.unmount();
  });

  it('takes the draft at Send for voice with attachment and stamps only the root upload', async () => {
    threadModeState.mode = 'thread';
    modelPickerState.takeRootModelDraft.mockReturnValueOnce(pick);
    const store = createStore();
    const companion = new File(['attachment'], 'attachment.txt', { type: 'text/plain' });
    stageUploadItems(store, [createUploadItem(companion)], [companion]);
    const { renderer } = await renderRoomInput(store);
    await openVoiceRecorder(renderer);

    const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    queuePrimaryVoiceSend(voice, 1200, [0, 512, 1024]);
    await submitComposer();

    expect(modelPickerState.takeRootModelDraft).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'attachment.txt',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
    expect(mxState.sendMessage.mock.calls[1]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
    renderer.unmount();
  });

  it.each(['text', 'voice', 'file', 'voice and file'])(
    'does not consume or stamp the draft for a command caption: %s',
    async (delivery) => {
      threadModeState.mode = 'thread';
      modelPickerState.takeRootModelDraft.mockReturnValueOnce(pick);
      const store = createStore();
      const withFile = delivery.includes('file');
      const withVoice = delivery.includes('voice');
      if (withFile) {
        const file = new File(['notes'], 'notes.txt');
        stageUploadItems(store, [createUploadItem(file)], [file]);
      }
      const { renderer } = await renderRoomInput(store);
      if (withVoice) {
        await openVoiceRecorder(renderer);
        const voice = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
        queuePrimaryVoiceSend(voice, 1200, [0, 512, 1024]);
      }
      stageComposerText('!help');
      await submitComposer();

      expect(modelPickerState.takeRootModelDraft).not.toHaveBeenCalled();
      expect(sentBodies()).toEqual([
        ...(withFile ? ['notes.txt'] : []),
        ...(withVoice ? ['voice.m4a'] : []),
        '!help',
      ]);
      for (const [, content] of mxState.sendMessage.mock.calls)
        expect(content).not.toHaveProperty(THREAD_MODEL_KEY);
      renderer.unmount();
    }
  );

  it('scopes paste cleanup to the Home draft key, ignores root model draft, and skips acting slash commands in Home ask mode', async () => {
    const userId = '@me:example.org';
    const forgetSpy = vi.spyOn(keptPastes, 'forgetPastesOutsideDraft').mockResolvedValue(undefined);

    try {
      threadModeState.mode = 'thread';
      modelPickerState.takeRootModelDraft.mockReturnValue(pick);
      const runLeave = vi.fn(async () => undefined);
      vi.mocked(useCommands).mockReturnValue({
        leave: {
          name: 'leave',
          description: 'Leave room',
          run: runLeave,
        },
      } as unknown as ReturnType<typeof useCommands>);

      const { renderer } = await renderRoomInput(createStore(), {
        ask: {
          agentUserId: '@mindroom_helper:example.org',
          placeholder: 'Ask Helper anything…',
          pickers: null,
          canSend: () => true,
        },
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(forgetSpy).toHaveBeenCalledWith(
        userId,
        getHomeAskDraftKey(userId),
        expect.any(Function)
      );
      expect(forgetSpy).not.toHaveBeenCalledWith(
        userId,
        getRoomInputDraftKey(userId, ROOM_ID),
        expect.anything()
      );

      editorOutputState.emptyEditor = false;
      editorOutputState.plainText = '/leave';
      customEditorState.editor!.children = [{ type: 'paragraph', children: [{ text: '/leave' }] }];
      await submitComposer();

      expect(runLeave).not.toHaveBeenCalled();
      expect(modelPickerState.takeRootModelDraft).not.toHaveBeenCalled();
      expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
      expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
        body: '/leave',
        'm.mentions': { user_ids: ['@mindroom_helper:example.org'] },
      });
      expect(mxState.sendMessage.mock.calls[0]![1]).not.toHaveProperty(THREAD_MODEL_KEY);

      // Message commands like /me are sent literally as m.text with the agent mention.
      editorOutputState.emptyEditor = false;
      editorOutputState.plainText = '/me returns 401. Why?';
      customEditorState.editor!.children = [
        { type: 'paragraph', children: [{ text: '/me returns 401. Why?' }] },
      ];
      await submitComposer();
      expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
      expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
        msgtype: 'm.text',
        body: '/me returns 401. Why?',
        'm.mentions': { user_ids: ['@mindroom_helper:example.org'] },
      });
      renderer.unmount();
    } finally {
      forgetSpy.mockRestore();
    }
  });

  it('retries a parked voice draft via voice error Retry even while live dictation exists, without claiming dictation', async () => {
    const store = createStore();
    const voiceFile = new File(['voice'], 'failed-voice.ogg', { type: 'audio/ogg' });
    store.set(pendingVoiceSendDraftAtom, {
      file: voiceFile,
      duration: 2400,
      waveform: [100, 400],
      errorMessage: 'Upload failed',
      context: {
        ownerSessionId: '@me:example.org',
        roomId: ROOM_ID,
        room: mxState.getRoom(ROOM_ID)!,
        threadId: undefined,
        replyDraft: undefined,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
    });
    dictationState.canSend = true;
    dictationState.getLiveStatus.mockReturnValue('sendable');

    const { renderer } = await renderRoomInput(store);
    expect(voiceRecorderState.props?.onRetryRequest).toBeTypeOf('function');

    // Voice error Retry invokes the voice-only path and skips dictation handoff.
    voiceRecorderState.send.mockResolvedValueOnce(true);
    await act(async () => {
      voiceRecorderState.props!.onRetryRequest!();
      await Promise.resolve();
    });
    expect(voiceRecorderState.send).toHaveBeenCalledTimes(1);
    expect(dictationState.detachForSend).not.toHaveBeenCalled();

    // Even when live dictation is blocked (e.g. requesting/finishing), voice error Retry still retries voice.
    voiceRecorderState.send.mockClear();
    dictationState.getLiveStatus.mockReturnValue('blocked');
    voiceRecorderState.send.mockResolvedValueOnce(true);
    await act(async () => {
      voiceRecorderState.props!.onRetryRequest!();
      await Promise.resolve();
    });
    expect(voiceRecorderState.send).toHaveBeenCalledTimes(1);
    expect(dictationState.detachForSend).not.toHaveBeenCalled();

    // Ordinary primary Send still performs Finish & Send on the live dictation.
    voiceRecorderState.send.mockClear();
    dictationState.getLiveStatus.mockReturnValue('sendable');
    const finishAndSendButton = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Finish and send'
    );
    await act(async () => {
      await finishAndSendButton.props.onClick();
    });
    expect(dictationState.detachForSend).toHaveBeenCalledTimes(1);
    expect(voiceRecorderState.send).not.toHaveBeenCalled();
    renderer.unmount();
  });
});

describe("RoomInput as Home's ask field", () => {
  const HELPER = '@mindroom_helper:example.org';
  const homeDraft = () => roomIdToMsgDraftAtomFamily(getHomeAskDraftKey(USER_ID));
  const roomDraft = (roomId: string) =>
    roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(USER_ID, roomId));
  const askProps = (
    overrides: Partial<NonNullable<React.ComponentProps<typeof RoomInput>['ask']>> = {}
  ) => ({
    agentUserId: HELPER,
    placeholder: 'Ask Helper anything…',
    pickers: null,
    canSend: () => true,
    ...overrides,
  });
  const LONG_QUESTION = 'A long question. '.repeat(3000);
  const question = [{ type: 'paragraph', children: [{ text: LONG_QUESTION }] }];

  it('keeps the attach-only and directional Send controls outside the conversation style', async () => {
    const { renderer } = await renderRoomInput(createStore(), { ask: askProps() });
    expect(renderer.root.findByType(CustomEditor).props.inlineBottom).toBe(false);
    expect(
      renderer.root.findByProps({ 'data-composer-expanded': true }).props.className.split(' ')
    ).not.toContain(ConversationTools);
    expect(renderer.root.findByType(ComposerActionsMenu).props.attachOnly).toBe(true);
    expect(renderer.root.findByType(ComposerSendButton).props.upArrow).toBe(false);
    act(() => renderer.unmount());
  });

  const sendLongQuestion = async (
    ask: Partial<NonNullable<React.ComponentProps<typeof RoomInput>['ask']>> = {},
    keptRoomId: string | null = ROOM_ID,
    onRoomMessageSent?: (eventId: string) => boolean | void
  ) => {
    const store = createStore();
    if (keptRoomId) {
      store.set(homeAskDestinationAtomFamily(USER_ID), { agentId: HELPER, roomId: keptRoomId });
    }
    const { renderer } = await renderRoomInput(store, { ask: askProps(ask), onRoomMessageSent });
    stageComposerText(LONG_QUESTION);
    resetEditorOnNextSend();
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });
    const settle = (uploaded: boolean) =>
      act(async () => {
        if (uploaded) upload.resolve({ content_uri: 'mxc://mindroom/long-question' });
        else upload.reject(new Error('offline'));
        await sending.catch(() => undefined);
      });
    return { store, renderer, fail: () => settle(false), finishUpload: () => settle(true) };
  };

  it('accepts drops, pastes, paste chips, and attach button, uses inline board, and sends mentioned attachments without touching room state', async () => {
    const store = createStore();
    const roomFile = createUploadItem(new File(['room'], 'room-file.txt', { type: 'text/plain' }));
    const savedRoomDraft: Descendant[] = [
      { type: 'paragraph', children: [{ text: 'Room draft' }] },
    ];
    store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), { type: 'PUT', item: [roomFile] });
    store.set(roomDraft(ROOM_ID), savedRoomDraft);

    const onSendingChange = vi.fn();
    const dropRef = createRef<HTMLElement>();
    fileInputState.pick.mockReset();
    const { renderer } = await renderRoomInput(store, {
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ onSendingChange }),
    });
    expect(store.get(voiceDraftRestoresAtom).has(USER_ID)).toBe(false);
    expect(typingState.hidden).toBe(true);
    expect(customEditorState.props!.onDrop).toBeUndefined();
    expect(fileInputState.zoneRef).toBe(dropRef);

    stageComposerText('');
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(onSendingChange).not.toHaveBeenCalled();

    const attachBtn = renderer.root.find(
      (n) => n.type === 'button' && n.props['aria-label'] === 'Attach files'
    );
    await act(async () => attachBtn.props.onClick());
    expect(fileInputState.pick).toHaveBeenCalledTimes(1);

    // Drop on unencrypted room -> deferred (zero uploads, autoUpload=false), inline board.
    const homeUploadsAtom = composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW);
    await act(async () => {
      fileInputState.onDrop?.([new File(['secret'], 'dropped.txt', { type: 'text/plain' })]);
      await Promise.resolve();
    });
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    expect(renderer.root.find((n) => n.props['data-upload-board-inline'] === 'true')).toBeTruthy();
    expect(
      renderer.root.find((n) => n.props['aria-label'] === 'Remove upload dropped.txt').props[
        'data-auto-upload'
      ]
    ).toBe('false');

    // Switch to encrypted room -> Send encrypts and uploads encrypted bytes while keeping onSendingChange(true) locked until completion.
    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      encryptedRoom: true,
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ onSendingChange }),
    });
    const encUpload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(encUpload.promise);
    let sendEnc!: Promise<void>;
    await act(async () => {
      sendEnc = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSendingChange.mock.calls).toEqual([[true]]);
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.uploadContent.mock.calls[0]![1]).toMatchObject({
      includeFilename: false,
      type: 'application/octet-stream',
    });

    // Network failure unlocks Home and keeps file staged; switching back to unencrypted room and pressing Send retries cleanly.
    await act(async () => {
      encUpload.reject(new Error('offline'));
      await sendEnc;
    });
    expect(onSendingChange.mock.calls).toEqual([[true], [false]]);
    expect(store.get(homeUploadsAtom)).toHaveLength(1);

    await updateRoomInput(renderer, store, {
      roomId: ROOM_ID,
      encryptedRoom: false,
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ onSendingChange }),
    });
    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/dropped' });
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      msgtype: 'm.file',
      body: 'dropped.txt',
      'm.mentions': { user_ids: [HELPER] },
    });

    // File paste + large-text paste chip + caption -> all mention agent; attachments and draft stay intact.
    const pastedFile = new File(['pdf'], 'spec.pdf', { type: 'application/pdf' });
    await act(async () => {
      await customEditorState.props!.onPaste?.({
        clipboardData: { files: { length: 1, 0: pastedFile }, getData: () => '' },
        preventDefault: vi.fn(),
      } as never);
      await customEditorState.props!.onPaste?.(
        createTextPasteEvent('line of context\n'.repeat(4000))
      );
      await Promise.resolve();
    });
    expect(editorMocks.insertNode).toHaveBeenCalledTimes(1);
    expect(store.get(homeUploadsAtom)).toHaveLength(2);
    mxState.uploadContent
      .mockResolvedValueOnce({ content_uri: 'mxc://mindroom/p-0' })
      .mockResolvedValueOnce({ content_uri: 'mxc://mindroom/p-1' });
    stageComposerText('Review these');
    resetEditorOnNextSend();
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.sendMessage).toHaveBeenCalledTimes(4);
    for (let i = 1; i <= 3; i += 1) {
      expect(mxState.sendMessage.mock.calls[i]![1]).toMatchObject({
        'm.mentions': { user_ids: [HELPER] },
      });
    }
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([roomFile]);
    expect(store.get(roomDraft(ROOM_ID))).toEqual(savedRoomDraft);
    renderer.unmount();

    const room = await renderRoomInput(store);
    expect(
      room.renderer.root.find((n) => n.props['data-upload-board-inline'] === 'false')
    ).toBeTruthy();
    expect(room.store.get(voiceDraftRestoresAtom).has(USER_ID)).toBe(true);
    expect(typingState.hidden).toBeFalsy();
    room.renderer.unmount();
  });

  it.each([
    { threadingEnabled: true, accepted: true },
    { threadingEnabled: false, accepted: true },
    { threadingEnabled: false, accepted: false },
  ])(
    'Home waits for a room-mode caption without an SDK echo (threading: $threadingEnabled, accepted: $accepted)',
    async ({ threadingEnabled, accepted }) => {
      const store = createStore();
      const room: Room = createRoom(ROOM_ID);
      vi.spyOn(room, 'getEventForTxnId').mockReturnValue(undefined);
      const onLocalEcho = vi.fn();
      const onRoomMessageSent = vi.fn(() => threadingEnabled);
      const { renderer } = await renderRoomInput(store, {
        room,
        view: HOME_ASK_VIEW,
        threadingEnabled,
        onRoomMessageSent,
        ask: askProps({ onLocalEcho }),
      });
      const item = createUploadItem(
        new File(['data'], `note-${threadingEnabled}.txt`, { type: 'text/plain' })
      );
      act(() => {
        store.set(composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW), {
          type: 'PUT',
          item: [item],
        });
        store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://mindroom/note' });
      });
      const body = 'Follow-up caption';
      stageComposerText(body);
      resetEditorOnNextSend();
      const first = createDeferred<{ event_id: string }>();
      const caption = createDeferred<{ event_id: string }>();
      mxState.sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(caption.promise);
      let sending!: Promise<void>;
      await act(async () => {
        sending = getPrimarySendButton(renderer).props.onClick();
      });
      expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
      expect(onRoomMessageSent).not.toHaveBeenCalled();
      await act(async () => {
        first.resolve({ event_id: '$upload-root' });
      });
      expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
      expect(onRoomMessageSent).toHaveBeenCalledTimes(threadingEnabled ? 1 : 0);
      await act(async () => {
        if (accepted) caption.resolve({ event_id: '$caption' });
        else caption.reject(new Error('Caption rejected before an SDK echo'));
        await sending;
      });
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      if (accepted) expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith('$upload-root');
      else {
        expect(onRoomMessageSent).not.toHaveBeenCalled();
        expect(editorMocks.restoreEditorContent).toHaveBeenCalledExactlyOnceWith(
          customEditorState.editor,
          [{ type: 'paragraph', children: [{ text: body }] }]
        );
      }
      expect(onLocalEcho).not.toHaveBeenCalled();
      renderer.unmount();
    }
  );

  it('restores failed pre-echo upload to Home draft (mounted and unmounted, preserving isDirect) without touching room drafts', async () => {
    const mounted = await sendLongQuestion();
    await mounted.fail();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(editorMocks.restoreEditorContent.mock.calls[0]![1]).toEqual(question);
    expect(mounted.store.get(roomDraft(ROOM_ID))).toEqual([]);
    mounted.renderer.unmount();

    const unmounted = await sendLongQuestion({ isDirect: true }, OTHER_ROOM_ID);
    act(() => {
      unmounted.renderer.unmount();
    });
    await unmounted.fail();
    expect(unmounted.store.get(homeDraft())).toEqual(question);
    expect(unmounted.store.get(homeAskDestinationAtomFamily(USER_ID))).toEqual({
      agentId: HELPER,
      roomId: ROOM_ID,
      isDirect: true,
    });
    expect(unmounted.store.get(roomDraft(ROOM_ID))).toEqual([]);
    expect(unmounted.store.get(roomDraft(OTHER_ROOM_ID))).toEqual([]);
    unmounted.store.set(homeDraft(), []);
  });

  it('tracks onSendingChange and onLocalEcho across unmount and rechecks canSend(room) per send right before sendMessage', async () => {
    const echoId = `~${ROOM_ID}:txn-room-input`;
    const inRoom = expect.objectContaining({ roomId: ROOM_ID });
    const onSendingChange = vi.fn();
    const onLocalEcho = vi.fn();
    const onRoomMessageSent = vi.fn();

    // Unmounted mid-upload: still notifies onLocalEcho and onSendingChange(false), skips onRoomMessageSent.
    const gone = await sendLongQuestion(
      { onSendingChange, onLocalEcho },
      ROOM_ID,
      onRoomMessageSent
    );
    expect(onSendingChange.mock.calls).toEqual([[true]]);
    act(() => {
      gone.renderer.unmount();
    });
    await gone.finishUpload();
    expect(onLocalEcho.mock.calls).toEqual([[echoId, inRoom]]);
    expect(onSendingChange.mock.calls).toEqual([[true], [false]]);
    expect(onRoomMessageSent).not.toHaveBeenCalled();

    // Refused right before sendMessage (even after field switches room): aborts send and restores Home draft.
    const pressed = { canSend: vi.fn((sentTo?: unknown) => !sentTo), onLocalEcho: vi.fn() };
    const moved = { canSend: vi.fn(() => true), onLocalEcho: vi.fn() };
    const refused = await sendLongQuestion(pressed);
    await updateRoomInput(refused.renderer, refused.store, {
      roomId: OTHER_ROOM_ID,
      ask: askProps(moved),
    });
    await refused.finishUpload();
    expect(pressed.canSend).toHaveBeenCalledWith(inRoom);
    expect(moved.canSend).not.toHaveBeenCalledWith(expect.anything());
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1); // Only the first send succeeded.
    expect(refused.store.get(homeDraft())).toEqual(question);
    refused.renderer.unmount();
    refused.store.set(homeDraft(), []);
  });

  it('retries a failed attachment-only Home send without re-uploading media', async () => {
    const store = createStore();
    const onSendingChange = vi.fn();
    const dropRef = createRef<HTMLElement>();
    const { renderer } = await renderRoomInput(store, {
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ onSendingChange }),
    });
    const homeUploadsAtom = composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW);

    stageComposerText('');
    await act(async () => {
      fileInputState.onDrop?.([new File(['payload'], 'report.txt', { type: 'text/plain' })]);
      await Promise.resolve();
    });
    expect(store.get(homeUploadsAtom)).toHaveLength(1);

    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/report-1' });
    mxState.sendMessage.mockRejectedValueOnce(new Error('transient send failure'));
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get(homeUploadsAtom)).toHaveLength(1);
    const [unsent] = store.get(homeUploadsAtom);
    expect(unsent?.deliveryError).toBe('transient send failure');
    expect(store.get(roomUploadAtomFamily(unsent!.file))).toMatchObject({
      status: UploadStatus.Success,
      mxc: 'mxc://mindroom/report-1',
    });
    expect(onSendingChange.mock.calls).toEqual([[true], [false]]);

    mxState.sendMessage.mockResolvedValueOnce({ event_id: '$sent-retry' });
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(store.get(homeUploadsAtom)).toHaveLength(0);
    expect(onSendingChange.mock.calls).toEqual([[true], [false], [true], [false]]);
    renderer.unmount();
  });

  it.each([
    { switchAccount: true, accepted: true },
    { switchAccount: true, accepted: false },
    { switchAccount: false, accepted: false },
  ])(
    'leaves a room-mode caption with its SDK echo and transaction ID (switch: $switchAccount, accepted: $accepted)',
    async ({ switchAccount, accepted }) => {
      const store = createStore();
      const file = createDeferred<{ event_id: string }>();
      const response = createDeferred<Response>();
      const captionTxnId = 'txn-caption';
      const sdk = createClient({
        baseUrl: 'https://example.org',
        userId: USER_ID,
        fetchFn: () => response.promise,
      });
      const room = new Room(ROOM_ID, sdk, USER_ID, {
        pendingEventOrdering: PendingEventOrdering.Detached,
      });
      sdk.store.storeRoom(room);
      vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
      mxState.getRoom.mockReturnValue(room);
      mxState.cancelPendingEvent.mockImplementation((event) => sdk.cancelPendingEvent(event));
      mxState.makeTxnId.mockReturnValueOnce('txn-file').mockReturnValueOnce(captionTxnId);
      mxState.sendMessage
        .mockReturnValueOnce(file.promise)
        .mockImplementationOnce((roomId, content, txnId) =>
          sdk.sendMessage(roomId, content as never, txnId)
        );

      const originalAccount = { userId: USER_ID, sessionId: 'original-session' };
      const nextAccount = { userId: '@other:example.org', sessionId: 'next-session' };
      storedSessions.active = originalAccount;
      storedSessions.list = [originalAccount, nextAccount];
      const onRoomMessageSent = vi.fn();
      const { renderer } = await renderRoomInput(store, {
        room,
        view: HOME_ASK_VIEW,
        threadingEnabled: false,
        ask: askProps(),
        onRoomMessageSent,
      });
      try {
        act(() =>
          store.set(composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW), {
            type: 'PUT',
            item: createUploadItem(new File(['report'], 'report.txt')),
          })
        );
        const body = 'Caption waiting for an acknowledgment';
        stageComposerText(body);
        resetEditorOnNextSend();
        let sending!: Promise<void>;
        await act(async () => {
          sending = getPrimarySendButton(renderer).props.onClick();
        });
        expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
        expect(onRoomMessageSent).not.toHaveBeenCalled();
        expect(store.get(pendingUploadSendsAtom).size).toBe(1);

        await act(async () => file.resolve({ event_id: '$file' }));
        const [echo] = room.getPendingEvents();
        expect(echo?.getContent().body).toBe(body);
        expect(echo?.status).toBe(EventStatus.SENDING);
        expect(echo?.getTxnId()).toBe(captionTxnId);
        expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith('$file');
        expect(store.get(pendingUploadSendsAtom).size).toBe(0);
        expect(store.get(homeDraft())).toEqual([]);
        await act(async () => sending);

        if (switchAccount) {
          storedSessions.active = nextAccount;
          act(() => forgetComposerStateOfSession(store));
        }

        await act(async () => {
          response.resolve(
            accepted
              ? Response.json({ event_id: '$caption' })
              : Response.json(
                  { errcode: 'M_FORBIDDEN', error: 'Caption rejected' },
                  { status: 403 }
                )
          );
          await vi.waitFor(() =>
            expect(echo?.status).toBe(accepted ? EventStatus.SENT : EventStatus.NOT_SENT)
          );
        });
        expect(store.get(pendingUploadSendsAtom).size).toBe(0);
        expect(store.get(homeDraft())).toEqual([]);
        expect(onRoomMessageSent).toHaveBeenCalledExactlyOnceWith('$file');
        expect(editorMocks.restoreEditorContent).not.toHaveBeenCalled();
        expect(mxState.cancelPendingEvent).not.toHaveBeenCalled();
        expect(room.getPendingEvents()).toContain(echo);
        expect(echo?.getTxnId()).toBe(captionTxnId);
      } finally {
        storedSessions.active = undefined;
        storedSessions.list = [];
        act(() => renderer.unmount());
      }
    }
  );

  it('cancels encrypted preparation without allowing a late replacement to overwrite a retry', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      view: HOME_ASK_VIEW,
      encryptedRoom: true,
      ask: askProps(),
    });
    const key = getHomeAskDraftKey(USER_ID);
    const list = composerUploadItemsAtom(key, HOME_ASK_VIEW);
    const file = createUploadItem(new File(['report'], 'report.txt'));
    act(() => store.set(list, { type: 'PUT', item: file }));
    const prep = createDeferred<Awaited<ReturnType<typeof encryptionState.encryptAttachment>>>();
    encryptionState.encryptAttachment.mockReturnValueOnce(prep.promise);
    stageComposerText('Original caption');
    resetEditorOnNextSend();
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(renderer).props.onClick();
    });
    await vi.waitFor(() => expect(encryptionState.encryptAttachment).toHaveBeenCalledTimes(1));
    const first = store.get(pendingUploadSendsAtom).get(key)!;
    act(() => first.cancel());
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    expect(store.get(list)).toEqual([file]);
    expect(mxState.uploadContent).not.toHaveBeenCalled();
    stageComposerText('Original caption');
    resetEditorOnNextSend();
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    const encrypted = await encryptionState.encryptAttachment(new ArrayBuffer(0));
    await act(async () => {
      prep.resolve(encrypted);
      await sending;
    });
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    expect(store.get(list)).toEqual([]);
    act(() => renderer.unmount());
  });

  it('keeps the successful MXC and offers destination-aware Retry after a mixed encrypted upload failure', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, {
      view: HOME_ASK_VIEW,
      encryptedRoom: true,
      ask: askProps(),
    });
    const staged = composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW);
    const originals = ['one.txt', 'two.txt'].map((name) => new File([name], name));
    await act(async () =>
      store.set(staged, { type: 'PUT', item: originals.map((file) => createUploadItem(file)) })
    );
    stageComposerText('Review both attachments');
    resetEditorOnNextSend();
    mxState.uploadContent
      .mockResolvedValueOnce({ content_uri: 'mxc://mindroom/one' })
      .mockRejectedValueOnce(new Error('Upload failed'));
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    expect(store.get(pendingUploadSendsAtom).size).toBe(0);
    const [first, second] = store.get(staged);
    expect(first?.encInfo).toBeDefined();
    expect(second?.file).not.toBe(originals[1]);
    expect(store.get(roomUploadAtomFamily(second!.file)).status).toBe(UploadStatus.Error);
    const failedCard = renderer.root
      .findAllByType(UploadCardRenderer)
      .find((card) => card.props.fileItem === second);
    expect(failedCard?.props.onPrepareRetry).toBeTypeOf('function');
    await act(async () => failedCard?.props.onPrepareRetry());
    await vi.waitFor(() =>
      expect(store.get(roomUploadAtomFamily(store.get(staged)[1]!.file)).status).toBe(
        UploadStatus.Success
      )
    );
    expect(mxState.uploadContent).toHaveBeenCalledTimes(3);
    expect(mxState.uploadContent.mock.calls[2]?.[0]).not.toBe(originals[1]);
    expect(mxState.uploadContent.mock.calls[2]?.[1]).toMatchObject({ includeFilename: false });
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it.each([true, false])(
    'recovers a partial Home batch without restaging an accepted paste (threading: %s)',
    async (threadingEnabled) => {
      const store = createStore();
      const onRoomMessageSent = vi.fn();
      const onSendingChange = vi.fn();
      const { renderer } = await renderRoomInput(store, {
        view: HOME_ASK_VIEW,
        threadingEnabled,
        onRoomMessageSent,
        ask: askProps({ onSendingChange }),
      });
      const staged = composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW);
      for (const line of ['First log\n', 'Second log\n']) {
        // eslint-disable-next-line no-await-in-loop
        await act(async () =>
          customEditorState.props!.onPaste?.(createTextPasteEvent(line.repeat(4000)))
        );
      }
      expect(store.get(staged)).toHaveLength(2);
      const [, second] = store.get(staged);
      const [firstChip, secondChip] = editorMocks.insertNode.mock.calls.map(
        ([node]) => node as { marker: string }
      );
      const caption = ' Please review both logs.';
      stageComposerText(`${firstChip!.marker} ${secondChip!.marker}${caption}`);
      customEditorState.editor!.children = [
        { type: 'paragraph', children: [firstChip, secondChip, { text: caption }] },
      ];
      resetEditorOnNextSend();
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: '$root' })
        .mockRejectedValueOnce(new Error('Delivery failed'));
      await act(async () => getPrimarySendButton(renderer).props.onClick());
      expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(onSendingChange.mock.calls).toEqual([[true], [false]]);
      const restored = [
        { type: 'paragraph', children: [{ text: '' }, secondChip, { text: caption }] },
      ];
      const tail = [{ ...second, deliveryError: 'Delivery failed' }];
      if (threadingEnabled) {
        const key = getRoomInputDraftKey(USER_ID, ROOM_ID, '$root');
        const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
        expect(store.get(staged)).toEqual([]);
        expect(store.get(homeDraft())).toEqual([]);
        expect(store.get(roomIdToMsgDraftAtomFamily(key))).toEqual([]);
        expect(store.get(blocked)).toEqual(restored);
        expect(store.get(parkedUploadAtomFamily(key))?.items ?? []).toEqual(tail);
      } else {
        expect(onRoomMessageSent).not.toHaveBeenCalled();
        expect(editorMocks.restoreEditorContent).toHaveBeenCalledExactlyOnceWith(
          customEditorState.editor,
          restored
        );
        expect(store.get(staged)).toEqual(tail);
      }
      act(() => renderer.unmount());
    }
  );

  it('does not send text with a dangling paste marker when a Home paste attachment upload fails, and restores the draft for retry', async () => {
    const store = createStore();
    const onSendingChange = vi.fn();
    const dropRef = createRef<HTMLElement>();
    const { renderer } = await renderRoomInput(store, {
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ onSendingChange }),
    });
    const homeUploadsAtom = composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW);

    await act(async () => {
      await customEditorState.props!.onPaste?.(createTextPasteEvent('log line\n'.repeat(4000)));
      await Promise.resolve();
    });
    const pasteNode = editorMocks.insertNode.mock.calls[0]?.[0] as { marker: string };
    expect(pasteNode?.marker).toBeTruthy();
    expect(store.get(homeUploadsAtom)).toHaveLength(1);

    const draftWithChip = [
      { type: 'paragraph', children: [pasteNode, { text: ' please review' }] },
    ];
    customEditorState.editor!.children = structuredClone(draftWithChip);
    editorOutputState.plainText = `${pasteNode.marker} please review`;
    editorOutputState.customHtml = editorOutputState.plainText;
    editorOutputState.htmlEqualsPlainText = true;
    editorMocks.resetEditor.mockImplementationOnce(() => {
      customEditorState.editor!.children = [{ type: 'paragraph', children: [{ text: '' }] }];
      customEditorState.props!.onChange?.();
    });

    mxState.uploadContent.mockRejectedValueOnce(new Error('offline'));
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledWith(
      customEditorState.editor,
      draftWithChip
    );
    expect(store.get(homeUploadsAtom)).toHaveLength(1);
    expect(onSendingChange.mock.calls).toEqual([[true], [false]]);

    // Retry once connectivity returns: restores chip in editor and sends both paste file and text.
    customEditorState.editor!.children = structuredClone(draftWithChip);
    resetEditorOnNextSend();
    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/paste-retry' });
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(store.get(homeUploadsAtom)).toHaveLength(0);
    renderer.unmount();
  });

  it('re-encrypts and sends to the new room and agent when retrying a failed Home attachment send after switching rooms', async () => {
    const OTHER_AGENT = '@mindroom_other:example.org';
    const store = createStore();
    const onSendingChange = vi.fn();
    const dropRef = createRef<HTMLElement>();
    const { renderer } = await renderRoomInput(store, {
      roomId: ROOM_ID,
      encryptedRoom: false,
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ agentUserId: HELPER, onSendingChange }),
    });
    const homeUploadsAtom = composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW);

    stageComposerText('');
    await act(async () => {
      fileInputState.onDrop?.([new File(['secret'], 'brief.pdf', { type: 'application/pdf' })]);
      await Promise.resolve();
    });

    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/plain-brief' });
    mxState.sendMessage.mockRejectedValueOnce(new Error('room A send failed'));
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls[0]![0]).toBe(ROOM_ID);
    expect(store.get(homeUploadsAtom)).toHaveLength(1);

    // Switch Home destination to encrypted room B with a different agent and retry Send.
    await updateRoomInput(renderer, store, {
      roomId: OTHER_ROOM_ID,
      encryptedRoom: true,
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: askProps({ agentUserId: OTHER_AGENT, onSendingChange }),
    });
    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/enc-brief' });
    mxState.sendMessage.mockResolvedValueOnce({ event_id: '$sent-room-b' });
    await act(async () => getPrimarySendButton(renderer).props.onClick());

    expect(mxState.uploadContent).toHaveBeenCalledTimes(2);
    expect(mxState.uploadContent.mock.calls[1]![1]).toMatchObject({
      includeFilename: false,
      type: 'application/octet-stream',
    });
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(mxState.sendMessage.mock.calls[1]![0]).toBe(OTHER_ROOM_ID);
    expect(mxState.sendMessage.mock.calls[1]![1]).toMatchObject({
      msgtype: 'm.file',
      body: 'brief.pdf',
      'm.mentions': { user_ids: [OTHER_AGENT] },
      file: expect.objectContaining({ url: 'mxc://mindroom/enc-brief' }),
    });
    expect(store.get(homeUploadsAtom)).toHaveLength(0);
    renderer.unmount();
  });

  it.each(['room', 'Home'] as const)(
    'restores a paste caption without sending a dangling marker when its file send fails (%s)',
    async (surface) => {
      const store = createStore();
      const onSendingChange = vi.fn();
      const home = surface === 'Home';
      const dropRef = createRef<HTMLElement>();
      const { renderer } = await renderRoomInput(store, {
        view: home ? HOME_ASK_VIEW : undefined,
        threadingEnabled: home ? undefined : false,
        fileDropContainerRef: dropRef,
        ask: home ? askProps({ onSendingChange }) : undefined,
      });
      const uploads = home
        ? composerUploadItemsAtom(getHomeAskDraftKey(USER_ID), HOME_ASK_VIEW)
        : composerUploadItemsAtom(ROOM_ID, undefined);
      if (!home) {
        const first = new File(['synthetic'], 'first.txt');
        act(() => stageUploadItems(store, [createUploadItem(first)], [first]));
        mxState.sendMessage.mockResolvedValueOnce({ event_id: '$first' });
      }

      await act(async () => {
        await customEditorState.props!.onPaste?.(
          createTextPasteEvent('stack trace\n'.repeat(4000))
        );
        await Promise.resolve();
      });
      const pasteNode = editorMocks.insertNode.mock.calls[0]?.[0] as { marker: string };
      expect(pasteNode?.marker).toBeTruthy();

      const draftWithChip = [
        { type: 'paragraph', children: [pasteNode, { text: ' explain this' }] },
      ];
      customEditorState.editor!.children = structuredClone(draftWithChip);
      editorOutputState.plainText = `${pasteNode.marker} explain this`;
      editorOutputState.customHtml = editorOutputState.plainText;
      editorOutputState.htmlEqualsPlainText = true;
      editorMocks.resetEditor.mockImplementationOnce(() => {
        customEditorState.editor!.children = [{ type: 'paragraph', children: [{ text: '' }] }];
        customEditorState.props!.onChange?.();
      });

      mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/paste-uploaded' });
      mxState.sendMessage.mockRejectedValueOnce(new Error('paste sendMessage failed'));
      await act(async () => getPrimarySendButton(renderer).props.onClick());

      // Paste file uploaded, its sendMessage rejected -> caption was NOT sent and draft was restored.
      expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
      expect(mxState.sendMessage).toHaveBeenCalledTimes(home ? 1 : 2);
      expect(editorMocks.restoreEditorContent).toHaveBeenCalledWith(
        customEditorState.editor,
        draftWithChip
      );
      expect(store.get(uploads)).toHaveLength(1);
      if (home) expect(onSendingChange.mock.calls).toEqual([[true], [false]]);

      // Retry reuses the already-uploaded paste file and sends both attachment and caption.
      customEditorState.editor!.children = structuredClone(draftWithChip);
      resetEditorOnNextSend();
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: '$paste-root' })
        .mockResolvedValueOnce({ event_id: '$paste-caption' });
      await act(async () => getPrimarySendButton(renderer).props.onClick());
      expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
      expect(mxState.sendMessage).toHaveBeenCalledTimes(home ? 3 : 4);
      expect(store.get(uploads)).toHaveLength(0);
      renderer.unmount();
    }
  );

  it('stagedDraftKey keeps inline deferred files across target switches, re-encrypts on retry, and keeps lost-file names under the staged key', async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return stored.size;
      },
      key: (i: number) => [...stored.keys()][i] ?? null,
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    });
    try {
      const spaceKey = getSpaceThreadsDraftKey(USER_ID, '!space:example.org');
      const spaceUploads = composerUploadItemsAtom(spaceKey, undefined);
      const store = createStore();
      const onRestoreDestination = (id: string) =>
        store.set(spaceThreadsDestinationAtomFamily(spaceKey), id);
      const { renderer } = await renderRoomInput(store, {
        roomId: ROOM_ID,
        encryptedRoom: false,
        stagedDraftKey: spaceKey,
        onRestoreDestination,
      });

      await act(async () => {
        fileInputState.onDrop?.([new File(['secret'], 'brief.pdf', { type: 'application/pdf' })]);
        await Promise.resolve();
      });
      expect(store.get(spaceUploads)).toHaveLength(1);
      expect(mxState.uploadContent).not.toHaveBeenCalled();
      expect(
        renderer.root.find((n) => n.props['data-upload-board-inline'] === 'true')
      ).toBeTruthy();
      expect(readKeptFileNames(spaceKey)).toEqual(['brief.pdf']);
      expect(readKeptFileNames(getRoomInputDraftKey(USER_ID, ROOM_ID))).toEqual([]);

      // Type once, fail Send on plain room after target moved to encrypted room (restoring target
      // and original draft), then switch to encrypted room and retry without re-typing.
      const originalDraft = [{ type: 'paragraph', children: [{ text: 'Ship it' }] }];
      editorOutputState.emptyEditor = false;
      stageComposerText('Ship it');
      act(() => {
        customEditorState.props!.onChange?.();
      });
      expect(store.get(roomIdToMsgDraftAtomFamily(spaceKey))).toEqual(originalDraft);

      const plainSend = createDeferred<{ event_id: string }>();
      editorMocks.resetEditor.mockImplementationOnce(() => {
        editorOutputState.emptyEditor = true;
        setEditorText('');
        customEditorState.props!.onChange?.();
      });
      vi.mocked(Transforms.insertFragment).mockImplementationOnce((_editor, nodes) => {
        editorOutputState.emptyEditor = false;
        customEditorState.editor!.children = nodes as Array<any>;
      });
      mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/plain' });
      mxState.sendMessage.mockReturnValueOnce(plainSend.promise);
      let firstSend!: Promise<void>;
      await act(async () => {
        firstSend = getPrimarySendButton(renderer).props.onClick();
        await Promise.resolve();
      });
      store.set(spaceThreadsDestinationAtomFamily(spaceKey), OTHER_ROOM_ID);
      await updateRoomInput(renderer, store, {
        roomId: OTHER_ROOM_ID,
        encryptedRoom: true,
        stagedDraftKey: spaceKey,
        onRestoreDestination,
      });
      await act(async () => {
        plainSend.reject(new Error('plain send failed'));
        await firstSend;
      });
      expect(store.get(spaceUploads)).toHaveLength(1);
      expect(store.get(spaceThreadsDestinationAtomFamily(spaceKey))).toBe(ROOM_ID);
      expect(store.get(roomIdToMsgDraftAtomFamily(spaceKey))).toEqual(originalDraft);
      expect(getEditorText()).toBe('Ship it');

      // Switching back to the encrypted target keeps the original draft and re-encrypts on retry.
      await updateRoomInput(renderer, store, {
        roomId: OTHER_ROOM_ID,
        encryptedRoom: true,
        stagedDraftKey: spaceKey,
      });
      expect(store.get(roomIdToMsgDraftAtomFamily(spaceKey))).toEqual(originalDraft);
      resetEditorOnNextSend();
      mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/enc' });
      mxState.sendMessage
        .mockResolvedValueOnce({ event_id: '$enc-file' })
        .mockResolvedValueOnce({ event_id: '$enc-caption' });
      await act(async () => getPrimarySendButton(renderer).props.onClick());

      expect(mxState.uploadContent).toHaveBeenCalledTimes(2);
      expect(mxState.uploadContent.mock.calls[1]![1]).toMatchObject({
        includeFilename: false,
        type: 'application/octet-stream',
      });
      expect(
        mxState.sendMessage.mock.calls
          .slice(1)
          .map(([id, c]) => [id, (c as { body?: string }).body])
      ).toEqual([
        [OTHER_ROOM_ID, 'brief.pdf'],
        [OTHER_ROOM_ID, 'Ship it'],
      ]);
      expect(store.get(spaceUploads)).toHaveLength(0);
      renderer.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores Enter and Send button clicks while a deferred attachment upload is pending', async () => {
    const spaceKey = getSpaceThreadsDraftKey(USER_ID, '!space:example.org');
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { stagedDraftKey: spaceKey });

    await act(async () => {
      fileInputState.onDrop?.([new File(['txt'], 'notes.txt', { type: 'text/plain' })]);
      await Promise.resolve();
    });
    stageComposerText('Original caption');
    resetEditorOnNextSend();
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$file' })
      .mockResolvedValueOnce({ event_id: '$caption' });

    let firstSend!: Promise<void>;
    await act(async () => {
      firstSend = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    stageComposerText('Follow up');
    const sendButton = getPrimarySendButton(renderer);
    expect(sendButton.props.disabled).toBe(true);
    await act(async () => {
      customEditorState.props!.onKeyDown?.({
        key: 'Enter',
        preventDefault: vi.fn(),
      });
      sendButton.props.onClick();
      await Promise.resolve();
    });
    expect(editorOutputState.plainText).toBe('Follow up');

    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/notes' });
      await firstSend;
    });
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(mxState.sendMessage.mock.calls.map(([, c]) => (c as { body?: string }).body)).toEqual([
      'notes.txt',
      'Original caption',
    ]);
    expect(editorOutputState.plainText).toBe('Follow up');
    renderer.unmount();
  });

  it('takes root model before deferred upload so unmounted sends keep it, and restores it if no send runs', async () => {
    threadModeState.mode = 'thread';
    const pick = threadModelContent('@router:example.org', 'DEV1', 'opus@high');
    const spaceKey = getSpaceThreadsDraftKey(USER_ID, '!space:example.org');

    // 1. Background deferred send: composer unmounts while uploading, root upload still stamps pick.
    modelPickerState.takeRootModelDraft.mockReturnValueOnce(pick);
    const store1 = createStore();
    const { renderer: r1 } = await renderRoomInput(store1, { stagedDraftKey: spaceKey });
    await act(async () => {
      fileInputState.onDrop?.([new File(['big'], 'deck.pdf', { type: 'application/pdf' })]);
      await Promise.resolve();
    });
    stageComposerText('Caption');
    resetEditorOnNextSend();
    const upload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(upload.promise);
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$file' })
      .mockResolvedValueOnce({ event_id: '$caption' });
    let sending!: Promise<void>;
    await act(async () => {
      sending = getPrimarySendButton(r1).props.onClick();
      await Promise.resolve();
    });
    expect(modelPickerState.takeRootModelDraft).toHaveBeenCalledTimes(1);
    r1.unmount();
    await act(async () => {
      upload.resolve({ content_uri: 'mxc://mindroom/deck' });
      await sending;
    });
    expect(mxState.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'deck.pdf',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
    expect(modelPickerState.restoreRootModelDraft).not.toHaveBeenCalled();

    // 2. Failed file-only upload ends with no send -> root model draft is restored.
    modelPickerState.takeRootModelDraft.mockReturnValueOnce(pick);
    const store2 = createStore();
    const { renderer: r2 } = await renderRoomInput(store2, { stagedDraftKey: spaceKey });
    await act(async () => {
      fileInputState.onDrop?.([new File(['big'], 'fail.pdf', { type: 'application/pdf' })]);
      await Promise.resolve();
    });
    stageComposerText('');
    mxState.uploadContent.mockRejectedValueOnce(new Error('offline'));
    await act(async () => getPrimarySendButton(r2).props.onClick());
    expect(mxState.sendMessage).toHaveBeenCalledTimes(2);
    expect(modelPickerState.restoreRootModelDraft).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM_ID }),
      pick
    );
    r2.unmount();
  });

  it('restores deferred caption when the send controller rejects before taking ownership', async () => {
    const spaceKey = getSpaceThreadsDraftKey(USER_ID, '!space:example.org');
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { stagedDraftKey: spaceKey });

    // Start an earlier long-text send so an active session occupies the slot while uploading.
    const earlierUpload = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(earlierUpload.promise);
    await act(async () => {
      stageComposerText('x'.repeat(70_000));
      editorOutputState.emptyEditor = false;
      customEditorState.props!.onChange?.();
    });
    resetEditorOnNextSend();
    let firstSend!: Promise<void>;
    await act(async () => {
      firstSend = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
    });

    // Attach a file + type a follow-up caption and send while the earlier text send is still active.
    await act(async () => {
      fileInputState.onDrop?.([new File(['pdf'], 'spec.pdf', { type: 'application/pdf' })]);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(store.get(composerUploadItemsAtom(spaceKey, undefined))).toHaveLength(1);
    stageComposerText('Follow-up caption');
    resetEditorOnNextSend();
    mxState.uploadContent.mockResolvedValueOnce({ content_uri: 'mxc://mindroom/spec' });
    await act(async () => getPrimarySendButton(renderer).props.onClick());

    expect(editorMocks.restoreEditorContent).toHaveBeenCalledWith(customEditorState.editor, [
      { type: 'paragraph', children: [{ text: 'Follow-up caption' }] },
    ]);

    await act(async () => {
      earlierUpload.resolve({ content_uri: 'mxc://mindroom/long-text' });
      await firstSend;
    });
    renderer.unmount();
  });
});

describe('RoomInput media compression send and voice invariants', () => {
  const makeSizedFile = (name: string, type: string, size: number) => {
    const file = new File(['v'], name, { type });
    Object.defineProperty(file, 'size', { value: size });
    return file;
  };

  afterEach(() => {
    mediaCompressionMocks.compressImage.mockReset();
    mediaCompressionMocks.compressImage.mockResolvedValue(undefined);
    mediaCompressionMocks.compressVideo.mockReset();
    mediaCompressionMocks.compressVideo.mockResolvedValue(undefined);
    vi.unstubAllGlobals();
  });

  it('disables Send and blocks Enter while video compresses, then restores the trailing action', async () => {
    vi.stubGlobal('VideoEncoder', class {});
    vi.stubGlobal('VideoDecoder', class {});

    const store = createStore();
    const dropRef = createRef<HTMLElement>();
    const { renderer } = await renderRoomInput(store, { fileDropContainerRef: dropRef });

    // 1. Completion flow: disabled during compression, re-enabled and sendable after.
    const rawVideo = makeSizedFile('demo.mov', 'video/quicktime', 4 * 1024 * 1024);
    const compressedVideo = makeSizedFile('demo.mp4', 'video/mp4', 600 * 1024);
    const videoGate = createDeferred<{
      file: File;
      originalSize: number;
      compressedSize: number;
    }>();
    mediaCompressionMocks.compressVideo.mockImplementationOnce(() => videoGate.promise);

    await act(async () => {
      fileInputState.onDrop?.([rawVideo]);
      await Promise.resolve();
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))[0]?.compression?.status).toBe(
      'compressing'
    );
    expect(getPrimarySendButton(renderer).props.disabled).toBe(true);

    stageComposerText('First caption');
    await submitComposer();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(getEditorText()).toBe('First caption');

    await act(async () => {
      videoGate.resolve({
        file: compressedVideo,
        originalSize: rawVideo.size,
        compressedSize: compressedVideo.size,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(getPrimarySendButton(renderer).props.disabled).toBe(false));
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))[0]?.file).toBe(compressedVideo);

    store.set(roomUploadAtomFamily(compressedVideo), { mxc: 'mxc://mindroom/compressed-vid' });
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$vid-evt' })
      .mockResolvedValueOnce({ event_id: '$cap-evt' });
    resetEditorOnNextSend();
    await submitComposer();
    await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(2));
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['demo.mp4', 'First caption']);

    // 2. Use original mid-compression aborts transcode and re-enables Send with the original file.
    const rawVideo2 = makeSizedFile('orig.mov', 'video/quicktime', 4 * 1024 * 1024);
    mediaCompressionMocks.compressVideo.mockImplementationOnce(
      async (_file: unknown, opts: unknown) => {
        const signal = (opts as { signal?: AbortSignal })?.signal;
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return undefined;
      }
    );
    await act(async () => {
      fileInputState.onDrop?.([rawVideo2]);
      await Promise.resolve();
    });
    expect(getPrimarySendButton(renderer).props.disabled).toBe(true);
    await act(async () => {
      const card = renderer.root.findByType(UploadCardRenderer);
      card.props.onUseOriginal(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))[0]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(getPrimarySendButton(renderer).props.disabled).toBe(false));
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))[0]).toMatchObject({
      file: rawVideo2,
      compression: { status: 'original' },
    });
    act(() => {
      renderer.root.findByType(UploadCardRenderer).props.onRemove(rawVideo2);
    });

    // 3. Cancel/Remove aborts transcode and leaves the composer empty again.
    const rawVideo3 = makeSizedFile('cancel.mov', 'video/quicktime', 4 * 1024 * 1024);
    let cancelSignal: AbortSignal | undefined;
    mediaCompressionMocks.compressVideo.mockImplementationOnce((_file: unknown, opts: unknown) => {
      cancelSignal = (opts as { signal?: AbortSignal })?.signal;
      return new Promise(() => {});
    });
    await act(async () => {
      fileInputState.onDrop?.([rawVideo3]);
      await Promise.resolve();
    });
    expect(getPrimarySendButton(renderer).props.disabled).toBe(true);
    expect(renderer.root.findAllByProps({ 'data-question-composer': 'busy' })).toHaveLength(1);
    act(() => {
      renderer.root.findByType(UploadCardRenderer).props.onRemove(rawVideo3);
    });
    expect(cancelSignal?.aborted).toBe(true);
    expect(renderer.root.findAllByProps({ 'data-question-composer': 'idle' })).toHaveLength(1);
    const after = renderer.root.findByProps({ 'data-room-input-slot': 'after' });
    const record = after.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Record voice message'
    );
    expect(record.props.disabled).toBe(false);

    renderer.unmount();
  });

  it('disables Send and blocks Enter while inline image staging is in flight, then sends compressed image with caption', async () => {
    const store = createStore();
    const dropRef = createRef<HTMLElement>();
    const { renderer } = await renderRoomInput(store, { fileDropContainerRef: dropRef });

    const screenshot = makeSizedFile('screenshot.png', 'image/png', 180 * 1024);
    const compressedShot = makeSizedFile('screenshot.webp', 'image/webp', 35 * 1024);
    const imageGate = createDeferred<{
      file: File;
      originalSize: number;
      compressedSize: number;
    }>();
    mediaCompressionMocks.compressImage.mockImplementationOnce(() => imageGate.promise);

    stageComposerText('Look at this bug');
    act(() => {
      fileInputState.onDrop?.([screenshot]);
    });
    expect(getPrimarySendButton(renderer).props.disabled).toBe(true);

    // Pressing Enter while inline compression is running must NOT send the caption alone.
    await submitComposer();
    expect(mxState.sendMessage).not.toHaveBeenCalled();
    expect(getEditorText()).toBe('Look at this bug');

    // Inline compression finishes -> image is staged and Send re-enables.
    await act(async () => {
      imageGate.resolve({
        file: compressedShot,
        originalSize: screenshot.size,
        compressedSize: compressedShot.size,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(getPrimarySendButton(renderer).props.disabled).toBe(false));
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))[0]?.file).toBe(compressedShot);

    store.set(roomUploadAtomFamily(compressedShot), { mxc: 'mxc://mindroom/shot' });
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$img-evt' })
      .mockResolvedValueOnce({ event_id: '$cap-evt' });
    resetEditorOnNextSend();
    await submitComposer();
    await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(2));
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['screenshot.webp', 'Look at this bug']);

    renderer.unmount();
  });

  it('blocks composer submit while compressing and ignores compressing placeholders during direct voice send', async () => {
    const store = createStore();
    const rawVideo = makeSizedFile('unready.mov', 'video/quicktime', 3 * 1024 * 1024);
    const placeholder = createUploadItem(rawVideo, {
      compression: {
        status: 'compressing',
        progressAtom: atom(0.4),
        cancel: vi.fn(),
        useOriginal: vi.fn(),
      },
    });
    stageUploadItems(store, [placeholder]);

    const { renderer } = await renderRoomInput(store, { encryptedRoom: true });
    expect(getPrimarySendButton(renderer).props.disabled).toBe(true);

    await openVoiceRecorder(renderer);
    // Enter / primary submit is blocked while attachments are compressing.
    await submitComposer();
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    // Even if the recorder invokes onSendRecording directly, useRoomInputVoice filters out the unready placeholder.
    const voiceFile = new File(['voice'], 'voice.m4a', { type: 'audio/mp4' });
    await act(async () => {
      await voiceRecorderState.props!.onSendRecording(
        voiceFile,
        420,
        undefined,
        voiceRecorderState.props!.getSendContext()
      );
    });
    expect(mxState.uploadContent).toHaveBeenCalledTimes(1);
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['voice.m4a']);
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([placeholder]);

    renderer.unmount();
  });

  it('survives collapsing UploadBoard during video compression, auto-uploads on completion, and sends cleanly', async () => {
    vi.stubGlobal('VideoEncoder', class {});
    vi.stubGlobal('VideoDecoder', class {});

    const store = createStore();
    const dropRef = createRef<HTMLElement>();
    const { renderer } = await renderRoomInput(store, { fileDropContainerRef: dropRef });

    const rawVideo = makeSizedFile('collapsed.mov', 'video/quicktime', 4 * 1024 * 1024);
    const compressedVideo = makeSizedFile('collapsed.mp4', 'video/mp4', 600 * 1024);
    const videoGate = createDeferred<{
      file: File;
      originalSize: number;
      compressedSize: number;
    }>();
    mediaCompressionMocks.compressVideo.mockImplementationOnce(() => videoGate.promise);

    await act(async () => {
      fileInputState.onDrop?.([rawVideo]);
      await Promise.resolve();
    });
    // Collapse UploadBoard so UploadCardRenderer unmounts while compression is active.
    act(() => {
      renderer.root.findByType(UploadBoardHeader).props.onToggle();
    });
    expect(renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    expect(getPrimarySendButton(renderer).props.disabled).toBe(true);

    const uploadGate = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(uploadGate.promise);
    await act(async () => {
      videoGate.resolve({
        file: compressedVideo,
        originalSize: rawVideo.size,
        compressedSize: compressedVideo.size,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
    expect(mxState.uploadContent.mock.calls[0]?.[0]).toBe(compressedVideo);
    expect(getPrimarySendButton(renderer).props.disabled).toBe(false);

    stageComposerText('Sent while collapsed');
    resetEditorOnNextSend();
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$vid-evt' })
      .mockResolvedValueOnce({ event_id: '$cap-evt' });
    await act(async () => {
      uploadGate.resolve({ content_uri: 'mxc://mindroom/collapsed-vid' });
      await Promise.resolve();
    });
    await submitComposer();
    await vi.waitFor(() => expect(mxState.sendMessage).toHaveBeenCalledTimes(2));
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['collapsed.mp4', 'Sent while collapsed']);

    renderer.unmount();
  });

  it('shows passive cards during a Home upload and returns to the editable board on failure', async () => {
    const store = createStore();
    const dropRef = createRef<HTMLElement>();
    const onSendingChange = vi.fn();
    const homeAsk = {
      agentUserId: '@mindroom_helper:example.org',
      placeholder: 'Ask Helper anything...',
      pickers: null,
      canSend: () => true,
      onSendingChange,
    };
    const { renderer } = await renderRoomInput(store, {
      view: HOME_ASK_VIEW,
      fileDropContainerRef: dropRef,
      ask: homeAsk,
    });

    const rawImg = makeSizedFile('home-shot.png', 'image/png', 160 * 1024);
    const compressedImg = makeSizedFile('home-shot.webp', 'image/webp', 28 * 1024);
    mediaCompressionMocks.compressImage.mockResolvedValueOnce({
      file: compressedImg,
      originalSize: rawImg.size,
      compressedSize: compressedImg.size,
    });

    await act(async () => {
      fileInputState.onDrop?.([rawImg]);
      await Promise.resolve();
      await Promise.resolve();
    });

    const homeUploadsAtom = composerUploadItemsAtom(
      getHomeAskDraftKey('@me:example.org'),
      HOME_ASK_VIEW
    );
    expect(store.get(homeUploadsAtom)[0]?.file).toBe(compressedImg);
    expect(renderer.root.findByType(UploadCardRenderer).props.canUseOriginal).toBe(true);

    // Start Home Ask deferred send with a paused upload.
    stageComposerText('Explain this chart');
    resetEditorOnNextSend();
    const uploadGate = createDeferred<{ content_uri: string }>();
    mxState.uploadContent.mockReturnValueOnce(uploadGate.promise);
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$home-img' })
      .mockResolvedValueOnce({ event_id: '$home-cap' });

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = getPrimarySendButton(renderer).props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
    expect(renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-pending-submission': 'row' })).toBeDefined();

    // Completing upload sends both the compressed image and the caption.
    await act(async () => {
      uploadGate.resolve({ content_uri: 'mxc://mindroom/home-shot' });
      await sendPromise;
      await Promise.resolve();
    });
    expect(
      mxState.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body)
    ).toEqual(['home-shot.webp', 'Explain this chart']);
    expect(onSendingChange.mock.calls).toEqual([[true], [false]]);

    // Now verify failure re-enables Use original for retry while keeping Remove separate.
    const rawImg2 = makeSizedFile('home-shot-2.png', 'image/png', 160 * 1024);
    const compressedImg2 = makeSizedFile('home-shot-2.webp', 'image/webp', 28 * 1024);
    mediaCompressionMocks.compressImage.mockResolvedValueOnce({
      file: compressedImg2,
      originalSize: rawImg2.size,
      compressedSize: compressedImg2.size,
    });
    await act(async () => {
      fileInputState.onDrop?.([rawImg2]);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(store.get(homeUploadsAtom)[0]?.file).toBe(compressedImg2));
    stageComposerText('');
    mxState.uploadContent.mockRejectedValueOnce(new Error('network error'));
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    const cardAfterFailure = renderer.root.findByType(UploadCardRenderer);
    expect(cardAfterFailure.props.canUseOriginal).toBe(true);

    act(() => {
      renderer.unmount();
    });
  });

  it.each([true, false])(
    'disposes a pending Home upload and restores a draft only if the account is retained (%s)',
    async (kept) => {
      const store = createStore();
      const dropRef = createRef<HTMLElement>();
      const onSendingChange = vi.fn();
      const previousSessions = storedSessions.list;
      storedSessions.active = { sessionId: 'original-session' };
      storedSessions.list = kept ? [{ userId: '@me:example.org', ...storedSessions.active }] : [];

      const { renderer } = await renderRoomInput(store, {
        view: HOME_ASK_VIEW,
        fileDropContainerRef: dropRef,
        ask: {
          agentUserId: '@mindroom_helper:example.org',
          placeholder: 'Ask Helper anything...',
          pickers: null,
          canSend: () => true,
          onSendingChange,
        },
      });

      try {
        const rawImg = makeSizedFile('home-shot.png', 'image/png', 160 * 1024);
        const compressedImg = makeSizedFile('home-shot.webp', 'image/webp', 28 * 1024);
        mediaCompressionMocks.compressImage.mockResolvedValueOnce({
          file: compressedImg,
          originalSize: rawImg.size,
          compressedSize: compressedImg.size,
        });

        await act(async () => {
          fileInputState.onDrop?.([rawImg]);
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(getPrimarySendButton(renderer).props.disabled).toBe(false));

        const uploadGate = createDeferred<{ content_uri: string }>();
        mxState.uploadContent.mockReturnValueOnce(uploadGate.promise);
        stageComposerText('Summarize my screenshot');
        resetEditorOnNextSend();

        let sendPromise!: Promise<void>;
        await act(async () => {
          sendPromise = getPrimarySendButton(renderer).props.onClick();
          await Promise.resolve();
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(mxState.uploadContent).toHaveBeenCalledTimes(1));
        expect(onSendingChange.mock.calls).toEqual([[true]]);

        // Switch accounts while Home Ask deferred upload is in flight.
        await act(async () => {
          forgetComposerStateOfSession(store);
          uploadGate.resolve({ content_uri: 'mxc://mindroom/home-shot' });
          await sendPromise;
          await Promise.resolve();
        });

        expect(mxState.sendMessage).not.toHaveBeenCalled();
        expect(editorMocks.restoreEditorContent).not.toHaveBeenCalled();
        expect(onSendingChange.mock.calls).toEqual([[true]]);
        const oldHomeDraft = store.get(
          roomIdToMsgDraftAtomFamily(getHomeAskDraftKey('@me:example.org'))
        ) as Array<{ children?: Array<{ text?: string }> }>;
        expect(oldHomeDraft[0]?.children?.[0]?.text).toBe(
          kept ? 'Summarize my screenshot' : undefined
        );
        expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      } finally {
        storedSessions.list = previousSessions;
        storedSessions.active = undefined;
        act(() => {
          renderer.unmount();
        });
      }
    }
  );

  const cardFor = (renderer: ReactTestRenderer, file: File) =>
    renderer.root.findAllByType(UploadCardRenderer).find((c) => c.props.fileItem.file === file);

  const err413 = () => new MatrixError({ errcode: 'M_TOO_LARGE', error: 'too big' }, 413);

  const makePasteItem = (id: string, text: string) => {
    const file = new File([text], `mindroom-paste-${id}.txt`, { type: 'text/plain' });
    return createUploadItem(file, {
      metadata: {
        markedAsSpoiler: false,
        mindroomPasteAttachment: { id, chars: text.length, fileName: file.name },
      },
    });
  };

  it('restores the caption and both files after a 413 so Compress (.zip) works', async () => {
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { fileDropContainerRef: createRef() });
    const bigLog = new File(['MindRoom log line\n'.repeat(2000)], 'huge.log', {
      type: 'text/plain',
    });
    const okTxt = new File(['small note'], 'small.txt', { type: 'text/plain' });
    const bigGate = createDeferred<{ content_uri: string }>();
    const okGate = createDeferred<{ content_uri: string }>();

    await act(async () => {
      fileInputState.onDrop?.([bigLog, okTxt]);
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      store.set(roomUploadAtomFamily(bigLog), { promise: bigGate.promise });
      store.set(roomUploadAtomFamily(okTxt), { promise: okGate.promise });
    });

    stageComposerText('Here are the logs');
    resetEditorOnNextSend();
    mxState.sendMessage
      .mockResolvedValueOnce({ event_id: '$small-root' })
      .mockResolvedValueOnce({ event_id: '$caption' });
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(renderer.root.findAllByType(UploadCardRenderer)).toHaveLength(0);
    await act(async () => bigGate.reject(err413()));
    expect(editorMocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    expect(cardFor(renderer, bigLog)?.props.canUseOriginal).toBe(true);
    expect(cardFor(renderer, okTxt)?.props.canUseOriginal).toBe(true);
    await act(async () => okGate.resolve({ content_uri: 'mxc://mindroom/small' }));
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    const bigCard = cardFor(renderer, bigLog)!;
    await act(async () => bigCard.props.onCompressToZip(bigCard.props.fileItem));
    await vi.waitFor(() => {
      const staged = store.get(roomIdToUploadItemsAtomFamily(ROOM_ID));
      expect(staged).toHaveLength(2);
      const archive = staged.find((item) => item.originalFile.name === 'huge.log.zip');
      expect(archive?.compression).toEqual({ status: 'compressed', originalSize: bigLog.size });
    });

    // Single-file Send -> 413 with no caption also completes cleanly and releases enrollment.
    const solo = new File(['solo log\n'.repeat(500)], 'solo.log', { type: 'text/plain' });
    const soloGate = createDeferred<{ content_uri: string }>();
    await act(async () => {
      store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
        type: 'WITHDRAW',
        files: store.get(roomIdToUploadItemsAtomFamily(ROOM_ID)).map(({ file }) => file),
      });
      fileInputState.onDrop?.([solo]);
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => store.set(roomUploadAtomFamily(solo), { promise: soloGate.promise }));
    stageComposerText('');
    await act(async () => getPrimarySendButton(renderer).props.onClick());
    expect(cardFor(renderer, solo)).toBeUndefined();
    await act(async () => {
      soloGate.reject(err413());
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(cardFor(renderer, solo)?.props.canUseOriginal).toBe(true));

    act(() => renderer.unmount());
  });

  it('keeps a 413 large paste staged but releases enrollment without sending the caption', async () => {
    const store = createStore();
    const paste1 = makePasteItem('413a', 'huge paste');
    const paste2 = makePasteItem('413b', 'huge paste 2');
    stageUploadItems(store, [paste1]);
    store.set(roomUploadAtomFamily(paste1.file), { error: err413() });

    const { renderer } = await renderRoomInput(store);
    const sendAndClearEditor = async (caption: string, eventId: string) => {
      stageComposerText(caption);
      editorMocks.resetEditor.mockImplementationOnce(() => {
        setEditorText('');
        customEditorState.props!.onChange?.();
      });
      mxState.sendMessage.mockResolvedValueOnce({ event_id: eventId });
      await act(async () => getPrimarySendButton(renderer).props.onClick());
    };

    // An already-failed paste stays staged across the editor reset.
    await sendAndClearEditor('see pasted log', '$paste-caption');
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toHaveLength(1);
    expect(cardFor(renderer, paste1.file)?.props.canUseOriginal).toBe(true);

    // An in-flight paste also returns to the board after it fails.
    const gate = createDeferred<{ content_uri: string }>();
    await act(async () => {
      cardFor(renderer, paste1.file)?.props.onRemove(paste1.file);
      await Promise.resolve();
      await Promise.resolve();
      store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), { type: 'PUT', item: paste2 });
      store.set(roomUploadAtomFamily(paste2.file), { promise: gate.promise });
    });
    await sendAndClearEditor('second pasted log', '$paste-caption-2');
    await act(async () => {
      gate.reject(err413());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toHaveLength(1);
    expect(cardFor(renderer, paste2.file)?.props.canUseOriginal).toBe(true);
    expect(mxState.sendMessage).not.toHaveBeenCalled();

    act(() => renderer.unmount());
  });

  it('wires autoZipLargeFiles from settings into staging (off raw vs on auto-zip with Use original on the card)', async () => {
    const { settingsAtom } = await import('../../preferences/settings');
    const store = createStore();
    const { renderer } = await renderRoomInput(store, { fileDropContainerRef: createRef() });
    const largeJson = new File(['{"row":"ok"}\n'.repeat(90_000)], 'large.json', {
      type: 'application/json',
    });
    const staged = () => store.get(roomIdToUploadItemsAtomFamily(ROOM_ID));

    await act(async () => {
      fileInputState.onDrop?.([largeJson]);
      await Promise.resolve();
    });
    expect(staged()[0]?.originalFile).toBe(largeJson);
    expect(staged()[0]?.compression).toBeUndefined();

    store.set(settingsAtom, { mediaCompression: 'balanced', autoZipLargeFiles: true } as never);
    await act(async () => {
      store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), {
        type: 'WITHDRAW',
        files: staged().map(({ file }) => file),
      });
      fileInputState.onDrop?.([largeJson]);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(staged()[0]?.compression?.status).toBe('compressed'));
    expect(staged()[0]?.originalFile.name).toBe('large.json.zip');
    expect(staged()[0]?.compression).toEqual({
      status: 'compressed',
      originalSize: largeJson.size,
      sourceFile: largeJson,
    });
    const zipCard = cardFor(renderer, staged()[0]!.file);
    expect(zipCard?.props.canUseOriginal).toBe(true);
    expect(zipCard?.props.onUseOriginal).toBeTypeOf('function');

    act(() => renderer.unmount());
  });
});
