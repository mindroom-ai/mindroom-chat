// @vitest-environment jsdom
import { claimAttachmentBatch, isAttachmentClaimed } from '../roomInputAttachmentAccess';
import { composerUploadItemsAtom } from '../roomInputDrafts';
import React, { createRef, useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Provider, atom, createStore, useAtomValue } from 'jotai';
import { MatrixError, MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { createEditor, Node, Transforms, type Descendant, type Editor } from 'slate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMentionElement, resetEditor, withInlineElements } from '../../editor/utils';
import { storeThreadSummaryInState } from '../../event-store/threads/threadSummaryState';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  createSessionId,
  listSessions,
  putSession,
  removeSession,
  setActiveSession,
} from '../../matrix/session/sessions';
import { MID_TURN_MODE_KEY } from '../../matrix/protocol/midTurn';
import { createPasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { threadModelContent, type ThreadModelContent } from '../../matrix/protocol/threadModel';
import * as uploadPreparation from '../../matrix/send/roomInputUploadPreparation';
import { UploadStatus, type TUploadItem } from '../../matrix/state/upload';
import {
  createRoomInputPasteMarkerElement,
  getRoomInputPasteMarkerFileNames,
} from '../RoomInputExtensions';
import {
  ConversationDraftViewContext,
  ConversationViewContext,
  createComposerWorkSignal,
} from '../../navigation/conversationView';
import { useAppThreadDraft } from '../../room/threadHandoff';
import { ALL_THREADS_SCOPE, getAllThreadsScopeKey } from '../../threads/all/roomCatalog';
import { deferred } from '../../threads/open/test-utils/deferred';
import type { SlashCommand } from '../commands/useCommands';
import type { RoomInputAttachmentAccess } from '../roomInputAttachmentAccess';
import { pendingUploadSendsAtom } from '../pendingUploadSend';
import { takeSendDraftSnapshot } from '../recoverUploadDraft';
import {
  LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR,
  useRoomInputSendSessionController,
  type StartRoomInputSendSessionOptions,
} from '../useRoomInputSendSessionController';
import type { DictationJournalHandle } from '../capture/captureJournal';
import { captureDiscardsInFlightAtom, liveCaptureAtom } from '../capture/liveCapture';
import { useRoomInputDraft } from '../useRoomInputDraft';
import { useRoomInputAttachments } from '../useRoomInputAttachments';
import {
  ALL_THREADS_SCOPE_KEY,
  appThreadDictationSendKey,
  clearRoomInputDrafts,
  composersHoldUnsavedWork,
  detachedDictationErrorAtom,
  detachedDictationSendsAtom,
  forgetComposerStateOfSession,
  getHomeAskDraftKey,
  getRoomInputDraftKey,
  getSpaceThreadsDraftKey,
  restoreTextToDraft,
  roomIdToMsgDraftAtomFamily,
  spaceThreadsDestinationAtomFamily,
  spaceThreadsHasDraftAtom,
  type IReplyDraft,
} from '../roomInputDrafts';
import { roomUploadAtomFamily } from '../roomInputAttachmentState';
import { useDetachedDictationCapsule } from './DictationCapsule';
import { startBrowserDictationCapture } from './dictationAudioCapture';
import { DictationSendErrorNotice } from './DictationSendErrorNotice';
import {
  handoffComposerDictationSend,
  mergeDictatedDoc,
  registerMountedDictationOwner,
  startDetachedDictationSend,
  type CreateVoiceUploadItems,
  type StartDetachedDictationSendInput,
} from './dictationSendHandoff';
import { DICTATION_FRAME_SAMPLES } from './dictationSegmenter';
import {
  createDictationSession,
  type DictationFinishResult,
  type DictationSession,
  type DictationSnapshot,
  type DictationVoiceAudio,
} from './dictationSession';
import { useRoomInputDictation, type RoomInputDictationFeature } from './useRoomInputDictation';

const mocks = vi.hoisted(() => ({
  dictationServer: {
    mode: 'server',
    available: true,
    confirmed: true,
    temporarilyUnavailable: false,
    apiUrl: 'https://mr.test',
    sessions: {
      baseUrl: 'https://mr.test',
      getToken: vi.fn(async () => 'tok'),
      invalidate: vi.fn(),
    },
  },
  deleteCapture: vi.fn<(id: string) => Promise<void>>(async () => undefined),
  releaseCapture: vi.fn((_id: string) => undefined),
}));

vi.mock('../capture/captureJournal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../capture/captureJournal')>()),
  deleteCapture: (id: string) => mocks.deleteCapture(id),
  releaseCapture: (id: string) => mocks.releaseCapture(id),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(':')}` : key,
  }),
}));
vi.mock('./useDictationServer', () => ({ useDictationServer: () => mocks.dictationServer }));
vi.mock('../../messages/content/voice/VoiceWaveform', () => ({
  VoiceWaveform: () => <div data-testid="waveform" />,
}));
vi.mock('../../ui/glass/liquid/useLiquidGlass', () => ({
  useLiquidGlass: () => ({ current: null }),
}));
vi.mock('../../ui/IconTooltip', () => ({
  IconTooltip: ({ children }: { children: (ref: () => void) => React.ReactNode }) =>
    children(() => undefined),
}));

const makeDoc = (text = ''): Descendant[] => [
  { type: 'paragraph', children: [{ text }] } as unknown as Descendant,
];
const readEditorText = (editor: Editor): string =>
  editor.children.map((n) => Node.string(n)).join('\n');
function NoticeAddress() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}
const makeRoom = (roomId = '!room:example.org', name = 'General', encrypted = false): Room =>
  ({
    roomId,
    name,
    hasEncryptionStateEvent: () => encrypted,
    getMembers: () => [],
  }) as unknown as Room;

const makeMockSession = (
  initialPhase: DictationSnapshot['phase'] = 'recording',
  journalId?: string,
  voiceAudio?: DictationVoiceAudio
) => {
  const listeners = new Set<() => void>();
  let snap: DictationSnapshot = {
    phase: initialPhase,
    elapsedMs: 1200,
    waveform: [],
    sampleCount: 0,
    pendingUploads: 0,
    failedSegments: 0,
    completedSegments: 0,
    hasPartialText: false,
    hasVoiceAudio: Boolean(voiceAudio),
    previewText: '',
    interrupted: false,
    recovered: false,
    hasClient: true,
  };
  const setSnap = (patch: Partial<DictationSnapshot>) => {
    snap = { ...snap, ...patch };
    listeners.forEach((fn) => fn());
  };
  const finishDef = deferred<DictationFinishResult>();
  let retryDef = deferred<DictationFinishResult>();
  const partial = 'partial spoken';

  const session: DictationSession = {
    getSnapshot: () => snap,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    start: vi.fn(async () => {
      setSnap({ phase: 'recording' });
      return true;
    }),
    pause: vi.fn(async () => setSnap({ phase: 'paused' })),
    resume: vi.fn(async () => {
      setSnap({ phase: 'recording' });
      return true;
    }),
    finish: vi.fn(() => {
      setSnap({ phase: 'finishing' });
      return finishDef.promise;
    }),
    retryFailed: vi.fn(() => {
      retryDef = deferred<DictationFinishResult>();
      setSnap({ phase: 'finishing' });
      return retryDef.promise;
    }),
    takePartialText: vi.fn(() => {
      setSnap({ phase: 'idle' });
      return { text: partial, ...(journalId ? { journalId } : {}) };
    }),
    buildVoiceAudio: vi.fn(async () => voiceAudio),
    completeVoiceFallback: vi.fn(() => {
      setSnap({ phase: 'idle', hasVoiceAudio: false });
      return journalId ? { journalId } : {};
    }),
    park: vi.fn(),
    reset: vi.fn(() => setSnap({ phase: 'idle' })),
    discard: vi.fn(async () => setSnap({ phase: 'idle' })),
    attachClient: vi.fn(),
    hasClient: vi.fn(() => true),
    getTarget: vi.fn(() => undefined),
    getJournalId: vi.fn(() => journalId),
    clearError: vi.fn(() => setSnap({ errorMessage: undefined })),
  };

  return {
    session,
    setSnap,
    resolveFinish: (res: DictationFinishResult) => {
      setSnap(
        res.status === 'failed'
          ? {
              phase: 'failed',
              failedSegments: res.failedSegments,
              completedSegments: res.completedSegments,
              hasPartialText: res.completedSegments > 0,
              previewText: res.completedSegments > 0 ? partial : '',
              errorMessage: res.errorMessage,
            }
          : { phase: 'idle', elapsedMs: 0 }
      );
      finishDef.resolve(res);
    },
    resolveRetry: (res: DictationFinishResult) => {
      setSnap({ phase: res.status === 'failed' ? 'failed' : 'idle' });
      retryDef.resolve(res);
    },
  };
};

const HOME_ASK = { agentUserId: '@mindroom_helper:example.org', canSend: () => true };

const defaultCreateVoiceUploadItems = (): CreateVoiceUploadItems =>
  vi.fn(async (file, duration, waveform) => [
    {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false, voiceMessage: { duration, waveform } },
    },
  ]);

const makeFileItem = (name: string, type = 'text/plain', content = 'x'): TUploadItem => {
  const file = new File([content], name, { type });
  return { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } };
};

const makeVoiceFixture = (
  overrides: Partial<DictationVoiceAudio> & { name?: string; bar?: number } = {}
) => {
  const { name = 'voice-message.wav', bar = 300, ...audioOverrides } = overrides;
  const voiceFile =
    audioOverrides.file ?? new File([new Uint8Array(64)], name, { type: 'audio/wav' });
  const duration = audioOverrides.duration ?? 1_500;
  const waveform = audioOverrides.waveform ?? Array.from({ length: 48 }, () => bar);
  const voiceAudio: DictationVoiceAudio = {
    file: voiceFile,
    duration,
    waveform,
    ...(audioOverrides.missingAudioPartialText !== undefined
      ? { missingAudioPartialText: audioOverrides.missingAudioPartialText }
      : {}),
  };
  const voiceItem: TUploadItem = {
    file: voiceFile,
    originalFile: voiceFile,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false, voiceMessage: { duration, waveform } },
  };
  return {
    voiceFile,
    voiceAudio,
    voiceItem,
    createVoiceUploadItems: vi.fn(async () => [voiceItem]),
  };
};

const failFinish = async (
  s: ReturnType<typeof makeMockSession>,
  errorMessage = 'STT offline',
  completedSegments = 0
) => {
  await act(async () => {
    s.resolveFinish({ status: 'failed', failedSegments: 1, completedSegments, errorMessage });
    await Promise.resolve();
  });
};

const getDetached = (store: ReturnType<typeof createStore>, key: string) =>
  store.get(detachedDictationSendsAtom).get(key);

const expectFailed = async (
  store: ReturnType<typeof createStore>,
  key: string,
  errorMessage: unknown
) => {
  await vi.waitFor(() =>
    expect(getDetached(store, key)).toMatchObject({ status: 'failed', errorMessage })
  );
};

const makeAttachmentAccess = (
  staged: TUploadItem[] = [],
  store = createStore(),
  detachOnClaim = false,
  board = composerUploadItemsAtom('!dictation-attachments:example.org', undefined)
) => {
  store.set(board, { type: 'PUT', item: staged });
  const batches: ReturnType<typeof claimAttachmentBatch>[] = [];
  const access: RoomInputAttachmentAccess = {
    board,
    snapshot: (roomId, unclaimedOnly = roomId === undefined) => ({
      staged: store.get(board).filter((item) => !unclaimedOnly || !isAttachmentClaimed(item)),
    }),
    upload: (file) => store.get(roomUploadAtomFamily(file)),
    append: vi.fn((_roomId, items, scope?: Parameters<RoomInputAttachmentAccess['append']>[2]) =>
      store.set(board, {
        type: 'PUT',
        item: items,
        from: scope?.from?.rows,
        accepted: scope?.accepted,
      })
    ),
    remove: vi.fn((_roomId, files, reason) =>
      store.set(board, { type: reason === 'acknowledged' ? 'DETACH' : 'WITHDRAW', files })
    ),
    release: vi.fn((_roomId, files) => store.set(board, { type: 'DETACH', files })),
    claim: (selection) => {
      const batch = claimAttachmentBatch(
        store,
        Array.isArray(selection) ? selection : { ...selection, draftKey: selection.captionKey },
        access
      );
      batches.push(batch);
      if (detachOnClaim)
        access.release(
          '',
          batch.items.map(({ file }) => file)
        );
      return batch;
    },
    protectPasteItems: () => () => undefined,
    subscribe: (listener) => store.sub(board, listener),
  };
  return {
    access,
    getStaged: () => store.get(board),
    getEnrolled: () => batches.filter((batch) => batch.active()).flatMap((batch) => batch.items),
    replace: (item: TUploadItem, replacement: TUploadItem) =>
      store.set(board, { type: 'REPLACE', item, replacement }),
  };
};

const renderRealSendControllerHarness = (opts: {
  roomId: string;
  roomName: string;
  initialStaged?: TUploadItem[];
  enrollRemovesFromStaged?: boolean;
  sendMessage?: ReturnType<typeof vi.fn>;
  takeRootModelDraft?: (room: Room) => ThreadModelContent | undefined;
  buildUploadMessageContent?: (item: TUploadItem, mxc: string) => Promise<Record<string, unknown>>;
  restoreComposerFallbackForRoom?: (
    roomId: string,
    fragment: Descendant[],
    threadId?: string
  ) => void;
}) => {
  const store = createStore();
  let txnCounter = 0;
  const sendMessage =
    opts.sendMessage ??
    vi.fn(async (_r: string, _c: unknown, txnId: string) => ({ event_id: `$ev-${txnId}` }));
  const room = {
    roomId: opts.roomId,
    name: opts.roomName,
    hasEncryptionStateEvent: () => false,
    getEventForTxnId: () => undefined,
    getMembers: () => [],
    currentState: { getStateEvents: () => [] },
  } as unknown as Room;
  const mx = {
    getUserId: () => '@alice:example.org',
    getRoom: (id: string) => (id === opts.roomId ? room : null),
    makeTxnId: () => `txn-${(txnCounter += 1)}`,
    sendMessage,
    cancelPendingEvent: vi.fn(),
  } as unknown as MatrixClient;

  const { access, getStaged } = makeAttachmentAccess(
    opts.initialStaged,
    store,
    opts.enrollRemovesFromStaged
  );

  const editor = withInlineElements(createEditor());
  editor.children = makeDoc();
  let controller!: ReturnType<typeof useRoomInputSendSessionController>;
  const buildUploadMessageContent =
    opts.buildUploadMessageContent ??
    (async (item, mxc) => ({
      msgtype: item.metadata.voiceMessage ? 'm.audio' : 'm.file',
      body: item.file.name,
      url: mxc,
    }));

  function SendControllerHost() {
    controller = useRoomInputSendSessionController({
      mx,
      room,
      roomId: opts.roomId,
      clearReplyDraft: vi.fn(),
      editor,
      sendTypingStatus: vi.fn(),
      attachments: access,
      buildUploadMessageContent,
      restoreComposerFallbackForRoom: opts.restoreComposerFallbackForRoom,
      takeRootModelDraft: opts.takeRootModelDraft,
    });
    return null;
  }

  const mountHost = () =>
    render(
      <Provider store={store}>
        <SendControllerHost />
      </Provider>
    );
  const view = mountHost();
  return {
    store,
    room,
    mx,
    sendMessage,
    access,
    editor,
    view,
    mountHost,
    getController: () => controller,
    getStaged,
  };
};

const makeStartInput = (
  overrides: Partial<StartDetachedDictationSendInput> & {
    store: ReturnType<typeof createStore>;
    session: DictationSession;
    room?: Room;
    stagedSnapshot?: TUploadItem[];
  }
): StartDetachedDictationSendInput => {
  const room = overrides.room ?? makeRoom();
  const threadId = overrides.sendContext?.threadId;
  const ownerKey =
    overrides.ownerKey ?? getRoomInputDraftKey('@alice:example.org', room.roomId, threadId);
  const { stagedSnapshot = [], ...params } = overrides;
  const attachments =
    params.attachments ?? makeAttachmentAccess(stagedSnapshot, params.store).access;
  return {
    mx: { getRoom: vi.fn(() => room) } as unknown as MatrixClient,
    ownerKey,
    draftKey: ownerKey,
    roomName: room.name,
    sendContext: {
      roomId: room.roomId,
      room,
      threadId,
      replyDraft: undefined,
      threadingEnabled: true,
      signalBridgedRoom: false,
    },
    composerContext: { roomId: room.roomId, threadId },
    docSnapshot: makeDoc(),
    savedSelection: null,
    pendingMarks: null,
    batch: attachments.claim(stagedSnapshot),
    midTurnMode: 'auto',
    explicitMidTurnMode: false,
    isMarkdown: true,
    ownUserId: '@alice:example.org',
    parseCommands: true,
    commandsSnapshot: {},
    mindroomCommands: [],
    attachments,
    sessions: { startSendSession: vi.fn(async () => undefined), restoreText: vi.fn() },
    restoreReplyDraft: vi.fn(),
    createVoiceUploadItems: defaultCreateVoiceUploadItems(),
    ...params,
  };
};

const aliceLogin = {
  userId: '@alice:example.org',
  baseUrl: 'https://example.org',
  deviceId: 'ALICE',
  accessToken: 'test',
};

beforeEach(() => {
  putSession(aliceLogin);
  mocks.deleteCapture.mockClear();
  mocks.releaseCapture.mockClear();
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function rects(
    this: HTMLElement
  ) {
    return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
  });
});

afterEach(() => {
  cleanup();
  listSessions().forEach(({ sessionId }) => removeSession(sessionId));
  vi.unstubAllGlobals();
});

describe('dictationAudioCapture immediate mic release', () => {
  const outcomes = ['flush', 'track ended', 'processor error', 'stalled startup'];
  it.each(outcomes)('releases the microphone and context: %s', async (mode) => {
    const track = Object.assign(new EventTarget(), { stop: vi.fn() });
    const fakeStream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream;

    const handlers: {
      message: ((e: MessageEvent) => void) | null;
      error: (() => void) | null;
    } = { message: null, error: null };
    let listen!: () => void;
    const listening = new Promise<void>((resolve) => {
      listen = resolve;
    });
    const postMessage = vi.fn();
    class FakeWorkletNode {
      set onprocessorerror(fn: (() => void) | null) {
        handlers.error = fn;
      }
      port = {
        get onmessage() {
          return handlers.message;
        },
        set onmessage(fn: ((e: MessageEvent) => void) | null) {
          handlers.message = fn;
          if (fn) listen();
        },
        postMessage,
      };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    const fakeContext = {
      state: 'running',
      resume: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 2048, getByteTimeDomainData: vi.fn() }),
      createGain: () => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }),
      destination: {},
      audioWorklet: { addModule: vi.fn(async () => undefined) },
    } as unknown as AudioContext;

    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => fakeStream } });
    vi.stubGlobal('AudioContext', function AudioContext() {
      return fakeContext;
    });
    try {
      if (mode === 'stalled startup') vi.useFakeTimers();
      const onFrame = vi.fn();
      const opening = startBrowserDictationCapture({
        onFrame,
        onTrackEnded: vi.fn(),
        onFirstBrowserFrame: mode === 'flush' ? undefined : vi.fn(),
      });
      if (mode === 'flush') {
        const handle = await opening;
        expect(fakeContext.audioWorklet.addModule).toHaveBeenCalledWith(
          expect.stringMatching(/\/dictationCaptureWorklet\.js$/)
        );
        const stopPromise = handle.stopAndFlush();
        expect(track.stop).toHaveBeenCalledOnce();
        expect(postMessage).toHaveBeenCalledWith({ type: 'stop' });
        const tail = new Float32Array([0.25]);
        handlers.message?.(new MessageEvent('message', { data: tail }));
        handlers.message?.(new MessageEvent('message', { data: { type: 'stopped' } }));
        await stopPromise;
        expect(onFrame).toHaveBeenCalledExactlyOnceWith(tail);
      } else {
        const failed = expect(opening).rejects.toThrow(
          mode === 'stalled startup'
            ? /^Dictation audio capture timed out\.$/
            : /microphone|audio capture/i
        );
        await listening;
        if (mode === 'track ended') track.dispatchEvent(new Event('ended'));
        else if (mode === 'processor error') handlers.error?.();
        else await vi.runOnlyPendingTimersAsync();
        await failed;
        expect(track.stop).toHaveBeenCalledOnce();
        expect(handlers.message).toBeNull();
      }
      expect(fakeContext.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('dictationSendHandoff', () => {
  it.each(['matching', 'other room', 'other thread', 'no thread', 'superseded'])(
    'checks a %s model send at file dispatch',
    async (target) => {
      const file = makeFileItem('notes.txt');
      const content = deferred<{ msgtype: string; body: string }>();
      const buildUploadMessageContent = vi.fn(() => content.promise);
      const restoreComposerFallbackForRoom = vi.fn();
      const takeRootModelDraft = vi.fn(() => undefined);
      const { store, room, mx, sendMessage, access, editor, getController } =
        renderRealSendControllerHarness({
          roomId: '!model:example.org',
          roomName: 'Model test',
          initialStaged: [file],
          buildUploadMessageContent,
          restoreComposerFallbackForRoom,
          takeRootModelDraft,
        });
      store.set(roomUploadAtomFamily(file.file), { mxc: 'mxc://example.org/notes' });
      if (target === 'other room')
        vi.spyOn(mx, 'getRoom').mockReturnValue(makeRoom('!other:example.org'));
      const threadId = target === 'no thread' ? undefined : '$thread';
      const s = makeMockSession();
      const settled = deferred<void>();
      const isApplied = vi.fn(() => true);
      const input = makeStartInput({
        store,
        room,
        mx,
        session: s.session,
        attachments: access,
        stagedSnapshot: [file],
        sendContext: {
          room,
          roomId: room.roomId,
          threadId: target === 'other thread' ? '$other' : threadId,
          replyDraft: undefined,
          threadingEnabled: true,
          signalBridgedRoom: false,
        },
        composerContext: { roomId: room.roomId, threadId },
        modelChange: {
          settled: settled.promise,
          isApplied,
          threadId,
          pendingMessage: 'Wait',
          onUnconfirmed: () => false,
        },
        sessions: getController(),
      });
      await act(async () => {
        startDetachedDictationSend(input);
        s.resolveFinish({ status: 'completed', text: 'Spoken follow-up' });
      });
      expect(buildUploadMessageContent).not.toHaveBeenCalled();
      await act(async () => settled.resolve());
      expect(buildUploadMessageContent).toHaveBeenCalledOnce();
      expect(isApplied).toHaveBeenCalledOnce();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(takeRootModelDraft).not.toHaveBeenCalled();
      if (target === 'superseded') isApplied.mockReturnValue(false);
      await act(async () => content.resolve({ msgtype: 'm.file', body: 'notes.txt' }));
      if (target === 'matching') {
        expect(sendMessage.mock.calls.map(([, event]) => event)).toEqual(
          ['notes.txt', 'Spoken follow-up'].map((body) =>
            expect.objectContaining({
              body,
              'm.relates_to': expect.objectContaining({ event_id: threadId }),
            })
          )
        );
        expect(restoreComposerFallbackForRoom).not.toHaveBeenCalled();
      } else {
        expect(sendMessage).not.toHaveBeenCalled();
        expect(store.get(detachedDictationErrorAtom)?.kind).toBe('modelChangeNotConfirmed');
        if (threadId)
          expect(restoreComposerFallbackForRoom).toHaveBeenCalledExactlyOnceWith(
            room.roomId,
            makeDoc('Spoken follow-up'),
            threadId
          );
        else expect(readEditorText(editor)).toBe('Spoken follow-up');
      }
    }
  );

  it.each(['send', 'cancel'])(
    'can %s detached Finish & Send during first-use VAD loading',
    async (action) => {
      const store = createStore();
      const vad = {
        score: vi.fn(async () => 0.9),
        reset: vi.fn(),
        release: vi.fn(async () => undefined),
      };
      const load = deferred<typeof vad>();
      const quiet = new Float32Array(DICTATION_FRAME_SAMPLES).fill(0.01);
      const transcribe = vi.fn(async () => ({ text: 'Quiet speech.', seconds: 0.2 }));
      const journal: DictationJournalHandle = {
        id: 'first-use-send',
        remove: vi.fn(async () => undefined),
        release: vi.fn(),
        appendTail: vi.fn(async () => undefined),
        commitSegment: vi.fn(async () => undefined),
        updateState: vi.fn(async () => undefined),
      };
      const session = createDictationSession({
        client: { transcribe },
        journal,
        loadVad: () => load.promise,
        captureFactory: async ({ onFrame, onFirstBrowserFrame }) => {
          onFirstBrowserFrame?.(quiet);
          return {
            dispose: vi.fn(),
            stopAndFlush: async () => {
              onFrame(quiet);
            },
          };
        },
      });
      expect(await session.start()).toBe(true);
      const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) =>
        opts?.onTextConsumed?.()
      );
      const input = makeStartInput({
        store,
        session,
        room: makeRoom(`!first-use-${action}:example.org`),
        docSnapshot: makeDoc('Draft'),
      });
      const entry = startDetachedDictationSend({
        ...input,
        sessions: {
          startSendSession,
          restoreText: (_ctx, fragment) => restoreTextToDraft(store, input.ownerKey, fragment),
        },
      });
      await vi.waitFor(() => expect(journal.appendTail).toHaveBeenCalledOnce());
      // Let Finish enqueue the segmenter barrier after checkpointing the short tail.
      await Promise.resolve();
      expect(getDetached(store, input.ownerKey)?.status).toBe('sending');
      expect(vad.score).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
      expect(startSendSession).not.toHaveBeenCalled();
      if (action === 'cancel') {
        await entry.discard();
        expect(store.get(roomIdToMsgDraftAtomFamily(input.ownerKey))).toEqual(makeDoc('Draft'));
        expect(session.getSnapshot().phase).toBe('idle');
        expect(journal.remove).toHaveBeenCalledOnce();
      }
      load.resolve(vad);
      await vi.waitFor(() => expect(vad.release).toHaveBeenCalledOnce());
      if (action === 'send') {
        await vi.waitFor(() =>
          expect(startSendSession).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              textContent: expect.objectContaining({ body: 'Draft Quiet speech.' }),
            })
          )
        );
        expect(transcribe).toHaveBeenCalledOnce();
        expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith(journal.id);
      } else {
        expect(vad.score).not.toHaveBeenCalled();
        expect(transcribe).not.toHaveBeenCalled();
        expect(startSendSession).not.toHaveBeenCalled();
      }
      expect(getDetached(store, input.ownerKey)).toBeUndefined();
    }
  );

  it('merges text + mention pill + pending bold mark + staged file off-DOM and sends after switching threads', async () => {
    const store = createStore();
    const room = makeRoom();
    const editor = withInlineElements(createEditor());
    editor.children = [
      {
        type: 'paragraph',
        children: [
          { text: 'Hey ' },
          createMentionElement('@bob:example.org', 'Bob', false),
          { text: '' },
        ],
      } as unknown as Descendant,
    ];
    Transforms.select(editor, { path: [0, 2], offset: 0 });
    editor.marks = { bold: true };

    const file = new File(['img'], 'photo.png', { type: 'image/png' });
    const fileItem: TUploadItem = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const { access } = makeAttachmentAccess([fileItem]);
    const uploadItem = vi.fn(async () => 'mxc://x/photo');
    const resetComposer = vi.fn();
    const stopTyping = vi.fn();
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    const { session, resolveFinish } = makeMockSession();
    const keyA = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadA');
    handoffComposerDictationSend({
      store,
      mx: { getRoom: vi.fn(() => room) } as unknown as MatrixClient,
      editor,
      room,
      roomId: room.roomId,
      roomName: 'General',
      threadId: '$threadA',
      threadingEnabled: true,
      ownerKey: keyA,
      draftKey: keyA,
      composerContext: { roomId: room.roomId, threadId: '$threadA' },
      session,
      savedSelection: null,
      midTurnMode: 'steer',
      explicitMidTurnMode: true,
      isMarkdown: true,
      ownUserId: '@alice:example.org',
      parseCommands: true,
      commands: {},
      mindroomCommands: [],
      attachments: access,
      sessions: { startSendSession, restoreText: vi.fn() },
      takeRootModelDraft: () => undefined,
      createVoiceUploadItems: defaultCreateVoiceUploadItems(),
      uploadItem,
      clearReplyDraft: vi.fn(),
      restoreReplyDraft: vi.fn(),
      resetComposer,
      stopTyping,
    });

    expect(session.finish).toHaveBeenCalledTimes(1);
    expect(store.get(detachedDictationSendsAtom).get(keyA)?.status).toBe('sending');
    expect(access.snapshot().staged).not.toContain(fileItem);
    expect(uploadItem).toHaveBeenCalledWith(fileItem);
    expect(resetComposer).toHaveBeenCalledTimes(1);
    expect(stopTyping).toHaveBeenCalledTimes(1);

    // Thread B immediately starts another live dictation while Thread A finishes in background.
    const threadBSession = makeMockSession('recording').session;
    store.set(liveCaptureAtom, { kind: 'dictation', session: threadBSession });
    await act(async () => {
      resolveFinish({ status: 'completed', text: 'check this photo' });
      await Promise.resolve();
    });

    expect(store.get(detachedDictationSendsAtom).size).toBe(0);
    expect(store.get(liveCaptureAtom)).toEqual({ kind: 'dictation', session: threadBSession });
    const call = startSendSession.mock.calls[0]![0]!;
    expect(call.textContent?.body).toContain('check this photo');
    expect(call.textContent?.formatted_body).toContain('<strong>check this photo</strong>');
    expect(call.textContent?.['m.mentions']?.user_ids).toContain('@bob:example.org');
    expect(call.textContent?.[MID_TURN_MODE_KEY]).toBe('steer');
    expect(call.batch?.items).toEqual([fileItem]);
    expect(call.context?.threadId).toBe('$threadA');
  });

  it('handles off-thread failure notice, remounted Retry & send, Insert partial, and Discard', async () => {
    const store = createStore();
    const room = Object.assign(makeRoom('!r1:example.org', 'Design'), {
      getCanonicalAlias: () => null,
    });
    const mx = {
      getRoom: () => room,
      getHomeserverUrl: () => 'https://example.org',
      getUserId: () => '@alice:example.org',
    } as unknown as MatrixClient;
    const keyA = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadA');
    const replyDraft: IReplyDraft = { userId: '@bob:example.org', eventId: '$ev1', body: 'Orig' };
    const file = new File(['a'], 'doc.txt', { type: 'text/plain' });
    const fileItem: TUploadItem = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };

    // 1. Off-thread failure links to the composer that can retry in a new view.
    const s1 = makeMockSession();
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    const acc1 = makeAttachmentAccess([fileItem]);
    startDetachedDictationSend(
      makeStartInput({
        store,
        mx,
        room,
        session: s1.session,
        ownerKey: keyA,
        sendContext: {
          roomId: room.roomId,
          room,
          threadId: '$threadA',
          replyDraft,
          threadingEnabled: true,
          signalBridgedRoom: false,
        },
        composerContext: { roomId: room.roomId, threadId: '$threadA' },
        docSnapshot: makeDoc('Intro'),
        stagedSnapshot: [fileItem],
        attachments: acc1.access,
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    const notice = render(
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <MemoryRouter initialEntries={['/threads/']}>
            <NoticeAddress />
            <DictationSendErrorNotice />
          </MemoryRouter>
        </MatrixClientProvider>
      </Provider>
    );
    // The title arrives after the dictation detaches, but before its finish result.
    storeThreadSummaryInState(
      createSessionId('https://example.org', '@alice:example.org'),
      room.roomId,
      '$threadA',
      {
        summaryText: '  Release checklist  ',
      }
    );
    await act(async () => {
      s1.resolveFinish({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 1,
        errorMessage: 'Timeout',
      });
      await Promise.resolve();
    });
    expect(startSendSession).not.toHaveBeenCalled();
    expect(store.get(detachedDictationErrorAtom)).toEqual({
      ownerKey: keyA,
      roomName: 'Design',
      kind: 'failed',
      target: {
        kind: 'thread',
        roomId: room.roomId,
        threadId: '$threadA',
        threadTitle: 'Release checklist',
      },
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: 'composer.dictation.noticeFailed composer.dictation.noticeOpen:Release checklist',
      })
    );
    expect(screen.getByRole('status').textContent).toBe(
      '/home/!r1%3Aexample.org?threadId=%24threadA'
    );
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();

    const editor2 = withInlineElements(createEditor());
    editor2.children = makeDoc();
    const restoreReply = vi.fn();
    const restoredBoard = composerUploadItemsAtom('!dictation-restored:example.org', undefined);
    const destination = makeAttachmentAccess([], store, false, restoredBoard);
    function Reopened({ viewId }: { viewId: string }) {
      const rootRef = useRef<HTMLDivElement | null>(null);
      const feat = useRoomInputDictation({
        editor: editor2,
        roomId: room.roomId,
        threadId: '$threadA',
        ownerKey: `${keyA}:${viewId}`,
        sendKey: keyA,
        rootRef,
        createSession: () => makeMockSession('idle').session,
        restoreReplyDraft: restoreReply,
        attachments: destination.access,
      });
      return <div ref={rootRef}>{feat.capsule}</div>;
    }
    const reopened = render(
      <Provider store={store}>
        <Reopened viewId="view-2" />
      </Provider>
    );
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    fireEvent.click(screen.getByText('composer.dictation.retryAndSend'));
    await act(async () => {
      s1.resolveRetry({ status: 'completed', text: 'retried body' });
      await Promise.resolve();
    });
    expect(startSendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        textContent: expect.objectContaining({ body: 'Intro retried body' }),
        batch: expect.objectContaining({ items: [fileItem] }),
      })
    );

    // 2. Insert partial merges partial speech into original draft and restores into live editor.
    const s2 = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s2.session,
        ownerKey: keyA,
        docSnapshot: makeDoc('Base'),
      })
    );
    await act(async () => {
      s2.resolveFinish({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 1,
        errorMessage: 'Down',
      });
      await Promise.resolve();
    });
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    fireEvent.click(screen.getByText('composer.dictation.insertPartial'));
    expect(readEditorText(editor2)).toBe('Base partial spoken');

    // 3. Discard restores original draft, replyDraft, and staged files, releasing enrollments.
    for (const elapsedMs of [9_999, 10_000]) {
      editor2.children = makeDoc();
      const s3 = makeMockSession();
      s3.setSnap({ elapsedMs });
      const deletion = deferred<void>();
      vi.mocked(s3.session.discard).mockReturnValue(deletion.promise);
      restoreReply.mockClear();
      store.set(restoredBoard, { type: 'RESET' });
      const acc3 = makeAttachmentAccess([fileItem], store);
      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: s3.session,
          ownerKey: keyA,
          sendContext: {
            roomId: room.roomId,
            room,
            threadId: '$threadA',
            replyDraft,
            threadingEnabled: true,
            signalBridgedRoom: false,
          },
          docSnapshot: makeDoc('Original draft'),
          stagedSnapshot: [fileItem],
          attachments: acc3.access,
          restoreReplyDraft: restoreReply,
        })
      );
      await act(async () => {
        s3.resolveFinish({
          status: 'failed',
          failedSegments: 1,
          completedSegments: 0,
          errorMessage: 'Down',
        });
        await Promise.resolve();
      });
      const discardButton = screen.getByText('composer.dictation.discard');
      fireEvent.click(discardButton);
      if (elapsedMs === 10_000) {
        const dialog = screen.getByRole('dialog');
        expect(s3.session.discard).not.toHaveBeenCalled();
        fireEvent.click(
          within(dialog).getByRole('button', {
            name: 'mindroomUi.voice.voiceRecorderDialog.cancel',
          })
        );
        expect(store.get(detachedDictationSendsAtom).get(keyA)?.status).toBe('failed');

        fireEvent.click(screen.getByText('composer.dictation.discard'));
        fireEvent.click(
          within(screen.getByRole('dialog')).getByRole('button', {
            name: 'mindroomUi.voice.voiceRecorderDialog.discard',
          })
        );
      } else {
        expect(screen.queryByRole('dialog')).toBeNull();
      }
      expect(store.get(detachedDictationSendsAtom).has(keyA)).toBe(false);
      expect(store.get(captureDiscardsInFlightAtom)).toBe(1);
      await act(async () => deletion.resolve());
      expect(store.get(captureDiscardsInFlightAtom)).toBe(0);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(s3.session.discard).toHaveBeenCalledTimes(1);
      expect(readEditorText(editor2)).toBe('Original draft');
      expect(restoreReply).toHaveBeenCalledWith(replyDraft);
      expect(destination.getStaged()).toEqual([fileItem]);
      expect(acc3.getStaged()).toEqual([]);
      expect(acc3.getEnrolled()).toEqual([]);
    }
    reopened.unmount();
    notice.unmount();
  });

  it.each(['finish completes', 'finish fails', 'retry completes'] as const)(
    'discards while transcribing, before %s',
    async (outcome) => {
      const store = createStore();
      const room = makeRoom('!discard-transcription:example.org');
      const journalId = 'sample-journal';
      const send = makeMockSession('recording', journalId);
      const item = makeFileItem('sample.txt');
      const { access, getEnrolled } = makeAttachmentAccess([item], store);
      const restoredBoard = composerUploadItemsAtom('!dictation-restored:example.org', undefined);
      const destination = makeAttachmentAccess([], store, false, restoredBoard);
      const rootModel = threadModelContent('@sample:example.org', 'DEV1', 'fast@high');
      const replyDraft = {
        userId: '@sample:example.org',
        eventId: '$sample',
        body: 'Sample reply',
      };
      const onSendingChange = vi.fn();
      const input = makeStartInput({
        store,
        room,
        session: send.session,
        docSnapshot: makeDoc('Original sample'),
        attachments: access,
        stagedSnapshot: [item],
        rootModel,
        restoreRootModelDraft: vi.fn(),
        ask: { ...HOME_ASK, onSendingChange },
      });
      input.sendContext.replyDraft = replyDraft;
      const draft = roomIdToMsgDraftAtomFamily(input.draftKey);
      const owner = {
        insertDictatedText: vi.fn(),
        restoreText: (doc: Descendant[]) => restoreTextToDraft(store, input.draftKey, doc),
        restoreReplyDraft: vi.fn(),
        attachments: destination.access,
        onCommandProblem: vi.fn(),
        onNoSpeech: vi.fn(),
      };
      registerMountedDictationOwner(store, input.ownerKey, owner);
      startDetachedDictationSend(input);
      if (outcome === 'retry completes') {
        await failFinish(send);
        getDetached(store, input.ownerKey)!.retryAndSend();
        expect(send.session.retryFailed).toHaveBeenCalledOnce();
      }
      store.set(draft, makeDoc('New sample'));
      const deletion = deferred<void>();
      mocks.deleteCapture.mockReturnValueOnce(deletion.promise);
      vi.mocked(send.session.discard).mockImplementationOnce(() => mocks.deleteCapture(journalId));

      const entry = getDetached(store, input.ownerKey)!;
      expect(entry).toMatchObject({ status: 'sending', canCancel: true });
      const discarded = entry.discard();
      expect(getDetached(store, input.ownerKey)).toBeUndefined();
      expect(onSendingChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(owner.restoreReplyDraft).toHaveBeenCalledExactlyOnceWith(replyDraft);
      expect(destination.getStaged()).toEqual([item]);
      expect(input.restoreRootModelDraft).toHaveBeenCalledExactlyOnceWith(room, rootModel);
      expect(getEnrolled()).toEqual([]);
      expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith(journalId);

      if (outcome === 'finish completes') {
        entry.abort();
        forgetComposerStateOfSession(store);
      }
      const completed = { status: 'completed', text: 'Late sample', journalId } as const;
      if (outcome === 'finish fails') await failFinish(send);
      else
        await act(async () =>
          outcome === 'retry completes'
            ? send.resolveRetry(completed)
            : send.resolveFinish(completed)
        );
      deletion.resolve();
      await discarded;
      expect(store.get(draft)).toEqual([...makeDoc('New sample'), ...makeDoc('Original sample')]);
      expect(getDetached(store, input.ownerKey)).toBeUndefined();
      expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
      expect(input.sessions.startSendSession).not.toHaveBeenCalled();
      expect(send.session.reset).not.toHaveBeenCalled();
      expect(mocks.releaseCapture).not.toHaveBeenCalled();
    }
  );

  it('deletes a journal already taken by Finish when cancelling pending attachment preparation', async () => {
    const store = createStore();
    const journalId = 'sample-preparing';
    const send = makeMockSession('recording', journalId);
    const item = makeFileItem('sample.txt');
    const replacement = makeFileItem('sample-prepared.txt');
    const gate = deferred<TUploadItem[]>();
    const prepareAttachmentsForSend = vi.fn(() => gate.promise);
    const uploadItem = vi.fn(async () => 'mxc://example.org/sample');
    const input = makeStartInput({
      store,
      session: send.session,
      room: makeRoom('!discard-companion:example.org'),
      docSnapshot: makeDoc('Sample draft'),
      stagedSnapshot: [item],
      deferredDraft: true,
      prepareAttachmentsForSend,
      uploadItem,
    });
    const entry = startDetachedDictationSend(input);
    vi.mocked(send.session.getJournalId).mockReturnValue(undefined);
    send.resolveFinish({ status: 'completed', text: 'Sample transcript', journalId });
    await vi.waitFor(() => expect(prepareAttachmentsForSend).toHaveBeenCalledOnce());

    await entry.discard();
    expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith(journalId);
    await act(async () => gate.resolve([replacement]));
    expect(getDetached(store, input.ownerKey)).toBeUndefined();
    expect(input.sessions.restoreText).toHaveBeenCalledExactlyOnceWith(
      input.composerContext,
      input.docSnapshot
    );
    expect(store.get(roomIdToMsgDraftAtomFamily(input.draftKey))).not.toContainEqual(
      input.docSnapshot[0]
    );
    expect(uploadItem).not.toHaveBeenCalled();
    expect(input.batch.active()).toBe(false);
    expect(input.batch.items).toEqual([item]);
    expect(input.sessions.startSendSession).not.toHaveBeenCalled();
    expect(mocks.releaseCapture).not.toHaveBeenCalled();
  });

  it('releases the first encrypted replacement and leaves the board alone after cancelling during the second preparation', async ({
    onTestFinished,
  }) => {
    const store = createStore();
    const room = makeRoom('!sample-encrypted:example.org', 'Sample room', true);
    const send = makeMockSession();
    const first = makeFileItem('first.txt');
    const second = makeFileItem('second.txt');
    const encrypt = (item: TUploadItem): TUploadItem => ({
      ...item,
      file: new File(['sample ciphertext'], item.file.name),
      encInfo: { v: 'v2' } as TUploadItem['encInfo'],
    });
    const encryptedFirst = encrypt(first);
    const preparingSecond = deferred<TUploadItem[]>();
    const prepare = vi
      .spyOn(uploadPreparation, 'createRoomUploadItems')
      .mockResolvedValueOnce([encryptedFirst])
      .mockReturnValueOnce(preparingSecond.promise);
    onTestFinished(() => {
      prepare.mockRestore();
    });

    const mx = { getRoom: () => room } as unknown as MatrixClient;
    const editor = withInlineElements(createEditor());
    const stagedListKey = getHomeAskDraftKey('@alice:example.org');
    const fileDropContainerRef = createRef<HTMLElement>();
    let attachments!: ReturnType<typeof useRoomInputAttachments>;
    function AttachmentHost() {
      attachments = useRoomInputAttachments({
        mx,
        userId: '@alice:example.org',
        room,
        roomId: room.roomId,
        editor,
        isMarkdown: false,
        fileDropContainerRef,
        createUploadItems: async () => [],
        stagedListKey,
      });
      return null;
    }
    render(
      <Provider store={store}>
        <AttachmentHost />
      </Provider>
    );
    const { access, prepareForSend } = attachments;
    const uploadItem = vi.fn(async () => 'mxc://example.org/sample');
    const input = makeStartInput({
      store,
      mx,
      room,
      session: send.session,
      attachments: access,
      stagedSnapshot: [first, second],
      deferredDraft: true,
      prepareAttachmentsForSend: prepareForSend,
      uploadItem,
    });
    await act(async () => {
      access.append(room.roomId, [first, second]);
      startDetachedDictationSend(input);
      send.resolveFinish({ status: 'completed', text: 'Sample transcript' });
    });
    expect(prepare).toHaveBeenNthCalledWith(2, [second.originalFile], room, expect.any(Function));
    expect(input.batch.items[0]?.file).toBe(encryptedFirst.file);

    await act(async () => getDetached(store, input.ownerKey)!.discard());
    expect(getDetached(store, input.ownerKey)).toBeUndefined();
    expect(input.batch.active()).toBe(false);

    // The next Send can claim the first file while the cancelled preparation is still pending.
    let next!: ReturnType<typeof claimAttachmentBatch>;
    act(() => {
      next = access.claim([encryptedFirst]);
    });
    await act(async () => preparingSecond.resolve([encrypt(second)]));
    const { staged } = access.snapshot(room.roomId);
    expect(staged).toHaveLength(2);
    expect(staged[0]?.file).toBe(encryptedFirst.file);
    expect(staged[1]?.file).toBe(second.file);
    expect(next.items).toEqual([encryptedFirst]);
    expect(access.snapshot().staged.map(({ file }) => file)).not.toContain(encryptedFirst.file);
    act(() => next.settle());
    expect(uploadItem).not.toHaveBeenCalled();
    expect(input.sessions.startSendSession).not.toHaveBeenCalled();
  });

  it('confirms discarding a long dictation after transcription resets the session during an upload', async () => {
    const store = createStore();
    const journalId = 'sample-upload';
    const send = makeMockSession('recording', journalId);
    send.setSnap({ elapsedMs: 10_000 });
    const item = makeFileItem('sample.txt');
    const upload = deferred<string>();
    const uploadItem = vi.fn(() => upload.promise);
    const input = makeStartInput({
      store,
      session: send.session,
      attachments: makeAttachmentAccess([item]).access,
      stagedSnapshot: [item],
      deferredDraft: true,
      prepareAttachmentsForSend: async (_room, items) => items,
      uploadItem,
    });
    function Capsule() {
      return useDetachedDictationCapsule(
        useAtomValue(detachedDictationSendsAtom).get(input.ownerKey)
      );
    }
    render(
      <Provider store={store}>
        <Capsule />
      </Provider>
    );
    await act(async () => {
      startDetachedDictationSend(input);
      vi.mocked(send.session.getJournalId).mockReturnValue(undefined);
      send.resolveFinish({ status: 'completed', text: 'Sample transcript', journalId });
    });
    expect(uploadItem).toHaveBeenCalledWith(item);
    expect(send.session.getSnapshot().elapsedMs).toBe(0);

    fireEvent.click(screen.getByLabelText('composer.dictation.cancel'));
    const dialog = screen.getByRole('dialog');
    expect(send.session.discard).not.toHaveBeenCalled();
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'mindroomUi.voice.voiceRecorderDialog.discard' })
      );
    });
    expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith(journalId);
    expect(getDetached(store, input.ownerKey)).toBeUndefined();
    await act(async () => upload.resolve('mxc://example.org/sample'));
    expect(input.sessions.startSendSession).not.toHaveBeenCalled();
  });

  it('aborts on account switch by resetting and releasing (not deleting) journal, restoring draft to old account only', async () => {
    const store = createStore();
    const room = makeRoom();
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const s = makeMockSession('recording', 'journal-switch');
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: key,
        docSnapshot: makeDoc('Saved before switch'),
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );

    forgetComposerStateOfSession(store);
    expect(s.session.reset).toHaveBeenCalledTimes(1);
    expect(s.session.discard).not.toHaveBeenCalled();
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
    expect(store.get(detachedDictationSendsAtom).size).toBe(0);
    expect(store.get(roomIdToMsgDraftAtomFamily(key))).toEqual(makeDoc('Saved before switch'));

    await act(async () => {
      s.resolveFinish({
        status: 'completed',
        text: 'should never send',
        journalId: 'journal-switch',
      });
      await Promise.resolve();
    });
    expect(startSendSession).not.toHaveBeenCalled();
    expect(s.session.discard).not.toHaveBeenCalled();
    expect(mocks.releaseCapture).toHaveBeenCalledWith('journal-switch');
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
  });

  it.each([
    ['text', 'paste', undefined],
    ['text', 'none', undefined],
    ['voice', 'paste', undefined],
    ['voice', 'none', undefined],
    ['voice', 'voice', undefined],
    ['voice', 'caption', undefined],
    ['voice', 'voice', 'ambiguous owner'],
    ['voice', 'voice', 'different homeserver'],
    ['voice', 'voice', 'replacement device'],
    ['voice', 'voice', 'revoked'],
  ] as const)(
    'only restores unsent draft content after a dictation %s send exits (last delivery: %s, owner change: %s)',
    async (mode, lastDelivery, ownerChange) => {
      const accepted = lastDelivery !== 'none';
      const store = createStore();
      const room = makeRoom(
        `!paste-${mode}-${accepted ? 'accepted' : 'unsent'}-${lastDelivery}-${ownerChange?.replaceAll(' ', '-') ?? 'retained'}:example.org`
      );
      const key = getRoomInputDraftKey(aliceLogin.userId, room.roomId);
      const bobId = '@bob:example.org';
      const draft = roomIdToMsgDraftAtomFamily(key);
      const paste = { id: 'paste-a3f19c', chars: 100, fileName: 'mindroom-paste-a3f19c.txt' };
      const item = makeFileItem(paste.fileName, 'text/plain', 'x'.repeat(paste.chars));
      item.metadata.mindroomPasteAttachment = paste;
      const transcript = 'dictated words';
      const { voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture({
        missingAudioPartialText: transcript,
      });
      const send = makeMockSession('recording', 'paste-switch', voiceAudio);
      const put = deferred<void>();
      const handoff = vi.fn(async (options?: StartRoomInputSendSessionOptions) => {
        await put.promise;
        if (accepted) options?.onUploadSent?.(item);
        if (lastDelivery === 'voice' || lastDelivery === 'caption') {
          options?.onUploadSent?.(voiceItem);
        }
        if (lastDelivery === 'caption') {
          options?.onTextConsumed?.();
          return;
        }
        options?.onTextConsumed?.(
          takeSendDraftSnapshot(options.capturedDraft, 'dispose'),
          'dispose'
        );
        if (mode === 'voice') throw new Error('Account left before the send was complete');
      });
      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: send.session,
          ownerKey: key,
          docSnapshot: [
            {
              type: 'paragraph',
              children: [
                { text: 'Typed note ' },
                createRoomInputPasteMarkerElement({ ...paste, raw: createPasteMarker(paste) }),
                { text: '' },
              ],
            },
          ],
          stagedSnapshot: [item],
          attachments: makeAttachmentAccess([item]).access,
          ask: HOME_ASK,
          sessions: { startSendSession: handoff, restoreText: vi.fn() },
          createVoiceUploadItems,
          uploadItem: async () => 'mxc://example.org/voice',
        })
      );
      if (mode === 'voice') {
        await failFinish(send);
        getDetached(store, key)!.sendAsVoice();
      } else {
        await act(async () => send.resolveFinish({ status: 'completed', text: transcript }));
      }
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
      expect(handoff.mock.calls[0]![0]?.batch?.items).toContain(item);
      if (ownerChange === 'revoked') {
        removeSession(createSessionId(aliceLogin.baseUrl, aliceLogin.userId));
      } else if (ownerChange === 'replacement device') {
        putSession({ ...aliceLogin, deviceId: 'REPLACEMENT' });
      } else if (ownerChange) {
        putSession({ ...aliceLogin, baseUrl: 'https://another.example.org' });
        if (ownerChange === 'different homeserver') {
          removeSession(createSessionId(aliceLogin.baseUrl, aliceLogin.userId));
        }
      }
      putSession({ ...aliceLogin, userId: bobId });
      forgetComposerStateOfSession(store);
      expect(store.get(draft)).toEqual([]);
      await act(async () => put.resolve());
      const restored = store.get(draft);
      const typed = lastDelivery === 'caption' || ownerChange === 'revoked' ? '' : 'Typed note ';
      const missingAudio = lastDelivery === 'voice' && !ownerChange ? transcript : '';
      expect(restored.map(Node.string).join('')).toBe(typed + missingAudio);
      expect(getRoomInputPasteMarkerFileNames(restored)).toEqual(
        new Set(accepted ? [] : [paste.fileName])
      );
      expect(
        store.get(roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(bobId, room.roomId)))
      ).toEqual([]);
      if (ownerChange === 'revoked') return;
      const baseUrl =
        ownerChange === 'different homeserver' ? 'https://another.example.org' : aliceLogin.baseUrl;
      expect(setActiveSession(createSessionId(baseUrl, aliceLogin.userId))).toBeDefined();
      forgetComposerStateOfSession(store);
      expect(store.get(draft)).toEqual(restored);
    }
  );

  it('handles no-speech, existing text, acting/unknown commands, Home ask, and non-collapsed selection', async () => {
    const store = createStore();
    const room = makeRoom();
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const editor = withInlineElements(createEditor());
    editor.children = makeDoc();
    const onCommandProblem = vi.fn();

    function MountedComposer() {
      const rootRef = useRef<HTMLDivElement | null>(null);
      const feat = useRoomInputDictation({
        editor,
        roomId: room.roomId,
        ownerKey: key,
        rootRef,
        createSession: () => makeMockSession('idle').session,
        onCommandProblem,
      });
      return <div ref={rootRef}>{feat.capsule}</div>;
    }
    render(
      <Provider store={store}>
        <MountedComposer />
      </Provider>
    );

    // Empty speech + empty composer -> no send + no-speech banner.
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    const sEmpty = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sEmpty.session,
        ownerKey: key,
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    await act(async () => {
      sEmpty.resolveFinish({ status: 'completed', text: '   ' });
      await Promise.resolve();
    });
    expect(startSendSession).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('composer.dictation.noSpeech');

    // Empty speech + existing text -> sends existing text normally.
    const sExisting = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sExisting.session,
        ownerKey: key,
        docSnapshot: makeDoc('Existing text'),
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    await act(async () => {
      sExisting.resolveFinish({ status: 'completed', text: '' });
      await Promise.resolve();
    });
    expect(startSendSession).toHaveBeenCalledWith(
      expect.objectContaining({ textContent: expect.objectContaining({ body: 'Existing text' }) })
    );

    // Acting (/leave) and unknown (/bogus) commands restore for review instead of running silently.
    const leaveRun = vi.fn(async () => undefined);
    const commandsSnapshot: Record<string, SlashCommand> = {
      leave: { name: 'leave', description: 'Leave', source: 'app', run: leaveRun },
    };
    startSendSession.mockClear();
    const sActing = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sActing.session,
        ownerKey: key,
        docSnapshot: makeDoc('/leave'),
        commandsSnapshot,
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    await act(async () => {
      sActing.resolveFinish({ status: 'completed', text: 'now' });
      await Promise.resolve();
    });
    expect(leaveRun).not.toHaveBeenCalled();
    expect(startSendSession).not.toHaveBeenCalled();
    expect(readEditorText(editor)).toBe('/leave now');

    const sUnknown = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sUnknown.session,
        ownerKey: key,
        docSnapshot: makeDoc('/bogus'),
        commandsSnapshot,
        midTurnMode: 'steer',
        explicitMidTurnMode: true,
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    await act(async () => {
      sUnknown.resolveFinish({ status: 'completed', text: 'arg' });
      await Promise.resolve();
    });
    expect(onCommandProblem).toHaveBeenCalledWith({
      message: 'featureUi.room.commandAutocomplete.unknown:/bogus',
      allowSendAnyway: true,
      explicitMode: 'steer',
    });
    expect(startSendSession).not.toHaveBeenCalled();

    // Home ask wraps mention, keeps staged attachments (including empty-speech attachment sends), dismisses lost notices, and tracks lifecycle.
    const onSendingChange = vi.fn();
    const onLocalEcho = vi.fn();
    const dismissLostNotices = vi.fn();
    const askFile = new File(['pic'], 'note.png', { type: 'image/png' });
    const encAskFile = new File(['cipher'], 'note.png', { type: 'application/octet-stream' });
    const askItem: TUploadItem = {
      file: askFile,
      originalFile: askFile,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const encAskItem: TUploadItem = {
      file: encAskFile,
      originalFile: askFile,
      encInfo: { v: 'v2' } as never,
      metadata: { markedAsSpoiler: false },
    };
    const encRoom = makeRoom('!enc:example.org', 'Encrypted', true);
    expect(encRoom.hasEncryptionStateEvent()).toBe(true);
    const {
      access: askAttachments,
      getEnrolled: getAskEnrolled,
      replace: replaceAskItem,
    } = makeAttachmentAccess([askItem]);
    const uploadAskItem = vi.fn(async () => 'mxc://example.org/enc-note');
    const prepareAttachmentsForSend = vi.fn(async (_r: Room, _items: TUploadItem[]) => {
      replaceAskItem(askItem, encAskItem);
      return [encAskItem];
    });
    const sAsk = makeMockSession();
    startSendSession.mockImplementationOnce(async (opts) => {
      expect(opts?.beforeSend?.(encRoom)).toBe(true);
      opts?.onLocalEchoCreated?.('~!room:txn1', encRoom);
    });
    const askEditor = withInlineElements(createEditor());
    askEditor.children = makeDoc();
    handoffComposerDictationSend({
      ...makeStartInput({
        store,
        room: encRoom,
        session: sAsk.session,
        ownerKey: key,
        parseCommands: false,
        ask: {
          agentUserId: '@mindroom_helper:example.org',
          canSend: () => true,
          onSendingChange,
          onLocalEcho,
        },
        attachments: askAttachments,
        sessions: { startSendSession, restoreText: vi.fn() },
        dismissLostNotices,
        prepareAttachmentsForSend,
      }),
      editor: askEditor,
      room: encRoom,
      roomId: encRoom.roomId,
      threadingEnabled: true,
      commands: {},
      mindroomCommands: [],
      takeRootModelDraft: vi.fn(() => undefined),
      createVoiceUploadItems: vi.fn(async () => []),
      uploadItem: uploadAskItem,
      clearReplyDraft: vi.fn(),
      resetComposer: vi.fn(),
      stopTyping: vi.fn(),
    });
    expect(getAskEnrolled()).toEqual([askItem]);
    // Deferred upload: nothing uploaded at handoff time before prepareAttachmentsForSend commits.
    expect(uploadAskItem).not.toHaveBeenCalled();
    await act(async () => {
      sAsk.resolveFinish({ status: 'completed', text: 'summarize today' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prepareAttachmentsForSend).toHaveBeenCalledWith(encRoom, [askItem], {
      isAborted: expect.any(Function),
      batch: expect.any(Object),
    });
    expect(uploadAskItem).toHaveBeenCalledWith(encAskItem);
    expect(startSendSession.mock.calls[0]![0]!.textContent?.['m.mentions']?.user_ids).toContain(
      '@mindroom_helper:example.org'
    );
    expect(startSendSession.mock.calls[0]![0]!.batch?.items).toEqual([encAskItem]);
    expect(startSendSession.mock.calls[0]![0]!.completeWithinCall).toBe(true);
    expect(dismissLostNotices).toHaveBeenCalledTimes(1);
    expect(onLocalEcho).toHaveBeenCalledWith('~!room:txn1', encRoom);
    expect(onSendingChange).toHaveBeenCalledWith(false);

    const sAskFileOnly = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sAskFileOnly.session,
        ownerKey: key,
        parseCommands: false,
        stagedSnapshot: [askItem],
        ask: { agentUserId: '@mindroom_helper:example.org', canSend: () => true },
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    await act(async () => {
      sAskFileOnly.resolveFinish({ status: 'completed', text: '' });
      await Promise.resolve();
    });
    expect(startSendSession.mock.calls[1]![0]!.textContent).toBeUndefined();
    expect(startSendSession.mock.calls[1]![0]!.batch?.items).toEqual([askItem]);

    // Home Finish & Send: when a large-paste file fails upload, do not send text with a dangling marker.
    const pasteMeta = {
      id: 'paste-a3f19c',
      chars: 20_000,
      fileName: 'mindroom-paste-a3f19c.txt',
    };
    const pasteMarker = createPasteMarker(pasteMeta);
    const pasteFile = new File(['x'.repeat(100)], pasteMeta.fileName, { type: 'text/plain' });
    const pasteItem: TUploadItem = {
      file: pasteFile,
      originalFile: pasteFile,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false, mindroomPasteAttachment: pasteMeta },
    };
    const { access: pasteAttachments, getEnrolled: getPasteEnrolled } = makeAttachmentAccess([
      pasteItem,
    ]);
    const pasteRestoreText = vi.fn();
    const pasteOnSendingChange = vi.fn();
    const pasteUploadItem = vi.fn(async () => {
      throw new Error('offline');
    });
    const pastePrepareForSend = vi.fn(async (_r: Room, items: TUploadItem[]) => items);
    const pasteStartSendSession = vi.fn(async () => undefined);
    const sAskPasteFail = makeMockSession();
    const pasteEditor = withInlineElements(createEditor());
    pasteEditor.children = [
      {
        type: 'paragraph',
        children: [
          { text: '' },
          {
            type: 'paste-marker',
            id: pasteMeta.id,
            chars: pasteMeta.chars,
            fileName: pasteMeta.fileName,
            marker: pasteMarker,
            children: [{ text: '' }],
          },
          { text: ' ' },
        ],
      } as unknown as Descendant,
    ];
    handoffComposerDictationSend({
      ...makeStartInput({
        store,
        room,
        session: sAskPasteFail.session,
        ownerKey: `${key}:paste-fail`,
        parseCommands: false,
        ask: {
          agentUserId: '@mindroom_helper:example.org',
          canSend: () => true,
          onSendingChange: pasteOnSendingChange,
        },
        attachments: pasteAttachments,
        sessions: { startSendSession: pasteStartSendSession, restoreText: pasteRestoreText },
        prepareAttachmentsForSend: pastePrepareForSend,
      }),
      editor: pasteEditor,
      room,
      roomId: room.roomId,
      threadingEnabled: true,
      commands: {},
      mindroomCommands: [],
      takeRootModelDraft: vi.fn(() => undefined),
      createVoiceUploadItems: vi.fn(async () => []),
      uploadItem: pasteUploadItem,
      clearReplyDraft: vi.fn(),
      resetComposer: vi.fn(),
      stopTyping: vi.fn(),
    });
    await act(async () => {
      sAskPasteFail.resolveFinish({ status: 'completed', text: 'summarize this paste' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pasteUploadItem).toHaveBeenCalledWith(pasteItem);
    expect(pasteStartSendSession).not.toHaveBeenCalled();
    expect(pasteRestoreText).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(pasteRestoreText.mock.calls[0]![1])).toContain('summarize this paste');
    expect(JSON.stringify(pasteRestoreText.mock.calls[0]![1])).toContain(pasteMeta.fileName);
    expect(getPasteEnrolled()).toEqual([]);
    expect(pasteOnSendingChange).toHaveBeenLastCalledWith(false);

    // Non-collapsed selection replacement off-DOM does not apply pending marks.
    const merged = mergeDictatedDoc(
      makeDoc('Hello world'),
      'there',
      { anchor: { path: [0, 0], offset: 6 }, focus: { path: [0, 0], offset: 11 } },
      { bold: true }
    );
    expect(readEditorText(merged)).toBe('Hello there');
    expect([...Node.texts(merged)].map(([t]) => t)).toEqual([{ text: 'Hello there' }]);
  });

  it('blocks follow-up sends on the same thread while sending without blocking another thread, pins empty batch, and restores rootModel on recovery/no-speech', async () => {
    const store = createStore();
    const room = makeRoom();
    const keyA = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadA');
    const keyB = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadB');
    const editor = withInlineElements(createEditor());
    editor.children = makeDoc();
    let latest!: RoomInputDictationFeature;

    function ThreadComposer({ threadId, sendKey }: { threadId: string; sendKey: string }) {
      const rootRef = useRef<HTMLDivElement | null>(null);
      latest = useRoomInputDictation({
        editor,
        roomId: room.roomId,
        threadId,
        ownerKey: `${sendKey}:view-1`,
        sendKey,
        rootRef,
        createSession: () => makeMockSession('idle').session,
      });
      return <div ref={rootRef}>{latest.capsule}</div>;
    }

    const view = render(
      <Provider store={store}>
        <ThreadComposer threadId="$threadA" sendKey={keyA} />
      </Provider>
    );
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    const s1 = makeMockSession();
    act(() => {
      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: s1.session,
          ownerKey: keyA,
          sessions: { startSendSession, restoreText: vi.fn() },
        })
      );
    });

    // Thread A blocks follow-up sends while its detached dictation is still finishing.
    expect(latest.blocksSubmit).toBe(true);
    expect(latest.getLiveStatus()).toBe('blocked');

    // Switching to Thread B is completely unblocked.
    view.rerender(
      <Provider store={store}>
        <ThreadComposer threadId="$threadB" sendKey={keyB} />
      </Provider>
    );
    expect(latest.blocksSubmit).toBe(false);
    expect(latest.getLiveStatus()).toBe('idle');

    // Switch back to Thread A and finish: sends explicit empty batch (never rescans newly staged files) and unblocks.
    view.rerender(
      <Provider store={store}>
        <ThreadComposer threadId="$threadA" sendKey={keyA} />
      </Provider>
    );
    await act(async () => {
      s1.resolveFinish({ status: 'completed', text: 'first message' });
      await Promise.resolve();
    });
    expect(startSendSession).toHaveBeenCalledWith(
      expect.objectContaining({ batch: expect.objectContaining({ items: [] }) })
    );
    expect(latest.blocksSubmit).toBe(false);
    expect(latest.getLiveStatus()).toBe('idle');

    // Root model draft is restored on Insert partial and No speech.
    const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
    const restoreRootModelDraft = vi.fn();

    const sPartial = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sPartial.session,
        ownerKey: keyA,
        rootModel,
        restoreRootModelDraft,
      })
    );
    await act(async () => {
      sPartial.resolveFinish({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 1,
        errorMessage: 'Err',
      });
      await Promise.resolve();
    });
    expect(restoreRootModelDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('composer.dictation.insertPartial'));
    expect(restoreRootModelDraft).toHaveBeenCalledWith(room, rootModel);

    restoreRootModelDraft.mockClear();
    const sNoSpeech = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sNoSpeech.session,
        ownerKey: keyA,
        rootModel,
        restoreRootModelDraft,
      })
    );
    await act(async () => {
      sNoSpeech.resolveFinish({ status: 'completed', text: '' });
      await Promise.resolve();
    });
    expect(restoreRootModelDraft).toHaveBeenCalledWith(room, rootModel);
    view.unmount();
  });

  it.each([
    ['typed', false],
    ['typed', true],
    ['transcribed', false],
    ['transcribed', true],
  ] as const)('handles the model pick for a %s command with files=%s', async (source, withFile) => {
    const store = createStore();
    const room = makeRoom();
    const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
    const restoreRootModelDraft = vi.fn();
    const takeRootModelDraft = vi.fn(() => rootModel);
    const files = withFile ? [makeFileItem('notes.txt')] : [];
    const { access } = makeAttachmentAccess(files, store);
    const { session, resolveFinish } = makeMockSession();
    const input = makeStartInput({ store, room, session, attachments: access });
    const editor = withInlineElements(createEditor());
    const preExisting = source === 'typed';
    editor.children = makeDoc(preExisting ? '/me waves' : '');
    handoffComposerDictationSend({
      ...input,
      editor,
      room,
      roomId: room.roomId,
      threadingEnabled: true,
      commands: { me: { name: 'me', description: 'Send an action.', source: 'app' } },
      preExistingContent: preExisting ? { msgtype: 'm.emote', body: 'waves' } : undefined,
      takeRootModelDraft,
      restoreRootModelDraft,
      createVoiceUploadItems: defaultCreateVoiceUploadItems(),
      uploadItem: vi.fn(async () => 'mxc://example.org/notes'),
      clearReplyDraft: vi.fn(),
      resetComposer: vi.fn(),
      stopTyping: vi.fn(),
    });
    await act(async () => {
      resolveFinish({ status: 'completed', text: preExisting ? '' : '/me waves' });
    });
    expect(takeRootModelDraft).toHaveBeenCalledTimes(preExisting ? 0 : 1);
    expect(input.sessions.startSendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        textContent: expect.objectContaining({ msgtype: 'm.emote', body: 'waves' }),
        rootModel: !preExisting && withFile ? rootModel : null,
        batch: expect.objectContaining({ sendItems: files }),
      })
    );
    if (!preExisting && !withFile)
      expect(restoreRootModelDraft).toHaveBeenCalledExactlyOnceWith(room, rootModel);
    else expect(restoreRootModelDraft).not.toHaveBeenCalled();
  });

  it('excludes files already enrolled by a failed Thread A Finish & Send from Thread B Finish & Send', async () => {
    const store = createStore();
    const room = makeRoom('!r1:example.org', 'General');
    const fileA = new File(['pdf'], 'A-only.pdf', { type: 'application/pdf' });
    const fileItemA: TUploadItem = {
      file: fileA,
      originalFile: fileA,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const { access, getEnrolled } = makeAttachmentAccess([fileItemA]);
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    const uploadItem = vi.fn(async () => 'mxc://test/a-only');
    const keyA = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadA');
    const keyB = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadB');

    const editorA = withInlineElements(createEditor());
    editorA.children = makeDoc();
    const sessionA = makeMockSession();
    const entryA = handoffComposerDictationSend({
      store,
      mx: { getRoom: vi.fn(() => room) } as unknown as MatrixClient,
      editor: editorA,
      room,
      roomId: room.roomId,
      roomName: 'General',
      threadId: '$threadA',
      threadingEnabled: true,
      ownerKey: keyA,
      draftKey: keyA,
      composerContext: { roomId: room.roomId, threadId: '$threadA' },
      session: sessionA.session,
      savedSelection: null,
      midTurnMode: 'auto',
      explicitMidTurnMode: false,
      isMarkdown: true,
      ownUserId: '@alice:example.org',
      parseCommands: true,
      commands: {},
      mindroomCommands: [],
      attachments: access,
      sessions: { startSendSession, restoreText: vi.fn() },
      takeRootModelDraft: () => undefined,
      createVoiceUploadItems: defaultCreateVoiceUploadItems(),
      uploadItem,
      clearReplyDraft: vi.fn(),
      restoreReplyDraft: vi.fn(),
      resetComposer: vi.fn(),
      stopTyping: vi.fn(),
    });

    await act(async () => {
      sessionA.resolveFinish({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 0,
        errorMessage: 'Transient error',
      });
      await Promise.resolve();
    });
    expect(getEnrolled()).toEqual([fileItemA]);

    // Thread B in the same room finishes and sends while A-only.pdf is still enrolled by Thread A.
    const editorB = withInlineElements(createEditor());
    editorB.children = makeDoc();
    const sessionB = makeMockSession();
    handoffComposerDictationSend({
      store,
      mx: { getRoom: vi.fn(() => room) } as unknown as MatrixClient,
      editor: editorB,
      room,
      roomId: room.roomId,
      roomName: 'General',
      threadId: '$threadB',
      threadingEnabled: true,
      ownerKey: keyB,
      draftKey: keyB,
      composerContext: { roomId: room.roomId, threadId: '$threadB' },
      session: sessionB.session,
      savedSelection: null,
      midTurnMode: 'auto',
      explicitMidTurnMode: false,
      isMarkdown: true,
      ownUserId: '@alice:example.org',
      parseCommands: true,
      commands: {},
      mindroomCommands: [],
      attachments: access,
      sessions: { startSendSession, restoreText: vi.fn() },
      takeRootModelDraft: () => undefined,
      createVoiceUploadItems: defaultCreateVoiceUploadItems(),
      uploadItem,
      clearReplyDraft: vi.fn(),
      restoreReplyDraft: vi.fn(),
      resetComposer: vi.fn(),
      stopTyping: vi.fn(),
    });

    await act(async () => {
      sessionB.resolveFinish({ status: 'completed', text: 'Thread B message only' });
      await Promise.resolve();
    });

    expect(startSendSession).toHaveBeenCalledTimes(1);
    expect(startSendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        textContent: expect.objectContaining({ body: 'Thread B message only' }),
        batch: expect.objectContaining({ items: [] }),
        context: expect.objectContaining({ threadId: '$threadB' }),
      })
    );
    // Thread A still retains A-only.pdf enrolled and sends it on retry.
    expect(getEnrolled()).toEqual([fileItemA]);

    await act(async () => {
      store.get(detachedDictationSendsAtom).get(entryA.ownerKey)!.retryAndSend();
      sessionA.resolveRetry({ status: 'completed', text: 'Thread A retry with file' });
      await Promise.resolve();
    });

    expect(startSendSession).toHaveBeenCalledTimes(2);
    expect(startSendSession.mock.calls[1]![0]).toEqual(
      expect.objectContaining({
        textContent: expect.objectContaining({ body: 'Thread A retry with file' }),
        batch: expect.objectContaining({ items: [fileItemA] }),
        context: expect.objectContaining({ threadId: '$threadA' }),
      })
    );
  });

  it('keeps the no-speech notice and blocked Finish & Send recovery out of a forward preview', async () => {
    const store = createStore();
    const root = new MatrixEvent({
      event_id: '$threadA',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Release notes' },
    });
    const room = Object.assign(makeRoom('!r1:example.org', 'Design'), {
      findEventById: () => root,
      getThread: () => undefined,
    });
    const keyA = getRoomInputDraftKey('@alice:example.org', room.roomId, '$threadA');
    const replyDraft: IReplyDraft = { userId: '@bob:example.org', eventId: '$ev1', body: 'Orig' };
    const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
    const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
      async () => undefined
    );
    const restoreReplyDraft = vi.fn();
    const restoreRootModelDraft = vi.fn();
    const sEmpty = makeMockSession();

    const input = makeStartInput({
      store,
      room,
      session: sEmpty.session,
      ownerKey: keyA,
      sendContext: {
        roomId: room.roomId,
        room,
        threadId: '$threadA',
        replyDraft,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
      rootModel,
      restoreReplyDraft,
      restoreRootModelDraft,
      sessions: { startSendSession, restoreText: vi.fn() },
    });
    startDetachedDictationSend(input);

    await act(async () => {
      sEmpty.resolveFinish({ status: 'completed', text: '   ' });
      await Promise.resolve();
    });

    expect(startSendSession).not.toHaveBeenCalled();
    expect(store.get(detachedDictationSendsAtom).size).toBe(0);
    expect(store.get(detachedDictationErrorAtom)).toEqual({
      ownerKey: keyA,
      roomName: 'Design',
      kind: 'noSpeech',
      target: {
        kind: 'thread',
        roomId: room.roomId,
        threadId: '$threadA',
        threadTitle: 'Release notes',
      },
    });
    expect(restoreReplyDraft).toHaveBeenCalledWith(replyDraft);
    expect(restoreRootModelDraft).toHaveBeenCalledWith(room, rootModel);

    const notice = store.get(detachedDictationErrorAtom);
    const speech = makeMockSession();
    const item = makeFileItem('notes.txt');
    const { access } = makeAttachmentAccess([item]);
    restoreReplyDraft.mockClear();
    startDetachedDictationSend({
      ...input,
      session: speech.session,
      rootModel: undefined,
      docSnapshot: makeDoc('/bogus'),
      batch: access.claim([item]),
      attachments: access,
    });
    expect(store.get(detachedDictationErrorAtom)).toBe(notice);
    const previewEditor = withInlineElements(createEditor());
    previewEditor.children = makeDoc();
    const restorePreview = vi.fn();
    function Preview() {
      useRoomInputDictation({
        editor: previewEditor,
        roomId: room.roomId,
        threadId: '$threadA',
        rootRef: useRef<HTMLDivElement>(null),
        ownerKey: `${keyA}:preview`,
        sendKey: keyA,
        passive: true,
        voiceRestoreEnabled: false,
        restoreReplyDraft: restorePreview,
      });
      return null;
    }
    const preview = render(
      <Provider store={store}>
        <Preview />
      </Provider>
    );
    expect.soft(store.get(detachedDictationErrorAtom)).toBe(notice);
    await act(async () => speech.resolveFinish({ status: 'completed', text: 'details' }));
    preview.unmount();
    expect.soft(restorePreview).not.toHaveBeenCalled();
    expect(readEditorText(previewEditor)).toBe('');
    expect(restoreReplyDraft).toHaveBeenCalledExactlyOnceWith(replyDraft);
    expect(access.snapshot().staged).toEqual([item]);
    expect(startSendSession).not.toHaveBeenCalled();
  });

  it.each([
    [getAllThreadsScopeKey(ALL_THREADS_SCOPE), { kind: 'allThreads' }, 'retry'],
    [
      '!engineering:example.org',
      { kind: 'spaceThreads', spaceId: '!engineering:example.org' },
      'discard',
    ],
  ] as const)(
    'pins a detached send to its room for the %s composer',
    async (scopeKey, target, action) => {
      const store = createStore();
      const room = makeRoom('!design:example.org', 'Design');
      const send = makeMockSession();
      const ownerKey = getSpaceThreadsDraftKey('@alice:example.org', scopeKey);
      const destination = spaceThreadsDestinationAtomFamily(ownerKey);
      const hasDraft = spaceThreadsHasDraftAtom(ownerKey);
      const mx = {
        getRoom: (id: string) => (id === room.roomId ? room : null),
      } as unknown as MatrixClient;
      const handoff = deferred<void>();
      const startSendSession = vi.fn(async (options?: StartRoomInputSendSessionOptions) => {
        await handoff.promise;
        options?.onTextConsumed?.();
      });
      startDetachedDictationSend(
        makeStartInput({
          store,
          mx,
          room,
          session: send.session,
          ownerKey,
          sessions: { startSendSession, restoreText: vi.fn() },
        })
      );
      expect(store.get(destination)).toBeUndefined();
      expect(store.get(hasDraft)).toBe(true);
      await failFinish(send);
      expect(store.get(destination)).toBeUndefined();
      expect(getDetached(store, ownerKey)?.roomId).toBe(room.roomId);
      expect(store.get(hasDraft)).toBe(true);
      expect(store.get(detachedDictationErrorAtom)).toMatchObject({ ownerKey, target });

      const failed = getDetached(store, ownerKey)!;
      if (action === 'discard') {
        await failed.discard();
      } else {
        failed.retryAndSend();
        send.resolveRetry({ status: 'completed', text: 'Release notes' });
        await vi.waitFor(() => expect(startSendSession).toHaveBeenCalledOnce());
        const committed = getDetached(store, ownerKey)!;
        expect(committed).toMatchObject({ status: 'sending', canCancel: false });
        await committed.discard();
        expect(getDetached(store, ownerKey)).toBe(committed);
        expect(send.session.discard).not.toHaveBeenCalled();
        handoff.resolve();
        await vi.waitFor(() => expect(store.get(hasDraft)).toBe(false));
      }
      expect(store.get(hasDraft)).toBe(false);
      expect(store.get(destination)).toBeUndefined();
    }
  );

  it('cleans up the detached send and notice when restoring the draft throws', async () => {
    const store = createStore();
    const send = makeMockSession();
    const item = makeFileItem('restore.txt');
    const input = makeStartInput({
      store,
      session: send.session,
      stagedSnapshot: [item],
      docSnapshot: makeDoc('Typed before dictating'),
      sessions: {
        startSendSession: vi.fn(async () => undefined),
        restoreText: () => {
          throw new Error('Could not restore draft');
        },
      },
    });
    startDetachedDictationSend(input);
    await failFinish(send);
    expect(store.get(detachedDictationErrorAtom)?.ownerKey).toBe(input.ownerKey);

    await expect(getDetached(store, input.ownerKey)!.discard()).rejects.toThrow(
      'Could not restore draft'
    );
    expect(isAttachmentClaimed(item)).toBe(false);
    expect(send.session.discard).toHaveBeenCalledOnce();
    expect(getDetached(store, input.ownerKey)).toBeUndefined();
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
  });

  it('does not leave a destination for a dictation-only send on account switch', async () => {
    const store = createStore();
    const room = makeRoom();
    const send = makeMockSession();
    const ownerKey = getSpaceThreadsDraftKey('@alice:example.org', '!empty-switch:example.org');
    startDetachedDictationSend(makeStartInput({ store, room, session: send.session, ownerKey }));
    await failFinish(send);

    forgetComposerStateOfSession(store);

    expect(getDetached(store, ownerKey)).toBeUndefined();
    expect(store.get(spaceThreadsDestinationAtomFamily(ownerKey))).toBeUndefined();
    expect(store.get(spaceThreadsHasDraftAtom(ownerKey))).toBe(false);
  });

  it.each(['discard', 'switch'])(
    'keeps the destination when %s restores a typed draft',
    async (action) => {
      const store = createStore();
      const room = makeRoom();
      const send = makeMockSession();
      const ownerKey = getSpaceThreadsDraftKey(
        '@alice:example.org',
        `!draft-${action}:example.org`
      );
      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: send.session,
          ownerKey,
          docSnapshot: makeDoc('Typed before dictating'),
          sessions: {
            startSendSession: vi.fn(async () => undefined),
            restoreText: (_context, fragment) => restoreTextToDraft(store, ownerKey, fragment),
          },
        })
      );
      await failFinish(send);
      if (action === 'discard') await getDetached(store, ownerKey)!.discard();
      else forgetComposerStateOfSession(store);

      expect(store.get(spaceThreadsDestinationAtomFamily(ownerKey))).toBe(room.roomId);
      expect(store.get(roomIdToMsgDraftAtomFamily(ownerKey))).toEqual(
        makeDoc('Typed before dictating')
      );
    }
  );

  it('retains journal across transcription and retries, deleting only after send, fallback save, partial insert, or confirmed discard', async () => {
    const store = createStore();
    const room = makeRoom('!r1:example.org', 'Ops');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId, '$thread1');

    // 1. Journal stays intact across failure + retry AND even after startSendSession resolves early
    // (pending attachment / queued send), deleting only when onTextConsumed fires.
    let capturedOnTextConsumed: (() => void) | undefined;
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      capturedOnTextConsumed = opts?.onTextConsumed;
    });
    const sSend = makeMockSession('recording', 'journal-send');
    const entry = startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sSend.session,
        ownerKey: key,
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );

    await act(async () => {
      sSend.resolveFinish({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 0,
        errorMessage: '503',
      });
      await Promise.resolve();
    });
    expect(mocks.deleteCapture).not.toHaveBeenCalled();

    await act(async () => {
      store.get(detachedDictationSendsAtom).get(entry.ownerKey)!.retryAndSend();
      sSend.resolveRetry({
        status: 'completed',
        text: 'Ship it',
        journalId: 'journal-send',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(startSendSession).toHaveBeenCalledTimes(1);
    // startSendSession already resolved, yet journal MUST stay alive until onTextConsumed fires!
    expect(mocks.deleteCapture).not.toHaveBeenCalled();

    const deleting = deferred<void>();
    mocks.deleteCapture.mockReturnValueOnce(deleting.promise);
    capturedOnTextConsumed?.();
    expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith('journal-send');
    expect(store.get(captureDiscardsInFlightAtom)).toBe(1);
    expect(composersHoldUnsavedWork(store)).toBe(true);
    deleting.resolve();
    await vi.waitFor(() => expect(store.get(captureDiscardsInFlightAtom)).toBe(0));
    expect(composersHoldUnsavedWork(store)).toBe(false);

    // 2. If startSendSession throws before send, fallback draft is restored BEFORE journal deletion.
    mocks.deleteCapture.mockClear();
    const restoreText = vi.fn();
    const sThrow = makeMockSession('recording', 'journal-throw');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: sThrow.session,
          ownerKey: key,
          docSnapshot: makeDoc('Draft'),
          sessions: {
            startSendSession: vi.fn(async () => {
              throw new Error('send exploded');
            }),
            restoreText,
          },
        })
      );
      await act(async () => {
        sThrow.resolveFinish({
          status: 'completed',
          text: 'extra',
          journalId: 'journal-throw',
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(restoreText).toHaveBeenCalledTimes(1);
      expect(mocks.deleteCapture).toHaveBeenCalledWith('journal-throw');
    } finally {
      warnSpy.mockRestore();
    }

    // 3. insertPartial deletes journal only after restoring merged partial text.
    mocks.deleteCapture.mockClear();
    const sPartial = makeMockSession('recording', 'journal-partial');
    const partialEntry = startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: sPartial.session,
        ownerKey: key,
        docSnapshot: makeDoc('Base'),
      })
    );
    await act(async () => {
      sPartial.resolveFinish({
        status: 'failed',
        failedSegments: 1,
        completedSegments: 1,
        errorMessage: 'Down',
      });
      await Promise.resolve();
    });
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
    store.get(detachedDictationSendsAtom).get(partialEntry.ownerKey)!.insertPartial();
    expect(mocks.deleteCapture).toHaveBeenCalledWith('journal-partial');
  });

  it('keeps dictation journal alive through real useRoomInputSendSessionController pending upload until text sends or fallback restores', async () => {
    const roomId = '!attach:example.org';
    const fileItem = makeFileItem('spec.pdf', 'application/pdf', 'pdf');
    const upload = deferred<{ content_uri: string }>();
    const { store, room, mx, sendMessage, access, editor, view, getController } =
      renderRealSendControllerHarness({
        roomId,
        roomName: 'Attach Room',
        initialStaged: [fileItem],
        enrollRemovesFromStaged: true,
        restoreComposerFallbackForRoom: vi.fn(),
      });

    const key = getRoomInputDraftKey('@alice:example.org', roomId);
    store.set(roomUploadAtomFamily(fileItem.file), { promise: upload.promise });
    const sAttach = makeMockSession('recording', 'journal-pending-upload');
    startDetachedDictationSend(
      makeStartInput({
        store,
        mx,
        room,
        session: sAttach.session,
        ownerKey: key,
        stagedSnapshot: [fileItem],
        attachments: access,
        sessions: {
          startSendSession: getController().startSendSession,
          restoreText: getController().restoreText,
        },
      })
    );

    await act(async () => {
      sAttach.resolveFinish({
        status: 'completed',
        text: 'Caption waiting for PDF',
        journalId: 'journal-pending-upload',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // startSendSession resolved while upload is still loading -> journal MUST NOT be deleted yet!
    expect(getController().hasActiveSendSession()).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(mocks.deleteCapture).not.toHaveBeenCalled();

    // Finish upload -> Matrix receives file then caption -> journal IS deleted!
    await act(async () => upload.resolve({ content_uri: 'mxc://mindroom/spec.pdf' }));
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[1]![1]).toMatchObject({ body: 'Caption waiting for PDF' });
    expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith('journal-pending-upload');

    // Second send where Matrix sendMessage rejects without local echo -> fallback restored AND journal deleted!
    mocks.deleteCapture.mockClear();
    sendMessage.mockRejectedValueOnce(new Error('network down'));
    const sFailText = makeMockSession('recording', 'journal-fallback-restore');
    startDetachedDictationSend(
      makeStartInput({
        store,
        mx,
        room,
        session: sFailText.session,
        ownerKey: key,
        attachments: access,
        sessions: {
          startSendSession: getController().startSendSession,
          restoreText: getController().restoreText,
        },
      })
    );
    await act(async () => {
      sFailText.resolveFinish({
        status: 'completed',
        text: 'Must survive failed send',
        journalId: 'journal-fallback-restore',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(mocks.deleteCapture).toHaveBeenCalledExactlyOnceWith('journal-fallback-restore')
    );
    expect(editor.children.map((n) => Node.string(n)).join('\n')).toBe('Must survive failed send');
    view.unmount();
  });

  it.each([
    'deactivate',
    'forget',
    'logout',
    'caption already sent',
    'caption in flight',
    'encrypted',
  ] as const)(
    'settles a Full thread dictation and preserves only unsent typed work on exit (%s)',
    async (exit) => {
      const store = createStore();
      const captionSending = exit === 'caption in flight';
      const captionSent = captionSending || exit === 'caption already sent';
      const room = Object.assign(makeRoom('!full:example.org', 'Full', exit === 'encrypted'), {
        getEventForTxnId: () => undefined,
      });
      const { roomId } = room;
      const threadId = '$full-thread';
      const userId = '@alice:example.org';
      const draftKey = getRoomInputDraftKey(userId, roomId, threadId);
      const ownerKey = appThreadDictationSendKey(draftKey);
      const oldDraft = roomIdToMsgDraftAtomFamily(draftKey);
      const typed = makeDoc('Typed context');
      store.set(oldDraft, typed);
      const sendMessage = vi.fn(async () => ({ event_id: '$sent' }));
      const captionDelivery = deferred<{ event_id: string }>();
      if (captionSending) sendMessage.mockReturnValueOnce(captionDelivery.promise);
      const cancelUpload = vi.fn();
      const mx = {
        getUserId: () => userId,
        getRoom: () => room,
        makeTxnId: () => 'txn',
        cancelUpload,
        sendMessage,
      } as unknown as MatrixClient;
      const editor = withInlineElements(createEditor());
      editor.children = structuredClone(typed);
      const item = makeFileItem('slow.txt');
      if (exit === 'encrypted') {
        item.file = new File(['ciphertext'], item.file.name);
        item.encInfo = { v: 'v2' } as TUploadItem['encInfo'];
      }
      const delivery = deferred<{ content_uri: string }>();
      const upload = roomUploadAtomFamily(item.file);
      const unwatch = vi.fn();
      upload.onMount = () => unwatch;
      const fileDropContainerRef = createRef<HTMLElement>();
      const composerWork = createComposerWorkSignal();
      let attachments!: ReturnType<typeof useRoomInputAttachments>;
      let sessions!: ReturnType<typeof useRoomInputSendSessionController>;
      let resetComposer!: () => void;
      function Composer() {
        const { saveDraft } = useRoomInputDraft(editor, draftKey);
        resetComposer = () => {
          resetEditor(editor);
          saveDraft();
        };
        attachments = useRoomInputAttachments({
          mx,
          userId,
          room,
          roomId,
          draftKey,
          editor,
          fileDropContainerRef,
          isMarkdown: false,
          createUploadItems: async () => [],
        });
        sessions = useRoomInputSendSessionController({
          mx,
          room,
          roomId,
          threadId,
          editor,
          attachments: attachments.access,
          clearReplyDraft: () => undefined,
          sendTypingStatus: () => undefined,
          buildUploadMessageContent: async (_item, mxc) => ({ body: 'slow.txt', url: mxc }),
        });
        return null;
      }
      function FullThread() {
        const draft = useAppThreadDraft(mx, room, threadId, true)!;
        return (
          <ConversationViewContext.Provider value="full">
            <ConversationDraftViewContext.Provider value={{ ...draft, composerWork }}>
              <Composer />
            </ConversationDraftViewContext.Provider>
          </ConversationViewContext.Provider>
        );
      }
      const view = render(
        <Provider store={store}>
          <FullThread />
        </Provider>
      );
      const { access } = attachments;
      const journalId = 'full-thread-waiting-upload';
      const speech = makeMockSession('recording', journalId);
      await act(async () => {
        access.append(roomId, [item]);
        store.set(upload, { promise: delivery.promise });
        handoffComposerDictationSend({
          ...makeStartInput({
            store,
            mx,
            room,
            ownerKey,
            draftKey,
            attachments: access,
            sessions,
            session: speech.session,
          }),
          composerContext: { roomId, threadId },
          editor,
          room,
          roomId,
          threadId,
          threadingEnabled: true,
          commands: {},
          takeRootModelDraft: () => undefined,
          createVoiceUploadItems: defaultCreateVoiceUploadItems(),
          uploadItem: async () => (await delivery.promise).content_uri,
          clearReplyDraft: () => undefined,
          resetComposer,
          stopTyping: () => undefined,
          prepareAttachmentsForSend: attachments.prepareForSend,
        });
        speech.resolveFinish({ status: 'completed', text: 'Wait for my file', journalId });
      });
      expect(store.get(oldDraft)).toEqual([]);
      expect(store.get(detachedDictationSendsAtom).size).toBe(0);
      expect(store.get(pendingUploadSendsAtom).size).toBe(0);
      expect(store.get(upload).status).toBe(UploadStatus.Loading);
      expect(sessions.hasActiveSendSession(item.file)).toBe(true);
      if (captionSent) {
        await act(async () => store.set(upload, { error: new Error('Upload needs a retry') }));
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
          roomId,
          expect.objectContaining({ body: expect.stringContaining('Wait for my file') }),
          'txn'
        );
      } else {
        await act(async () => {
          await sessions.startSendSession({
            textContent: { msgtype: 'm.text', body: 'Follow-up' },
          });
        });
        expect(sendMessage).not.toHaveBeenCalled();
      }
      const newer = makeDoc('Newer work');
      await act(async () => store.set(oldDraft, newer));
      view.unmount(); // Back leaves the upload and its send alive.
      expect(sessions.hasActiveSendSession(item.file)).toBe(true);
      expect(cancelUpload).not.toHaveBeenCalled();
      expect(unwatch).not.toHaveBeenCalled();

      const forget = () => forgetComposerStateOfSession(store);
      const deactivate = () => markClientDeactivated(mx);
      await act(async () => (exit === 'forget' ? forget() : deactivate()));
      if (!captionSent) expect(cancelUpload).toHaveBeenCalledExactlyOnceWith(delivery.promise);
      if (captionSending) {
        expect(sessions.hasActiveSendSession()).toBe(true);
        expect(mocks.releaseCapture).not.toHaveBeenCalled();
        expect(mocks.deleteCapture).not.toHaveBeenCalled();
        await act(async () => captionDelivery.resolve({ event_id: '$sent' }));
      }
      expect(sessions.hasActiveSendSession()).toBe(false);
      expect(access.snapshot(roomId).staged.some((item) => isAttachmentClaimed(item))).toBe(false);
      expect(unwatch).toHaveBeenCalledOnce();
      const journalEnd = captionSent ? mocks.deleteCapture : mocks.releaseCapture;
      expect(journalEnd).toHaveBeenCalledExactlyOnceWith(journalId);

      await act(async () => {
        if (exit === 'logout') {
          // The real logout deactivates first, then removes the session and clears its UI data.
          removeSession(createSessionId(aliceLogin.baseUrl, userId));
          clearRoomInputDrafts(userId);
        }
        if (exit === 'forget') deactivate();
        else forget();
        delivery.resolve({ content_uri: 'mxc://example.org/late' });
      });
      expect(cancelUpload).toHaveBeenCalledTimes(captionSent ? 0 : 1);
      expect(unwatch).toHaveBeenCalledOnce();
      expect(journalEnd).toHaveBeenCalledOnce();
      expect(captionSent ? mocks.releaseCapture : mocks.deleteCapture).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledTimes(captionSent ? 1 : 0);
      const expectedDraft = exit === 'logout' ? [] : captionSent ? newer : [...newer, ...typed];
      expect(createStore().get(roomIdToMsgDraftAtomFamily(draftKey))).toEqual(expectedDraft);
    }
  );

  it.each([false, true])(
    'never sends a companion that was still compressing at capture (adopted: %s)',
    async (adopted) => {
      const store = createStore();
      const room = makeRoom('!video-room:example.org', 'Video Room', true);
      const rawVideo = new File(['raw'], 'clip.mov', { type: 'video/quicktime' });
      const readyShot = new File(['enc'], 'shot.png', { type: 'application/octet-stream' });
      const placeholder: TUploadItem = {
        file: rawVideo,
        originalFile: rawVideo,
        encInfo: undefined,
        metadata: { markedAsSpoiler: false },
        compression: {
          status: 'compressing',
          progressAtom: atom(0.4),
          cancel: vi.fn(),
          useOriginal: vi.fn(),
        },
      };
      const readyItem: TUploadItem = {
        file: readyShot,
        originalFile: new File(['img'], 'shot.png', { type: 'image/png' }),
        encInfo: { v: 'v2' } as never,
        metadata: { markedAsSpoiler: false },
      };
      const staged: TUploadItem[] = [placeholder, readyItem];
      const { access: attachments, getEnrolled, replace } = makeAttachmentAccess(staged, store);

      const uploadItem = vi.fn(async () => 'mxc://example.org/shot');
      const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
        async (options) => options?.batch?.settle()
      );
      const editor = withInlineElements(createEditor());
      editor.children = makeDoc();
      const s = makeMockSession();

      const input = makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: getRoomInputDraftKey('@alice:example.org', room.roomId),
        attachments,
        sessions: { startSendSession, restoreText: vi.fn() },
      });
      if (adopted && attachments.board)
        store.set(attachments.board, {
          type: 'ADOPT',
          key: input.draftKey,
          items: [placeholder, readyItem],
          caption: true,
        });
      handoffComposerDictationSend({
        ...input,
        recovery: adopted
          ? {
              adopted: true,
              store,
              mx: input.mx,
              key: input.draftKey,
              owner: undefined,
              reply: undefined,
              roomId: room.roomId,
              sameAccount: () => true,
              mayRecover: () => true,
            }
          : undefined,
        editor,
        room,
        roomId: room.roomId,
        threadingEnabled: true,
        commands: {},
        mindroomCommands: [],
        takeRootModelDraft: () => undefined,
        createVoiceUploadItems: defaultCreateVoiceUploadItems(),
        uploadItem,
        clearReplyDraft: vi.fn(),
        resetComposer: vi.fn(),
        stopTyping: vi.fn(),
      });

      expect(getEnrolled()).toEqual(adopted ? [placeholder, readyItem] : [readyItem]);
      expect(uploadItem).toHaveBeenCalledTimes(1);
      expect(uploadItem).toHaveBeenCalledWith(readyItem);

      const compressed = makeFileItem('clip.mp4');
      await act(async () => {
        replace(placeholder, compressed);
        s.resolveFinish({ status: 'completed', text: 'Check the attachment' });
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(startSendSession).toHaveBeenCalledTimes(1));
      expect(startSendSession.mock.calls[0]?.[0]?.batch?.sendItems).toEqual([readyItem]);
      expect(startSendSession.mock.calls[0]?.[0]?.batch?.items).toEqual(
        adopted ? [compressed, readyItem] : [readyItem]
      );
    }
  );

  it('sends failed detached dictation as voice with companion text, missingAudioPartialText, attachment, rootModel, and midTurnMode, settling journal on composer handoff', async () => {
    const store = createStore();
    const room = makeRoom('!voice:example.org', 'Voice Room');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const companionItem = makeFileItem('photo.png', 'image/png', 'img');
    const { access } = makeAttachmentAccess([companionItem]);
    const { voiceFile, voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture({
      duration: 3_200,
      bar: 400,
      missingAudioPartialText: 'Earlier pruned words.',
    });
    const s = makeMockSession('recording', 'j-voice-send', voiceAudio);
    const editor = withInlineElements(createEditor());
    editor.children = makeDoc('Prefix:');
    Transforms.select(editor, { path: [0, 0], offset: 7 });

    const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
    const uploadItem = vi.fn(async (item: TUploadItem) => {
      store.set(roomUploadAtomFamily(item.file), { mxc: `mxc://example.org/${item.file.name}` });
      return `mxc://example.org/${item.file.name}`;
    });
    const sendGate = deferred<void>();
    let capturedOpts: StartRoomInputSendSessionOptions | undefined;
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      capturedOpts = opts;
      await sendGate.promise;
    });

    const entry = handoffComposerDictationSend({
      ...makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: key,
        attachments: access,
        midTurnMode: 'steer',
        explicitMidTurnMode: true,
        sessions: { startSendSession, restoreText: vi.fn() },
        createVoiceUploadItems,
        uploadItem,
      }),
      editor,
      room,
      roomId: room.roomId,
      threadingEnabled: true,
      commands: {},
      mindroomCommands: [],
      takeRootModelDraft: () => rootModel,
      createVoiceUploadItems,
      uploadItem,
      clearReplyDraft: vi.fn(),
      resetComposer: vi.fn(),
      stopTyping: vi.fn(),
    });

    // Transcription fails -> detached entry waits in failed state with journal intact.
    await failFinish(s, 'STT offline', 1);
    expect(getDetached(store, key)?.status).toBe('failed');
    expect(mocks.deleteCapture).not.toHaveBeenCalled();

    // Trigger Send as voice -> transitions to sending, prepares/uploads voice, calls startSendSession.
    getDetached(store, key)!.sendAsVoice();
    expect(getDetached(store, key)?.status).toBe('sending');

    await vi.waitFor(() => expect(startSendSession).toHaveBeenCalledTimes(1));
    expect(createVoiceUploadItems).toHaveBeenCalledWith(
      voiceFile,
      3_200,
      voiceAudio.waveform,
      room
    );
    expect(access.append).toHaveBeenCalledWith(room.roomId, [voiceItem], undefined);
    expect(capturedOpts?.completeWithinCall).toBe(false);
    expect(capturedOpts?.midTurnMode).toBe('steer');
    expect(capturedOpts?.explicitMidTurnMode).toBe(true);
    expect(capturedOpts?.rootModel).toEqual(rootModel);
    expect(capturedOpts?.textContent).toMatchObject({
      body: 'Prefix: Earlier pruned words.',
      [MID_TURN_MODE_KEY]: 'steer',
    });
    expect(capturedOpts?.capturedDraft?.fragment).toEqual(makeDoc('Prefix: Earlier pruned words.'));
    expect(capturedOpts?.context?.roomId).toBe(room.roomId);
    expect(capturedOpts?.batch?.items).toEqual([companionItem, voiceItem]);

    // Normal room settles the dictation journal immediately on composer handoff (matching Attach as voice),
    // clears live session & detached entry, and leaves upload atom ownership with the composer board.
    expect(s.session.completeVoiceFallback).toHaveBeenCalledTimes(1);
    expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false);
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-voice-send');
    expect(mocks.deleteCapture).toHaveBeenCalledTimes(1);
    expect(capturedOpts?.onUploadSent).toBeUndefined();
    expect(store.get(roomUploadAtomFamily(voiceItem.file)).status).toBe(UploadStatus.Success);

    sendGate.resolve();
    await act(async () => {
      await Promise.resolve();
    });
    expect(entry.ownerKey).toBe(key);
  });

  it.each(['uploaded', 'rejected'] as const)(
    'discards a pending voice upload that later is %s',
    async (outcome) => {
      const store = createStore();
      const { voiceAudio, voiceFile, createVoiceUploadItems } = makeVoiceFixture();
      const send = makeMockSession('recording', undefined, voiceAudio);
      const gate = deferred<typeof outcome>();
      const uploadItem = vi.fn(async () => {
        if ((await gate.promise) === 'rejected') throw new Error('Sample upload failure');
        return 'mxc://example.org/sample';
      });
      const input = makeStartInput({
        store,
        session: send.session,
        createVoiceUploadItems,
        uploadItem,
      });
      startDetachedDictationSend(input);
      await failFinish(send);
      getDetached(store, input.ownerKey)!.sendAsVoice();
      await vi.waitFor(() => expect(uploadItem).toHaveBeenCalledOnce());
      const uploadAtom = roomUploadAtomFamily(voiceFile);

      const entry = getDetached(store, input.ownerKey)!;
      expect(entry.status).toBe('sending');
      const discarded = entry.discard();
      expect(getDetached(store, input.ownerKey)).toBeUndefined();
      await discarded;
      gate.resolve(outcome);
      await vi.waitFor(() => expect(roomUploadAtomFamily(voiceFile)).not.toBe(uploadAtom));
      expect(input.sessions.startSendSession).not.toHaveBeenCalled();
      expect(send.session.reset).not.toHaveBeenCalled();
      expect(getDetached(store, input.ownerKey)).toBeUndefined();
      expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    }
  );

  it('keeps detached entry failed with error message and intact journal if voice prep, upload, or send fails, then succeeds on retry', async () => {
    const store = createStore();
    const room = makeRoom('!retry-voice:example.org', 'Retry Room');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const companionItem = makeFileItem('notes.txt', 'text/plain', 'doc');
    const { access } = makeAttachmentAccess([companionItem]);
    store.set(roomUploadAtomFamily(companionItem.file), { mxc: 'mxc://example.org/notes' });

    const { voiceAudio, voiceItem } = makeVoiceFixture({ duration: 2_000 });
    const s = makeMockSession('recording', 'j-voice-retry', voiceAudio);
    const onSendingChange = vi.fn();

    let prepAttempt = 0;
    const createVoiceUploadItems = vi.fn(async () => {
      prepAttempt += 1;
      if (prepAttempt === 1) throw new Error('E2EE encryption failed');
      return [voiceItem];
    });
    let uploadAttempt = 0;
    const uploadItem = vi.fn(async (item: TUploadItem) => {
      if (item.file === voiceItem.file && (uploadAttempt += 1) === 1) {
        throw new Error('Media upload 502');
      }
      store.set(roomUploadAtomFamily(item.file), { mxc: `mxc://example.org/${item.file.name}` });
      return `mxc://example.org/${item.file.name}`;
    });
    let sendAttempt = 0;
    const handoff = deferred<void>();
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      sendAttempt += 1;
      if (sendAttempt === 1) {
        await handoff.promise;
        // Simulate real useRoomInputSendSessionController clearing enrollments on failFast error.
        opts?.batch?.settle();
        throw new Error('Homeserver 500');
      }
      opts?.onUploadSent?.(voiceItem);
    });

    const replyDraft: IReplyDraft = {
      eventId: '$reply-target',
      userId: '@bob:example.org',
      body: 'Original message',
      formattedBody: undefined,
      relation: undefined,
    };
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: key,
        sendContext: {
          roomId: room.roomId,
          room,
          threadId: undefined,
          replyDraft,
          threadingEnabled: true,
          signalBridgedRoom: false,
        },
        stagedSnapshot: [companionItem],
        attachments: access,
        ask: { ...HOME_ASK, onSendingChange },
        sessions: { startSendSession, restoreText: vi.fn() },
        createVoiceUploadItems,
        uploadItem,
      })
    );
    await failFinish(s, 'STT failed');

    // 1. Voice prep, 2. upload, and 3. pre-send Matrix failures keep entry failed and journal intact.
    for (const expectedError of ['E2EE encryption failed', 'Media upload 502', 'Homeserver 500']) {
      getDetached(store, key)!.sendAsVoice();
      if (expectedError === 'Homeserver 500') {
        await vi.waitFor(() => expect(startSendSession).toHaveBeenCalledOnce());
        const committed = getDetached(store, key)!;
        expect(committed).toMatchObject({ status: 'sending', canCancel: false });
        await committed.discard();
        expect(getDetached(store, key)).toBe(committed);
        expect(s.session.discard).not.toHaveBeenCalled();
        handoff.resolve();
      }
      await expectFailed(store, key, expectedError);
      expect(getDetached(store, key)?.canCancel).toBe(true);
      expect(mocks.deleteCapture).not.toHaveBeenCalled();
      expect(s.session.completeVoiceFallback).not.toHaveBeenCalled();
      expect(onSendingChange).not.toHaveBeenCalledWith(false);
    }

    // 4. Retry succeeds -> sends both companion + voice, deletes journal, clears entry, ends ask sending.
    getDetached(store, key)!.sendAsVoice();
    await vi.waitFor(() => expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false));
    expect(startSendSession.mock.calls[1]?.[0]?.batch?.items).toEqual([companionItem, voiceItem]);
    expect(startSendSession.mock.calls[1]?.[0]?.context?.replyDraft).toEqual(replyDraft);
    expect(s.session.completeVoiceFallback).toHaveBeenCalledTimes(1);
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-voice-retry');
    expect(onSendingChange).toHaveBeenCalledWith(false);
  });

  it('settles journal and restores companion text if trailing caption fails after voice was sent, and releases journal on account switch', async () => {
    const store = createStore();
    const room = makeRoom('!post-voice:example.org', 'Post Voice');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const { voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture({
      duration: 1_200,
      bar: 250,
    });

    // The send controller restores the handed-off caption before propagating a text rejection.
    const s1 = makeMockSession('recording', 'j-trailing-text-fail', voiceAudio);
    const restoreText = vi.fn();
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      opts?.onUploadSent?.(voiceItem);
      const caption = takeSendDraftSnapshot(opts?.capturedDraft);
      restoreText(opts?.composerContext, caption);
      opts?.onTextConsumed?.(caption);
      throw new Error('Trailing caption failed');
    });
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s1.session,
        ownerKey: key,
        docSnapshot: makeDoc('Keep this companion note'),
        ask: HOME_ASK,
        sessions: { startSendSession, restoreText },
        createVoiceUploadItems,
        uploadItem: vi.fn(async () => 'mxc://example.org/voice'),
      })
    );
    await failFinish(s1, 'STT failed');
    getDetached(store, key)!.sendAsVoice();
    await vi.waitFor(() => expect(restoreText).toHaveBeenCalledTimes(1));
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-trailing-text-fail');
    expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false);
    expect(restoreText).toHaveBeenCalledWith(
      { roomId: room.roomId, threadId: undefined },
      makeDoc('Keep this companion note')
    );

    // Part B: account switch mid-upload aborts sendAsVoice, resets session without deleting journal, and restores draft.
    mocks.deleteCapture.mockClear();
    const s2 = makeMockSession('recording', 'j-switch-mid-voice', voiceAudio);
    const uploadGate = deferred<string>();
    const startSend2 = vi.fn(async () => undefined);
    const switchKey = `${key}:switch`;
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s2.session,
        ownerKey: switchKey,
        draftKey: switchKey,
        docSnapshot: makeDoc('Saved before switch'),
        sessions: { startSendSession: startSend2, restoreText: vi.fn() },
        createVoiceUploadItems,
        uploadItem: vi.fn(() => uploadGate.promise),
      })
    );
    await failFinish(s2, 'STT failed');
    getDetached(store, switchKey)!.sendAsVoice();
    await vi.waitFor(() => expect(s2.session.buildVoiceAudio).toHaveBeenCalledTimes(1));

    // Switch accounts while upload is pending.
    forgetComposerStateOfSession(store);
    uploadGate.resolve('mxc://example.org/late');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(startSend2).not.toHaveBeenCalled();
    expect(s2.session.reset).toHaveBeenCalled();
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'account switch'])(
    'keeps the All Threads destination pinned until a deferred voice caption settles (%s)',
    async (outcome) => {
      const store = createStore();
      const room = makeRoom('!design:example.org', 'Design');
      const ownerKey = getSpaceThreadsDraftKey('@alice:example.org', ALL_THREADS_SCOPE_KEY);
      const destination = spaceThreadsDestinationAtomFamily(ownerKey);
      const draft = roomIdToMsgDraftAtomFamily(ownerKey);
      const caption = makeDoc('Review notes');
      const captionGate = deferred<void>();
      const { voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture();
      const journalId = 'journal-all-threads-voice-caption';
      const send = makeMockSession('recording', journalId, voiceAudio);
      // The mounted editor does not flush the controller's restored text to the draft atom immediately.
      const restoreText = vi.fn();
      const startSendSession = vi.fn(async (options?: StartRoomInputSendSessionOptions) => {
        options?.onUploadSent?.(voiceItem);
        await captionGate.promise;
        const restored = takeSendDraftSnapshot(options?.capturedDraft);
        if (outcome === 'failure') restoreText(restored);
        options?.onTextConsumed?.(outcome === 'failure' ? restored : undefined);
      });
      const unregister = registerMountedDictationOwner(store, ownerKey, {
        insertDictatedText: vi.fn(),
        restoreText,
        restoreReplyDraft: vi.fn(),
        onCommandProblem: vi.fn(),
        onNoSpeech: vi.fn(),
      });

      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          ownerKey,
          session: send.session,
          docSnapshot: caption,
          deferredDraft: true,
          prepareAttachmentsForSend: async (_room, items) => items,
          sessions: { startSendSession, restoreText: vi.fn() },
          createVoiceUploadItems,
          uploadItem: async () => 'mxc://example.org/voice',
        })
      );
      await failFinish(send);
      getDetached(store, ownerKey)!.sendAsVoice();
      await vi.waitFor(() => expect(mocks.deleteCapture).toHaveBeenCalledWith(journalId));
      expect(send.session.completeVoiceFallback).toHaveBeenCalledTimes(1);
      expect(getDetached(store, ownerKey)).toMatchObject({
        roomId: room.roomId,
        status: 'sending',
      });
      expect(store.get(draft)).toEqual([]);
      expect(store.get(destination)).toBeUndefined();

      if (outcome === 'account switch') {
        forgetComposerStateOfSession(store);
        expect(getDetached(store, ownerKey)).toBeUndefined();
        expect(send.session.reset).toHaveBeenCalledTimes(1);
      } else if (outcome === 'success') {
        // If an empty draft has a saved destination, release it once the caption succeeds.
        store.set(destination, room.roomId);
      }
      await act(async () => captionGate.resolve());

      expect(getDetached(store, ownerKey)).toBeUndefined();
      expect(store.get(draft)).toEqual([]);
      expect(mocks.deleteCapture).toHaveBeenCalledTimes(1);
      expect(mocks.releaseCapture).not.toHaveBeenCalled();
      if (outcome === 'failure') {
        expect(restoreText).toHaveBeenCalledExactlyOnceWith(caption);
        expect(store.get(destination)).toBe(room.roomId);
      } else {
        expect(restoreText).not.toHaveBeenCalled();
        expect(store.get(destination)).toBeUndefined();
      }
      unregister();
    }
  );

  it('keeps entry failed and journal intact when startSendSession resolves without sending voiceItem', async () => {
    const store = createStore();
    const room = makeRoom('!noop-send:example.org', 'Noop Send');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const companionItem = makeFileItem('a.txt', 'text/plain', 'a');
    const { access } = makeAttachmentAccess([companionItem]);
    store.set(roomUploadAtomFamily(companionItem.file), { mxc: 'mxc://example.org/a' });

    const { voiceAudio, createVoiceUploadItems } = makeVoiceFixture({
      name: 'voice.wav',
      bar: 200,
    });
    const s = makeMockSession('recording', 'j-zero-send', voiceAudio);
    const onSendingChange = vi.fn();
    // Resolves early without ever invoking onUploadSent(voiceItem.file).
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      opts?.batch?.settle();
    });

    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: key,
        stagedSnapshot: [companionItem],
        attachments: access,
        ask: { ...HOME_ASK, onSendingChange },
        sessions: { startSendSession, restoreText: vi.fn() },
        createVoiceUploadItems,
        uploadItem: vi.fn(async () => 'mxc://example.org/voice'),
      })
    );
    await failFinish(s);

    getDetached(store, key)!.sendAsVoice();
    await expectFailed(store, key, 'Could not send voice message.');
    expect(s.session.completeVoiceFallback).not.toHaveBeenCalled();
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
    expect(onSendingChange).not.toHaveBeenCalledWith(false);
  });

  it.each([
    {
      label: 'unknown',
      doc: '/typo secret-arg',
      threadId: '$unknown',
      journalId: 'j-cmd-unknown',
      expectedError: expect.stringContaining('/typo'),
    },
    {
      label: 'acting',
      doc: '/invite @bob:example.org',
      threadId: '$acting',
      journalId: 'j-cmd-acting',
      expectedError:
        'Slash commands cannot be sent with a voice message. Discard to edit the draft.',
    },
  ])(
    'refuses to upload or send via Send as voice when snapshotted draft starts with an $label slash command',
    async ({ doc, threadId, journalId, expectedError }) => {
      const store = createStore();
      const room = makeRoom('!cmd-voice:example.org', 'Command Room');
      const key = getRoomInputDraftKey('@alice:example.org', room.roomId, threadId);
      const { voiceAudio } = makeVoiceFixture({ name: 'voice.wav', bar: 200 });
      const commandsSnapshot: Record<string, SlashCommand> = {
        invite: {
          name: 'invite',
          description: 'Invite a user',
          source: 'app',
          run: vi.fn(async () => undefined),
        },
      };
      const onCommandProblem = vi.fn();
      const restoreText = vi.fn();
      const unregister = registerMountedDictationOwner(store, key, {
        insertDictatedText: vi.fn(),
        restoreText,
        restoreReplyDraft: vi.fn(),
        onCommandProblem,
        onNoSpeech: vi.fn(),
      });
      const companionItem = makeFileItem('x.txt');
      const { access, getEnrolled } = makeAttachmentAccess([companionItem]);
      const s = makeMockSession('recording', journalId, voiceAudio);
      const createVoiceUploadItems = vi.fn(async () => []);
      const uploadItem = vi.fn(async () => 'mxc://never');
      const startSendSession = vi.fn(async () => undefined);

      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: s.session,
          ownerKey: key,
          docSnapshot: makeDoc(doc),
          stagedSnapshot: [companionItem],
          commandsSnapshot,
          attachments: access,
          sessions: { startSendSession, restoreText: vi.fn() },
          createVoiceUploadItems,
          uploadItem,
        })
      );
      await failFinish(s);

      getDetached(store, key)!.sendAsVoice();
      await expectFailed(store, key, expectedError);
      expect(onCommandProblem).not.toHaveBeenCalled();
      expect(restoreText).not.toHaveBeenCalled();
      expect(createVoiceUploadItems).not.toHaveBeenCalled();
      expect(uploadItem).not.toHaveBeenCalled();
      expect(startSendSession).not.toHaveBeenCalled();
      expect(mocks.deleteCapture).not.toHaveBeenCalled();
      expect(s.session.completeVoiceFallback).not.toHaveBeenCalled();
      expect(getEnrolled()).toEqual([companionItem]);
      await getDetached(store, key)!.discard();
      expect(restoreText).toHaveBeenCalledWith(makeDoc(doc));
      unregister();
    }
  );

  it('preserves thread-root continuity via real useRoomInputSendSessionController when normal-room Send as voice fails after companion root sends', async () => {
    const roomId = '!thread-voice:example.org';
    const sentPayloads: Array<Record<string, unknown>> = [];
    let voiceAttempts = 0;
    const sendMessage = vi.fn(
      async (_r: string, content: Record<string, unknown>, _txnId: string) => {
        if (content.body === 'voice-message.wav') {
          if ((voiceAttempts += 1) === 1) throw new Error('Temporary 503');
          sentPayloads.push(content);
          return { event_id: '$ev-voice' };
        }
        sentPayloads.push(content);
        return { event_id: '$ev-photo' };
      }
    );
    const photoItem = makeFileItem('photo.png', 'image/png', 'jpg');
    const { voiceFile, voiceAudio, createVoiceUploadItems } = makeVoiceFixture({ duration: 2_100 });
    const { store, room, mx, access, view, getController, getStaged } =
      renderRealSendControllerHarness({
        roomId,
        roomName: 'Threaded Room',
        initialStaged: [photoItem],
        sendMessage,
        buildUploadMessageContent: async (item, mxc) => ({
          msgtype: item.metadata.voiceMessage ? 'm.audio' : 'm.image',
          body: item.file.name,
          url: mxc,
        }),
      });
    store.set(roomUploadAtomFamily(photoItem.file), { mxc: 'mxc://example.org/photo' });

    const key = getRoomInputDraftKey('@alice:example.org', roomId);
    const s = makeMockSession('recording', 'j-thread-voice', voiceAudio);
    startDetachedDictationSend(
      makeStartInput({
        store,
        mx,
        room,
        session: s.session,
        ownerKey: key,
        stagedSnapshot: [photoItem],
        attachments: access,
        sessions: {
          startSendSession: getController().startSendSession,
          restoreText: getController().restoreText,
        },
        createVoiceUploadItems,
        uploadItem: vi.fn(async (item: TUploadItem) => {
          store.set(roomUploadAtomFamily(item.file), {
            mxc: `mxc://example.org/${item.file.name}`,
          });
          return `mxc://example.org/${item.file.name}`;
        }),
      })
    );
    await failFinish(s);

    // Click Send as voice: photo sends as thread root ($ev-photo), voice fails attempt 1 and stays on board.
    getDetached(store, key)!.sendAsVoice();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.body).toBe('photo.png');
    expect(sentPayloads[0]?.['m.relates_to']).toBeUndefined();
    expect(getStaged().map((item) => item.file)).toEqual([voiceFile]);
    expect(store.get(roomUploadAtomFamily(voiceFile)).status).toBe(UploadStatus.Success);
    // Journal is already settled at composer handoff (matching Attach as voice), before sendMessage finishes.
    expect(s.session.completeVoiceFallback).toHaveBeenCalledTimes(1);
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-thread-voice');
    expect(mocks.deleteCapture).toHaveBeenCalledTimes(1);

    // Retry from composer sends voiceItem INSIDE photo's thread without resending photo.
    await act(async () => {
      await getController().startSendSession();
    });
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]?.body).toBe('voice-message.wav');
    expect(sentPayloads[1]?.['m.relates_to']).toMatchObject({
      rel_type: 'm.thread',
      event_id: '$ev-photo',
    });
    expect(getStaged()).toEqual([]);
    expect(mocks.deleteCapture).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('keeps normal-room journal intact on pre-handoff upload failure, then settles on handoff so removing a failed card or leaving never leaves a ghost journal', async () => {
    const roomId = '!normal-handoff-settle:example.org';
    const sendMessage = vi.fn(async () => {
      throw new Error('Matrix send 503');
    });
    const { voiceFile, voiceAudio, createVoiceUploadItems } = makeVoiceFixture({
      duration: 1_800,
      bar: 280,
    });
    const { store, room, mx, access, view, mountHost, getController, getStaged } =
      renderRealSendControllerHarness({
        roomId,
        roomName: 'Normal Settle Room',
        sendMessage,
      });

    const key = getRoomInputDraftKey('@alice:example.org', roomId);
    const s = makeMockSession('recording', 'j-normal-settle', voiceAudio);
    let uploadAttempt = 0;
    const uploadItem = vi.fn(async (item: TUploadItem) => {
      if ((uploadAttempt += 1) === 1) throw new Error('Upload 502');
      store.set(roomUploadAtomFamily(item.file), { mxc: `mxc://example.org/${item.file.name}` });
      return `mxc://example.org/${item.file.name}`;
    });

    startDetachedDictationSend(
      makeStartInput({
        store,
        mx,
        room,
        session: s.session,
        ownerKey: key,
        attachments: access,
        sessions: {
          startSendSession: getController().startSendSession,
          restoreText: getController().restoreText,
        },
        createVoiceUploadItems,
        uploadItem,
      })
    );
    await failFinish(s);

    // 1. Pre-handoff upload failure -> keeps entry failed and journal 100% intact, does not stage card.
    getDetached(store, key)!.sendAsVoice();
    await expectFailed(store, key, 'Upload 502');
    expect(getStaged()).toEqual([]);
    expect(s.session.completeVoiceFallback).not.toHaveBeenCalled();
    expect(mocks.deleteCapture).not.toHaveBeenCalled();

    // 2. Retry uploads voice and hands off to UploadBoard -> journal is immediately deleted even though mx.sendMessage fails.
    getDetached(store, key)!.sendAsVoice();
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(getStaged().map((item) => item.file)).toEqual([voiceFile]);
    expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false);
    expect(s.session.completeVoiceFallback).toHaveBeenCalledTimes(1);
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-normal-settle');
    expect(mocks.deleteCapture).toHaveBeenCalledTimes(1);
    expect(mocks.releaseCapture).not.toHaveBeenCalledWith('j-normal-settle');

    // 3. Leaving and returning to the room keeps the failed voice card on UploadBoard while the
    // journal is already deleted, and removing the card leaves no undeleted ghost journal.
    view.unmount();
    const returned = mountHost();
    expect(getStaged().map((item) => item.file)).toEqual([voiceFile]);
    await act(async () => {
      access.remove(roomId, [voiceFile]);
      await Promise.resolve();
    });
    expect(getStaged()).toEqual([]);
    returned.unmount();
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-normal-settle');
    expect(mocks.deleteCapture).toHaveBeenCalledTimes(1);
    expect(mocks.releaseCapture).not.toHaveBeenCalledWith('j-normal-settle');
  });

  it('restores dictation and typed text if the client deactivates during voice upload', async () => {
    const { store, room, mx, access, sendMessage, getController } = renderRealSendControllerHarness(
      {
        roomId: '!normal-deactivate:example.org',
        roomName: 'Normal Deactivate Room',
      }
    );
    mx.getUserId = () => '@alice:example.org';
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const typed = makeDoc('Keep the typed caption');
    const { voiceAudio, createVoiceUploadItems } = makeVoiceFixture();
    const speech = makeMockSession('recording', 'j-deactivated-voice-upload', voiceAudio);
    const upload = deferred<string>();
    const uploadItem = vi.fn(() => upload.promise);
    const append = vi.spyOn(access, 'append');
    const controller = getController();
    const startSendSession = vi.fn(controller.startSendSession);
    startDetachedDictationSend(
      makeStartInput({
        store,
        mx,
        room,
        ownerKey: key,
        docSnapshot: typed,
        session: speech.session,
        attachments: access,
        sessions: { startSendSession, restoreText: controller.restoreText },
        createVoiceUploadItems,
        uploadItem,
      })
    );
    await failFinish(speech);
    await act(async () => getDetached(store, key)!.sendAsVoice());
    expect(uploadItem).toHaveBeenCalledOnce();

    await act(async () => {
      markClientDeactivated(mx);
      upload.resolve('mxc://example.org/unsent');
    });

    expect.soft(mocks.deleteCapture).not.toHaveBeenCalled();
    expect(store.get(liveCaptureAtom)).toEqual({ kind: 'dictation', session: speech.session });
    expect(store.get(roomIdToMsgDraftAtomFamily(key))).toEqual(typed);
    expect(getDetached(store, key)).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
    expect(startSendSession).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(speech.session.completeVoiceFallback).not.toHaveBeenCalled();
    expect(speech.session.reset).not.toHaveBeenCalled();
  });

  it('uploads only live encrypted companions and keeps edited metadata', async () => {
    const store = createStore();
    const room = makeRoom('!late-preparation:example.org', 'Late preparation', true);
    const first = makeFileItem('first.txt');
    const withdrawn = makeFileItem('withdrawn.txt');
    const last = makeFileItem('last.txt');
    const items = [first, withdrawn, last];
    const { access, replace } = makeAttachmentAccess(items, store);
    const prepared = items.map((item) => ({
      ...item,
      file: new File(['prepared'], item.file.name),
      encInfo: { v: 'v2' } as TUploadItem['encInfo'],
    }));
    const gate = deferred<void>();
    const prepareAttachmentsForSend = vi.fn(async () => {
      replace(first, prepared[0]!);
      replace(withdrawn, prepared[1]!);
      await gate.promise;
      replace(last, prepared[2]!);
      return prepared;
    });
    const uploadItem = vi.fn(async (_item: TUploadItem) => 'mxc://example.org/file');
    const startSendSession = vi.fn(async (options?: StartRoomInputSendSessionOptions) => {
      options?.batch?.settle();
    });
    const speech = makeMockSession();
    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: speech.session,
        stagedSnapshot: items,
        attachments: access,
        prepareAttachmentsForSend,
        uploadItem,
        sessions: { startSendSession, restoreText: vi.fn() },
      })
    );
    await act(async () => speech.resolveFinish({ status: 'completed', text: 'Send files' }));
    expect(prepareAttachmentsForSend).toHaveBeenCalledOnce();
    const spoiler = { ...prepared[0]!, metadata: { markedAsSpoiler: true } };
    await act(async () => {
      replace(prepared[0]!, spoiler);
      access.remove(room.roomId, [prepared[1]!.file]);
      gate.resolve();
    });
    expect(startSendSession.mock.calls[0]?.[0]?.batch?.items).toEqual([spoiler, prepared[2]]);
    expect(uploadItem.mock.calls).toEqual([[spoiler], [prepared[2]]]);
  });

  it.each(['Home', 'encrypted room'] as const)(
    'blocks repeated Send as voice presses with a failed staged PDF (%s)',
    async (surface) => {
      const store = createStore();
      const home = surface === 'Home';
      const room = makeRoom('!failed-pdf:example.org', 'Failed PDF', !home);
      const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
      const pdfItem = makeFileItem('huge.pdf', 'application/pdf', 'big-pdf');
      const { access, replace } = makeAttachmentAccess([pdfItem]);

      const { voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture({
        name: 'voice.wav',
      });
      const s = makeMockSession('recording', 'j-home-oversized', voiceAudio);
      const prepareAttachmentsForSend = vi.fn<
        NonNullable<StartDetachedDictationSendInput['prepareAttachmentsForSend']>
      >(async () => {
        if (!home) {
          const failed = { ...pdfItem, prepError: new MatrixError({ error: 'Encryption failed' }) };
          replace(pdfItem, failed);
        }
        return [];
      });
      const uploadItem = vi.fn(async () => 'mxc://example.org/voice');
      const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
        opts?.onUploadSent?.(voiceItem);
      });

      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: s.session,
          ownerKey: key,
          stagedSnapshot: [pdfItem],
          attachments: access,
          ask: home ? HOME_ASK : undefined,
          prepareAttachmentsForSend,
          sessions: { startSendSession, restoreText: vi.fn() },
          createVoiceUploadItems,
          uploadItem,
        })
      );
      await failFinish(s);

      // Neither press should prepare the WAV while the failed PDF is still staged.
      for (const attempt of [1, 2]) {
        getDetached(store, key)!.sendAsVoice();
        await expectFailed(store, key, 'Could not upload attachment.');
        expect(prepareAttachmentsForSend).toHaveBeenCalledTimes(home ? attempt : 1);
        expect(createVoiceUploadItems).not.toHaveBeenCalled();
        expect(uploadItem).not.toHaveBeenCalled();
        expect(startSendSession).not.toHaveBeenCalled();
        expect(mocks.deleteCapture).not.toHaveBeenCalled();
      }

      // Once user removes huge.pdf, voice sends once and deletes the journal.
      access.remove(room.roomId, [pdfItem.file]);
      getDetached(store, key)!.sendAsVoice();
      await vi.waitFor(() => expect(startSendSession).toHaveBeenCalledTimes(1));
      expect(createVoiceUploadItems).toHaveBeenCalledTimes(1);
      expect(uploadItem).toHaveBeenCalledTimes(1);
      expect(uploadItem).toHaveBeenCalledWith(voiceItem);
      expect(startSendSession.mock.calls[0]?.[0]?.batch?.items).toEqual([voiceItem]);
      expect(mocks.deleteCapture).toHaveBeenCalledWith('j-home-oversized');
    }
  );

  it.each(['home', 'room'] as const)(
    'reuses a companion-created thread on voice retry but links back to the %s composer',
    async (kind) => {
      const store = createStore();
      const room = makeRoom('!home-partial:example.org', 'Home Partial');
      const userId = '@alice:example.org';
      const key =
        kind === 'home' ? getHomeAskDraftKey(userId) : getRoomInputDraftKey(userId, room.roomId);
      const photoItem = makeFileItem('photo.png', 'image/png', 'img');
      const { access } = makeAttachmentAccess([photoItem]);

      const { voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture({
        name: 'voice.wav',
        duration: 1_900,
        bar: 320,
      });
      const s = makeMockSession('recording', 'j-home-partial', voiceAudio);
      const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
      const onSendingChange = vi.fn();
      const onLocalEcho = vi.fn();

      const attempted: TUploadItem[][] = [];
      const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
        attempted.push(opts?.batch?.items ?? []);
        if (attempted.length === 1) {
          // Even if a local echo (~room:txn) fires first, createdThreadId must record ONLY the
          // real server rootEventId from onUploadSent.
          opts?.onLocalEchoCreated?.('~home-partial:txn-1', room);
          opts?.batch?.replace(photoItem.file);
          opts?.onUploadSent?.(photoItem, '$root-home-photo');
          throw new Error('Voice send 503');
        }
        opts?.onUploadSent?.(voiceItem, '$root-home-photo');
      });

      startDetachedDictationSend(
        makeStartInput({
          store,
          room,
          session: s.session,
          ownerKey: key,
          stagedSnapshot: [photoItem],
          rootModel,
          attachments: access,
          ask: kind === 'home' ? { ...HOME_ASK, onLocalEcho, onSendingChange } : undefined,
          deferredDraft: true,
          prepareAttachmentsForSend: vi.fn(async (_r, items) => items),
          sessions: { startSendSession, restoreText: vi.fn() },
          createVoiceUploadItems,
          uploadItem: vi.fn(async () => 'mxc://example.org/upload'),
        })
      );
      await failFinish(s);

      // Attempt 1: photo sends & creates thread $root-home-photo, voice fails -> stays failed, journal intact.
      getDetached(store, key)!.sendAsVoice();
      await expectFailed(store, key, 'Voice send 503');
      expect(attempted[0]).toEqual([photoItem, voiceItem]);
      expect(startSendSession.mock.calls[0]?.[0]?.context?.threadId).toBeUndefined();
      expect(startSendSession.mock.calls[0]?.[0]?.rootModel).toEqual(rootModel);
      expect(mocks.deleteCapture).not.toHaveBeenCalled();
      expect(store.get(detachedDictationErrorAtom)?.target).toEqual(
        kind === 'home' ? { kind } : { kind, roomId: room.roomId }
      );

      // Attempt 2: skips already-sent photo, sends ONLY voiceItem inside $root-home-photo with rootModel: null.
      getDetached(store, key)!.sendAsVoice();
      await vi.waitFor(() => expect(store.get(detachedDictationSendsAtom).has(key)).toBe(false));
      if (kind === 'home') {
        expect(onLocalEcho).toHaveBeenCalledWith('~home-partial:txn-1', room);
        expect(onSendingChange).toHaveBeenCalledWith(false);
      }
      expect(startSendSession.mock.calls[1]?.[0]?.batch?.items).toEqual([voiceItem]);
      expect(startSendSession.mock.calls[1]?.[0]?.context?.threadId).toBe('$root-home-photo');
      expect(startSendSession.mock.calls[1]?.[0]?.rootModel).toBeNull();
      expect(mocks.deleteCapture).toHaveBeenCalledWith('j-home-partial');
    }
  );

  it('passes an empty fallback on Home to prevent live draft duplication and maps internal busy controller errors cleanly', async () => {
    const store = createStore();
    const room = makeRoom('!busy-voice:example.org', 'Busy Room');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const { voiceAudio, createVoiceUploadItems } = makeVoiceFixture({
      name: 'voice.wav',
      duration: 1_800,
      bar: 350,
    });
    const s = makeMockSession('recording', 'j-busy-voice', voiceAudio);

    let capturedOpts: StartRoomInputSendSessionOptions | undefined;
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      capturedOpts = opts;
      throw new Error(LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR);
    });

    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: key,
        docSnapshot: makeDoc('Companion text'),
        ask: HOME_ASK,
        sessions: { startSendSession, restoreText: vi.fn() },
        createVoiceUploadItems,
        uploadItem: vi.fn(async () => 'mxc://example.org/voice'),
      })
    );
    await failFinish(s);

    getDetached(store, key)!.sendAsVoice();
    await expectFailed(store, key, 'Could not send voice message.');
    expect(capturedOpts?.capturedDraft?.fragment).toEqual([]);
    expect(mocks.deleteCapture).not.toHaveBeenCalled();
    expect(s.session.completeVoiceFallback).not.toHaveBeenCalled();
  });

  it('omits a Home companion withdrawn while the voice WAV is uploading instead of re-enrolling and sending it', async () => {
    const store = createStore();
    const room = makeRoom('!home-withdrawn:example.org', 'Home Withdrawn');
    const key = getRoomInputDraftKey('@alice:example.org', room.roomId);
    const withdrawnItem = makeFileItem('withdrawn.pdf', 'application/pdf', 'pdf');
    const { access } = makeAttachmentAccess([withdrawnItem]);
    const { voiceFile, voiceAudio, voiceItem, createVoiceUploadItems } = makeVoiceFixture({
      name: 'voice.wav',
    });
    const s = makeMockSession('recording', 'j-home-withdrawn', voiceAudio);

    const voiceGate = deferred<void>();
    const uploadItem = vi.fn(async (item: TUploadItem) => {
      if (item.file === voiceFile) await voiceGate.promise;
      store.set(roomUploadAtomFamily(item.file), { mxc: `mxc://example.org/${item.file.name}` });
      return `mxc://example.org/${item.file.name}`;
    });
    const startSendSession = vi.fn(async (opts?: StartRoomInputSendSessionOptions) => {
      opts?.onUploadSent?.(voiceItem, '$ev-voice-only');
    });

    startDetachedDictationSend(
      makeStartInput({
        store,
        room,
        session: s.session,
        ownerKey: key,
        stagedSnapshot: [withdrawnItem],
        attachments: access,
        ask: HOME_ASK,
        sessions: { startSendSession, restoreText: vi.fn() },
        prepareAttachmentsForSend: vi.fn(async (_target, items) => items ?? []),
        createVoiceUploadItems,
        uploadItem,
      })
    );
    await failFinish(s);

    getDetached(store, key)!.sendAsVoice();
    await vi.waitFor(() => expect(uploadItem).toHaveBeenCalledWith(voiceItem));

    // User removes withdrawn.pdf from the Home board while voice.wav is uploading.
    access.remove(room.roomId, [withdrawnItem.file]);
    voiceGate.resolve();

    await vi.waitFor(() => expect(startSendSession).toHaveBeenCalledTimes(1));
    expect(startSendSession.mock.calls[0]?.[0]?.batch?.items).toEqual([voiceItem]);
    expect(isAttachmentClaimed(withdrawnItem)).toBe(false);
    expect(mocks.deleteCapture).toHaveBeenCalledWith('j-home-withdrawn');
  });
});
