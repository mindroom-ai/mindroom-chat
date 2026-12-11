import React, { MutableRefObject, useEffect, useMemo, useRef } from 'react';
import {
  THREAD_MODEL_KEY,
  threadModelContent,
  type ThreadModelContent,
} from '../matrix/protocol/threadModel';
import { act, create } from 'react-test-renderer';
import { EventStatus, IContent, MatrixError } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { getDefaultStore } from 'jotai';
import type { Descendant } from 'slate';
import { IReplyDraft, roomUploadAtomFamily, threadViewVoiceComposersAtom } from './roomInputDrafts';
import { ConversationViewContext } from '../navigation/conversationView';
import { TUploadItem, Upload, UploadStatus } from '../matrix/state/upload';
import { TUploadContent, toMatrixUploadError } from '../matrix/matrix';
import type { RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import {
  clearPendingSubmission,
  forgetPendingSubmissions,
  publishPendingSubmission,
  readPendingSubmission,
  usePendingSubmission,
} from './pendingSubmissions';
import { parseLongTextJsonSidecar } from '../matrix/protocol/longText';
import { threadForkContent, type ThreadForkRef } from '../event-store/threads/threadFork';
import {
  StartRoomInputSendSessionOptions,
  openedThreadParkKey,
  useRoomInputSendSessionController,
} from './useRoomInputSendSessionController';

const mocks = vi.hoisted(() => ({
  resetEditor: vi.fn(),
  resetEditorHistory: vi.fn(),
  restoreEditorContent: vi.fn(),
}));

vi.mock('../editor/utils', () => ({
  resetEditor: mocks.resetEditor,
  resetEditorHistory: mocks.resetEditorHistory,
  restoreEditorContent: mocks.restoreEditorContent,
}));

type HarnessApi = {
  selectedFilesRef: MutableRefObject<TUploadItem[]>;
  sendSessionFilesRef: MutableRefObject<TUploadContent[]>;
  sendSessionUploadItemsRef: MutableRefObject<TUploadItem[]>;
  uploadsRef: MutableRefObject<Upload[]>;
  mountedRef: MutableRefObject<boolean>;
  clearEnrollment: Mock;
  hasActiveSendSession: () => boolean;
  joinedSendPending: boolean;
  startSendSession: (options?: StartRoomInputSendSessionOptions) => Promise<void>;
  processSendSession: () => Promise<void>;
};

const createFile = (name: string) => new File(['content'], name, { type: 'text/plain' });

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  return { promise, resolve, reject };
};

const createUploadItem = (file: File, prepError?: MatrixError): TUploadItem => ({
  file,
  // A plain staged file: not encrypted, not a voice message, not a text paste.
  encInfo: undefined,
  originalFile: file,
  metadata: {
    markedAsSpoiler: false,
  },
  ...(prepError ? { prepError } : {}),
});

const createPasteUploadItem = (file: File, prepError?: MatrixError): TUploadItem => ({
  file,
  // A plain staged file that also carries the marker of a pasted text.
  encInfo: undefined,
  originalFile: file,
  metadata: {
    markedAsSpoiler: false,
    mindroomPasteAttachment: {
      id: 'paste-a3f19c',
      chars: 11,
      fileName: 'mindroom-paste-a3f19c.txt',
    },
  },
  ...(prepError ? { prepError } : {}),
});

const successUpload = (file: File, mxc = `mxc://mindroom/${file.name}`): Upload => ({
  file,
  status: UploadStatus.Success,
  mxc,
});

/** The bodies of the messages sent so far, in order. */
const sentBodies = (mx: { sendMessage: Mock }): string[] =>
  mx.sendMessage.mock.calls.map((call) => (call[1] as { body: string }).body);

const loadingUpload = (file: File): Upload => ({
  file,
  status: UploadStatus.Loading,
  promise: Promise.resolve({ content_uri: `mxc://mindroom/${file.name}` }),
  progress: {
    loaded: 0,
    total: file.size,
  },
});

const prepErrorUpload = (file: File): Upload & { error: MatrixError } => ({
  file,
  status: UploadStatus.Error,
  error: toMatrixUploadError(new Error(`failed to prepare ${file.name}`), 'create'),
});

type BuildUploadMessageContent = (fileItem: TUploadItem, mxc: string) => Promise<IContent>;

const buildFileContent: BuildUploadMessageContent = async (fileItem, mxc) => ({
  msgtype: 'm.file',
  body: fileItem.file.name,
  url: mxc,
});

const TestHarness = ({
  onReady,
  onRoomMessageSent,
  retryUpload,
  mx,
  editor,
  sendTypingStatus,
  replyDraft,
  clearReplyDraft,
  restoreComposerFallbackForRoom,
  threadId,
  threadingEnabled,
  forkFrom,
  takeRootModelDraft,
  restoreRootModelDraft,
  stagedDraftKey,
  roomId = '!room:example.org',
  buildUploadMessageContent = buildFileContent,
}: {
  retryUpload?: (item: TUploadItem) => void;
  onReady: (api: HarnessApi) => void;
  onRoomMessageSent?: (eventId: string) => boolean | void;
  mx: {
    cancelPendingEvent: Mock;
    getEventForTxnId: Mock;
    makeTxnId: Mock;
    sendMessage: Mock;
    uploadContent: Mock;
  };
  editor: { children: unknown[] };
  sendTypingStatus: Mock;
  replyDraft?: IReplyDraft;
  clearReplyDraft: Mock;
  restoreComposerFallbackForRoom: Mock;
  threadId?: string;
  threadingEnabled?: boolean;
  forkFrom?: ThreadForkRef;
  takeRootModelDraft?: (room: any) => ThreadModelContent | undefined;
  restoreRootModelDraft?: (room: any, content: ThreadModelContent) => void;
  roomId?: string;
  stagedDraftKey?: string;
  buildUploadMessageContent?: BuildUploadMessageContent;
}) => {
  const selectedFilesRef = useRef<TUploadItem[]>([]);
  const sendSessionFilesRef = useRef<TUploadContent[]>([]);
  const sendSessionUploadItemsRef = useRef<TUploadItem[]>([]);
  const uploadsRef = useRef<Upload[]>([]);
  const mountedRef = useRef(true);
  const clearEnrollmentSpy = useMemo(
    () =>
      vi.fn((files: TUploadContent[]) => {
        const dropped = new Set(files);
        sendSessionUploadItemsRef.current = sendSessionUploadItemsRef.current.filter(
          (item) => !dropped.has(item.file)
        );
        sendSessionFilesRef.current = sendSessionFilesRef.current.filter(
          (file) => !dropped.has(file)
        );
      }),
    []
  );

  const attachments = useMemo<RoomInputAttachmentAccess>(
    () => ({
      snapshot: () => ({
        staged: selectedFilesRef.current,
        enrolled: sendSessionUploadItemsRef.current,
        uploads: uploadsRef.current,
      }),
      append: (_roomId, items) => {
        selectedFilesRef.current = [...selectedFilesRef.current, ...items];
      },
      enroll: (items) => {
        const known = new Set(sendSessionUploadItemsRef.current.map((item) => item.file));
        const next = [
          ...sendSessionUploadItemsRef.current,
          ...items.filter((item) => !known.has(item.file)),
        ];
        sendSessionUploadItemsRef.current = next;
        sendSessionFilesRef.current = next.map((item) => item.file);
      },
      clearEnrollment: clearEnrollmentSpy,
      protectPasteItems: () => () => {},
      subscribe: () => () => {},
      release: (_roomId, files) => {
        selectedFilesRef.current = selectedFilesRef.current.filter(
          (item) => !files.includes(item.file)
        );
        sendSessionUploadItemsRef.current = sendSessionUploadItemsRef.current.filter(
          (item) => !files.includes(item.file)
        );
      },
      remove: (_roomId, uploadList) => {
        selectedFilesRef.current = selectedFilesRef.current.filter(
          (item) => !uploadList.includes(item.file)
        );
        sendSessionFilesRef.current = sendSessionFilesRef.current.filter(
          (file) => !uploadList.includes(file)
        );
        sendSessionUploadItemsRef.current = sendSessionUploadItemsRef.current.filter(
          (item) => !uploadList.includes(item.file)
        );
        uploadsRef.current = uploadsRef.current.filter((item) => !uploadList.includes(item.file));
      },
    }),
    [clearEnrollmentSpy]
  );

  const controller = useRoomInputSendSessionController({
    mx: mx as never,
    retryUpload,
    room: {
      roomId,
      getEventForTxnId: mx.getEventForTxnId,
      getThread: () => undefined,
      findEventById: () => undefined,
      getLiveTimeline: () => undefined,
      getMembers: () => [],
      hasEncryptionStateEvent: () => false,
    } as never,
    roomId,
    threadId,
    threadingEnabled,
    forkFrom,
    replyDraft,
    clearReplyDraft,
    editor: editor as never,
    sendTypingStatus,
    attachments,
    mountedRef,
    buildUploadMessageContent,
    restoreComposerFallbackForRoom,
    onRoomMessageSent,
    takeRootModelDraft,
    restoreRootModelDraft,
    stagedDraftKey,
  });

  useEffect(() => {
    onReady({
      selectedFilesRef,
      sendSessionFilesRef,
      sendSessionUploadItemsRef,
      uploadsRef,
      mountedRef,
      clearEnrollment: clearEnrollmentSpy,
      ...controller,
    });
  }, [clearEnrollmentSpy, controller, onReady]);

  return null;
};

const renderHarness = (
  options: {
    threadId?: string;
    threadingEnabled?: boolean;
    retryUpload?: (item: TUploadItem) => void;
    forkFrom?: ThreadForkRef;
    onRoomMessageSent?: (eventId: string) => boolean | void;
    takeRootModelDraft?: (room: any) => ThreadModelContent | undefined;
    restoreRootModelDraft?: (room: any, content: ThreadModelContent) => void;
    replyDraft?: Parameters<typeof TestHarness>[0]['replyDraft'];
    buildUploadMessageContent?: BuildUploadMessageContent;
    stagedDraftKey?: string;
  } = {}
) => {
  let sentEvents = 0;
  let transactionIds = 0;
  const localEvents = new Map<string, { getId: () => string; status?: EventStatus }>();
  const mx = {
    cancelPendingEvent: vi.fn(),
    getEventForTxnId: vi.fn((txnId: string) => localEvents.get(txnId)),
    makeTxnId: vi.fn(() => `txn-${transactionIds++}`),
    sendMessage: vi.fn(async (targetRoomId: string, _content: unknown, txnId?: string) => {
      if (txnId) {
        localEvents.set(txnId, {
          getId: () => `~${targetRoomId}:${txnId}`,
        });
      }
      const eventId = `$event-${sentEvents}`;
      sentEvents += 1;
      return { event_id: eventId };
    }),
    uploadContent: vi.fn(async (_file: Blob) => ({ content_uri: 'mxc://mindroom/sidecar' })),
  };
  const editor = {
    children: [{ type: 'paragraph', children: [{ text: 'caption draft' }] }],
  };
  const sendTypingStatus = vi.fn();
  const clearReplyDraft = vi.fn();
  const restoreComposerFallbackForRoom = vi.fn();
  let api!: HarnessApi;
  let renderer!: ReturnType<typeof create>;
  const props = {
    mx,
    editor,
    sendTypingStatus,
    replyDraft: options.replyDraft,
    clearReplyDraft,
    restoreComposerFallbackForRoom,
    onRoomMessageSent: options.onRoomMessageSent,
    retryUpload: options.retryUpload,
    threadingEnabled: options.threadingEnabled,
    forkFrom: options.forkFrom,
    takeRootModelDraft: options.takeRootModelDraft,
    restoreRootModelDraft: options.restoreRootModelDraft,
    buildUploadMessageContent: options.buildUploadMessageContent,
    stagedDraftKey: options.stagedDraftKey,
    onReady: (nextApi: HarnessApi) => {
      api = nextApi;
    },
  };

  act(() => {
    renderer = create(
      React.createElement(TestHarness, {
        ...props,
        threadId: options.threadId,
      })
    );
  });

  return {
    api,
    mx,
    editor,
    localEvents,
    sendTypingStatus,
    clearReplyDraft,
    restoreComposerFallbackForRoom,
    changeThread: (threadId?: string) => {
      act(() => renderer.update(React.createElement(TestHarness, { ...props, threadId })));
    },
    /** Moves the composer to another room, as the room's page does. */
    changeRoom: (roomId: string) => {
      act(() =>
        renderer.update(
          React.createElement(TestHarness, { ...props, threadId: options.threadId, roomId })
        )
      );
    },
    /** The controller as the composer rendered it last. */
    current: () => api,
    /** Unmounts the composer, as closing a thread's column or leaving the room does. */
    unmount: () => {
      api.mountedRef.current = false;
      act(() => renderer.unmount());
    },
    /** Mounts the composer of a thread's own view (the thread column) for `threadId`. */
    mountThreadView: (threadId: string) => {
      let view!: HarnessApi;
      let viewRenderer!: ReturnType<typeof create>;
      const restoreDraft = vi.fn();
      act(() => {
        viewRenderer = create(
          React.createElement(
            ConversationViewContext,
            { value: 'thread-view' },
            React.createElement(TestHarness, {
              ...props,
              threadId,
              stagedDraftKey: undefined,
              restoreComposerFallbackForRoom: restoreDraft,
              onRoomMessageSent: undefined,
              onReady: (nextApi: HarnessApi) => {
                view = nextApi;
              },
            })
          )
        );
      });
      return {
        api: view,
        restoreDraft,
        current: () => view,
        unmount: () => {
          view.mountedRef.current = false;
          act(() => viewRenderer.unmount());
        },
      };
    },
    /** Mounts the same composer again, with refs of its own, in `roomId` if given. */
    mountAgain: (roomId?: string) => {
      let next!: HarnessApi;
      const againProps = {
        ...props,
        threadId: options.threadId,
        roomId,
        onReady: (nextApi: HarnessApi) => {
          next = nextApi;
          api = nextApi;
        },
      };
      act(() => {
        renderer = create(React.createElement(TestHarness, againProps));
      });
      const again = renderer;
      return {
        api: next,
        /** This composer's controller as it rendered last. */
        current: () => next,
        /** Unmounts the composer mounted again. */
        unmount: () => {
          next.mountedRef.current = false;
          act(() => again.unmount());
        },
        /** Moves the composer mounted again to another room, as the room's page does. */
        changeRoom: (nextRoomId: string) =>
          act(() =>
            again.update(React.createElement(TestHarness, { ...againProps, roomId: nextRoomId }))
          ),
      };
    },
  };
};

describe('pending submissions', () => {
  beforeEach(() => vi.clearAllMocks());
  const id = 'send-at-press';
  const start = (
    api: HarnessApi,
    body = 'caption',
    open = () => true,
    initialUpload = loadingUpload
  ) => {
    const file = createFile('queued.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    changeUpload(api, initialUpload(file));
    const promote = vi.fn(() => true);
    const started = act(async () =>
      api.startSendSession({
        submissionId: id,
        textContent: { msgtype: 'm.text', body },
        projection: { origin: 'room', thread: { open, promote } },
      })
    );
    return { file, promote, started };
  };
  const changeUpload = (api: HarnessApi, upload: Upload) => {
    api.uploadsRef.current = [
      ...api.uploadsRef.current.filter(({ file }) => file !== upload.file),
      upload,
    ];
    const uploadAtom = roomUploadAtomFamily(upload.file);
    if (upload.status === UploadStatus.Error)
      getDefaultStore().set(uploadAtom, { error: upload.error });
    if (upload.status === UploadStatus.Success)
      getDefaultStore().set(uploadAtom, { mxc: upload.mxc });
  };

  it.for(
    [
      { mode: 'existing-thread', outcome: 'retry', threadId: '$thread', threadingEnabled: true },
      { mode: 'room', outcome: 'text-only', threadId: undefined, threadingEnabled: false },
    ].flatMap((scenario) => ['before', 'after'].map((failure) => ({ ...scenario, failure })))
  )(
    'holds the $mode caption on upload failure $failure Send until $outcome',
    async ({ mode, outcome, threadId, threadingEnabled, failure }, { onTestFinished }) => {
      const retryUpload = vi.fn();
      const { api, mx, unmount } = renderHarness({ threadId, threadingEnabled, retryUpload });
      onTestFinished(unmount);
      const open = vi.fn(() => true);
      const { file, started } = start(
        api,
        'caption',
        open,
        failure === 'before' ? prepErrorUpload : loadingUpload
      );
      await started;
      if (failure === 'after') await act(async () => changeUpload(api, prepErrorUpload(file)));

      const pending = readPendingSubmission(mx as never, id);
      expect(open).not.toHaveBeenCalled();
      expect(mx.sendMessage).not.toHaveBeenCalled();
      expect(pending).toMatchObject({
        mode,
        phase: 'failed',
        orderedFiles: [file],
        firstSendStarted: false,
        retry: expect.any(Function),
        sendTextOnly: expect.any(Function),
        cancel: expect.any(Function),
      });
      if (outcome === 'retry') {
        await act(async () => pending?.retry?.());
        expect(retryUpload).toHaveBeenCalledExactlyOnceWith(createUploadItem(file));
        expect(mx.sendMessage).not.toHaveBeenCalled();
        await act(async () => changeUpload(api, successUpload(file)));
        expect(sentBodies(mx)).toEqual([file.name, 'caption']);
      } else {
        await act(async () => pending?.sendTextOnly?.());
        expect(sentBodies(mx)).toEqual(['caption']);
        expect(api.selectedFilesRef.current).toEqual([createUploadItem(file)]);
      }
      expect(readPendingSubmission(mx as never, id)).toBeUndefined();
    }
  );

  it.each(['attachment', 'text only'])(
    'keeps the picked model on pane Retry for a failed %s root',
    async (root) => {
      const model = threadModelContent('@router:example.org', 'DEV1', 'sonnet@high');
      const takeRootModelDraft = vi.fn(() => model);
      const { api, mx, unmount } = renderHarness({ takeRootModelDraft });
      const { file, promote, started } = start(api);
      await started;
      mx.sendMessage.mockRejectedValueOnce(new Error('send refused'));
      if (root === 'attachment') {
        await act(async () => changeUpload(api, successUpload(file)));
      } else {
        await act(async () => changeUpload(api, prepErrorUpload(file)));
        await act(async () => readPendingSubmission(mx as never, id)?.sendTextOnly?.());
      }

      const pending = readPendingSubmission(mx as never, id);
      expect(pending).toMatchObject({ phase: 'failed', retry: expect.any(Function) });
      expect(promote).not.toHaveBeenCalled();
      await act(async () => pending?.retry?.());
      const body = root === 'attachment' ? file.name : 'caption';
      expect(mx.sendMessage.mock.calls.slice(0, 2).map(([, content]) => content)).toMatchObject([
        { body, ...model },
        { body, ...model },
      ]);
      expect(sentBodies(mx)).toEqual(
        root === 'attachment' ? [body, body, 'caption'] : [body, body]
      );
      if (root === 'attachment')
        expect(mx.sendMessage.mock.lastCall?.[1]).not.toHaveProperty(THREAD_MODEL_KEY);
      expect(takeRootModelDraft).toHaveBeenCalledTimes(1);
      expect(readPendingSubmission(mx as never, id)).toBeUndefined();
      unmount();
    }
  );

  it.each(['offline', 'too large'])(
    'holds a ready root when its sibling fails: %s',
    async (reason) => {
      const retryUpload = vi.fn();
      const { api, mx, unmount } = renderHarness({ retryUpload });
      const first = createFile('first.txt');
      const second = createFile('second.txt');
      api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
      api.uploadsRef.current = [loadingUpload(first), loadingUpload(second)];
      const promote = vi.fn(() => true);
      await act(async () =>
        api.startSendSession({
          submissionId: id,
          textContent: { msgtype: 'm.text', body: 'caption' },
          projection: {
            origin: 'room',
            thread: { open: () => true, isSelected: () => true, promote },
          },
        })
      );
      await act(async () => changeUpload(api, successUpload(first)));
      expect(mx.sendMessage).not.toHaveBeenCalled();
      const tooLarge = reason === 'too large';
      const error = tooLarge
        ? new MatrixError({ errcode: 'M_TOO_LARGE', error: reason }, 413)
        : new Error(reason);
      await act(async () => changeUpload(api, { file: second, status: UploadStatus.Error, error }));
      const pending = readPendingSubmission(mx as never, id);
      expect(pending).toMatchObject({
        orderedFiles: [first, second],
        phase: 'failed',
        firstSendStarted: false,
        cancel: expect.any(Function),
        sendTextOnly: expect.any(Function),
      });
      expect(promote).not.toHaveBeenCalled();
      expect(mx.sendMessage).not.toHaveBeenCalled();

      if (tooLarge) {
        expect(pending?.retry).toBeUndefined();
        await act(async () => pending?.sendTextOnly?.());
        expect(sentBodies(mx)).toEqual(['caption']);
        expect(api.selectedFilesRef.current.map(({ file }) => file)).toEqual([first, second]);
      } else {
        await act(async () => pending?.retry?.());
        expect(retryUpload).toHaveBeenCalledExactlyOnceWith(createUploadItem(second));
        await act(async () => changeUpload(api, successUpload(second)));
        expect(sentBodies(mx)).toEqual([first.name, second.name, 'caption']);
      }
      expect(readPendingSubmission(mx as never, id)).toBeUndefined();
      unmount();
    }
  );

  it.each([
    { beforeDispatch: true, back: false },
    { beforeDispatch: true, back: true },
    { beforeDispatch: false, back: true },
  ])(
    'opens a queued new-thread pane on Send, not on dispatch (%j)',
    async ({ beforeDispatch, back }) => {
      const onRoomMessageSent = vi.fn();
      const { api, mx, unmount } = renderHarness({ onRoomMessageSent });
      let selected: string | undefined;
      const navigate = vi.fn();
      const delivered = vi.fn((roomId: string) => ({
        roomId,
        staged: api.selectedFilesRef.current.map(({ file }) => file.name),
      }));
      const open = vi.fn((id: string) => {
        selected = id;
        return true;
      });
      const projection = {
        origin: 'room' as const,
        thread: {
          open,
          isSelected: (id: string) => selected === id,
          promote: (id: string, _roomId: string, eventId: string) => {
            if (selected !== id) return false;
            selected = undefined;
            navigate(eventId);
            return true;
          },
        },
      };
      const send = async (id: string, file: File) => {
        api.selectedFilesRef.current.push(createUploadItem(file));
        api.uploadsRef.current.push(loadingUpload(file));
        await act(async () =>
          api.startSendSession({
            submissionId: id,
            projection,
            onMessageDelivered: delivered,
            textContent: { msgtype: 'm.text', body: id },
          })
        );
      };
      const first = createFile('first.txt');
      const second = createFile('second.txt');
      await send('first', first);
      expect(selected).toBe('first');
      selected = undefined; // Back leaves the first upload running.
      await send('second', second);
      expect(selected).toBe('second');
      expect(readPendingSubmission(mx as never, 'second')?.orderedFiles).toEqual([second]);
      expect(mx.sendMessage).not.toHaveBeenCalled();
      if (back) selected = undefined;

      if (beforeDispatch) await act(async () => changeUpload(api, successUpload(second)));
      await act(async () => changeUpload(api, successUpload(first)));
      if (!beforeDispatch) {
        expect(sentBodies(mx)).toEqual([first.name, 'first']);
        await act(async () => changeUpload(api, successUpload(second)));
      }
      expect(sentBodies(mx)).toEqual([first.name, 'first', second.name, 'second']);
      expect(open.mock.calls).toEqual([['first'], ['second']]);
      expect(onRoomMessageSent).not.toHaveBeenCalled();
      expect(navigate.mock.calls).toEqual(back ? [] : [['$event-2']]);
      expect(delivered.mock.results.map(({ value }) => value)).toEqual([
        { roomId: '!room:example.org', staged: ['second.txt'] },
        { roomId: '!room:example.org', staged: ['second.txt'] },
        { roomId: '!room:example.org', staged: [] },
        { roomId: '!room:example.org', staged: [] },
      ]);
      expect(readPendingSubmission(mx as never, 'second')).toBeUndefined();
      unmount();
    }
  );

  it('starts a new pending thread after Back from a stalled upload in the same composer', async () => {
    const { api, mx, unmount } = renderHarness({ retryUpload: vi.fn() });
    const first = createFile('offline.txt');
    const second = createFile('new.txt');
    let selected: string | undefined;
    const promote = vi.fn((id: string) => id === selected);
    const projection = {
      origin: 'room' as const,
      thread: {
        open: (id: string) => {
          selected = id;
          return true;
        },
        isSelected: (id: string) => selected === id,
        promote,
      },
    };
    const send = async (submissionId: string, file: File) => {
      api.selectedFilesRef.current.push(createUploadItem(file));
      api.uploadsRef.current.push(loadingUpload(file));
      await act(async () =>
        api.startSendSession({
          submissionId,
          projection,
          textContent: { msgtype: 'm.text', body: submissionId },
        })
      );
    };
    await send('first caption', first);
    await act(async () =>
      changeUpload(api, { file: first, status: UploadStatus.Error, error: new Error('offline') })
    );
    expect(selected).toBe('first caption');
    expect(readPendingSubmission(mx as never, 'first caption')?.retry).toBeTypeOf('function');
    selected = undefined; // Back in Compact's beside layout leaves this composer mounted.

    await send('second caption', second);
    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(selected).toBe('second caption');
    expect(readPendingSubmission(mx as never, 'second caption')).toMatchObject({
      phase: 'uploading',
      orderedFiles: [second],
    });
    await act(async () => changeUpload(api, successUpload(second)));
    expect(sentBodies(mx)).toEqual([second.name, 'second caption']);
    expect(promote).toHaveBeenCalledExactlyOnceWith(
      'second caption',
      '!room:example.org',
      '$event-0'
    );
    expect(readPendingSubmission(mx as never, 'second caption')).toBeUndefined();
    expect(readPendingSubmission(mx as never, 'first caption')).toMatchObject({
      phase: 'failed',
      orderedFiles: [first],
    });
    unmount();
  });

  it('fences cancellation before a ready upload can wake the sender and restores the captured draft once', async () => {
    const { api, editor, mx, unmount } = renderHarness({ threadId: '$existing' });
    const { file, started } = start(api);
    await started;
    const pending = readPendingSubmission(mx as never, id);
    expect(pending).toMatchObject({
      captionPreview: 'caption',
      mode: 'existing-thread',
      phase: 'uploading',
      orderedFiles: [file],
    });
    editor.children = [{ type: 'paragraph', children: [{ text: 'newer text' }] }];
    await act(async () => {
      changeUpload(api, successUpload(file));
      pending?.cancel?.();
      pending?.cancel?.();
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(mocks.restoreEditorContent).toHaveBeenCalledExactlyOnceWith(editor, [
      { type: 'paragraph', children: [{ text: 'caption draft' }] },
    ]);
    expect(api.clearEnrollment).toHaveBeenCalledExactlyOnceWith([file]);
    expect(api.selectedFilesRef.current.map(({ file: staged }) => staged)).toEqual([file]);
    expect(readPendingSubmission(mx as never, id)).toBeUndefined();
    unmount();
  });

  it('does not let a queued follow-up claim the cancelled submission’s files', async () => {
    const { api, mx, unmount } = renderHarness({ threadId: '$existing' });
    const { file, started } = start(api);
    await started;
    await act(async () =>
      api.startSendSession({
        submissionId: 'follow-up',
        textContent: { msgtype: 'm.text', body: 'next message' },
        projection: { origin: 'room' },
      })
    );
    await act(async () => {
      changeUpload(api, successUpload(file));
      readPendingSubmission(mx as never, id)?.cancel?.();
    });
    expect(sentBodies(mx)).toEqual(['next message']);
    expect(api.selectedFilesRef.current.map((item) => item.file)).toEqual([file]);
    expect(readPendingSubmission(mx as never, 'follow-up')).toBeUndefined();
    unmount();
  });

  it('shows the files claimed by a queued send and does not give them to a later queued send on Cancel', async () => {
    const { api, mx, unmount } = renderHarness({ threadId: '$existing' });
    const { file, started } = start(api);
    await started;
    const later = createFile('later.txt');
    const onTextConsumed = vi.fn();
    const composerFallback: Descendant[] = [
      { type: 'paragraph', children: [{ text: 'second draft' }] },
    ];
    api.selectedFilesRef.current.push(createUploadItem(later));
    api.uploadsRef.current.push(loadingUpload(later));
    await act(async () => {
      for (const submissionId of ['second', 'third']) {
        // eslint-disable-next-line no-await-in-loop
        await api.startSendSession({
          submissionId,
          textContent: { msgtype: 'm.text', body: submissionId },
          projection: { origin: 'room' },
          ...(submissionId === 'second' ? { composerFallback, onTextConsumed } : {}),
        });
      }
    });
    expect(readPendingSubmission(mx as never, 'second')?.orderedFiles).toEqual([later]);
    expect(readPendingSubmission(mx as never, 'third')?.orderedFiles).toEqual([]);
    await act(async () => {
      readPendingSubmission(mx as never, 'second')?.cancel?.();
      changeUpload(api, successUpload(file));
      api.uploadsRef.current.push(successUpload(later));
    });
    expect(onTextConsumed).toHaveBeenCalledExactlyOnceWith(composerFallback);
    expect(sentBodies(mx)).toEqual([file.name, 'caption', 'third']);
    expect(api.selectedFilesRef.current.map((item) => item.file)).toEqual([later]);
    await act(async () => api.startSendSession());
    expect(sentBodies(mx)).toEqual([file.name, 'caption', 'third', later.name]);
    unmount();
  });

  it('transfers an attachment-only deferred pane to the queue behind an unprojected sidecar', async () => {
    const { api, mx, unmount } = renderHarness();
    const sidecar = createDeferred<{ content_uri: string }>();
    mx.uploadContent.mockReturnValueOnce(sidecar.promise);
    let first!: Promise<void>;
    await act(async () => {
      first = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'long '.repeat(10000) },
      });
    });
    expect(mx.uploadContent).toHaveBeenCalledTimes(1);
    const file = createFile('deferred.txt');
    const item = createUploadItem(file);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [successUpload(file)];
    const owner = { onAccountExit: vi.fn() };
    publishPendingSubmission(
      getDefaultStore(),
      mx as never,
      {
        submissionId: id,
        origin: 'all-threads',
        roomId: '!room:example.org',
        composerContext: { roomId: '!room:example.org' },
        mode: 'room',
        captionPreview: '',
        orderedFiles: [file],
        phase: 'uploading',
        firstSendStarted: false,
        canSendTextOnly: false,
      },
      owner
    );
    await act(async () => {
      await api.startSendSession({
        submissionId: id,
        batch: { fileItems: [item] },
        projection: { origin: 'all-threads', paneOpened: true },
      });
      clearPendingSubmission(mx as never, id, owner);
    });
    const pending = readPendingSubmission(mx as never, id);
    expect(pending).toMatchObject({ orderedFiles: [file], cancel: expect.any(Function) });
    await act(async () => {
      pending?.cancel?.();
      sidecar.resolve({ content_uri: 'mxc://mindroom/sidecar' });
      await first;
    });
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.selectedFilesRef.current).toEqual([item]);
    expect(readPendingSubmission(mx as never, id)).toBeUndefined();
    unmount();
  });

  it('restores the picked next-thread model once on pre-send Cancel', async () => {
    const model = threadModelContent('@router:example.org', 'DEV1', 'sonnet@high');
    const restoreRootModelDraft = vi.fn();
    const { api, mx, unmount } = renderHarness({
      takeRootModelDraft: () => model,
      restoreRootModelDraft,
    });
    await start(api).started;
    const cancel = readPendingSubmission(mx as never, id)?.cancel;
    await act(async () => {
      cancel?.();
      cancel?.();
    });
    expect(restoreRootModelDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ roomId: '!room:example.org' }),
      model
    );
    expect(mx.sendMessage).not.toHaveBeenCalled();
    unmount();
  });

  it('parks for the promoted thread even if its composer mounts only after confirmation', async () => {
    const child = createFile('child.txt');
    const rootSend = createDeferred<{ event_id: string }>();
    const childBuild = createDeferred<IContent>();
    const promote = vi.fn(() => true);
    const { api, mx, unmount, mountThreadView } = renderHarness({
      buildUploadMessageContent: (item, mxc) =>
        item.file === child ? childBuild.promise : buildFileContent(item, mxc),
    });
    const root = createFile('root.txt');
    api.selectedFilesRef.current = [createUploadItem(root), createUploadItem(child)];
    api.uploadsRef.current = [loadingUpload(root), successUpload(child)];
    mx.sendMessage.mockReturnValueOnce(rootSend.promise);
    await act(async () =>
      api.startSendSession({
        submissionId: id,
        textContent: { msgtype: 'm.text', body: 'caption' },
        projection: { origin: 'room', thread: { open: () => true, promote } },
      })
    );
    unmount();
    await act(async () => changeUpload(api, successUpload(root)));
    expect(sentBodies(mx)).toEqual([root.name]);
    await act(async () => rootSend.resolve({ event_id: '$confirmed' }));
    expect(promote).toHaveBeenCalledExactlyOnceWith(id, '!room:example.org', '$confirmed');
    const thread = mountThreadView('$confirmed');
    expect(thread.current().joinedSendPending).toBe(true);
    expect(thread.api.selectedFilesRef.current.map(({ file }) => file)).toEqual([child]);
    thread.api.uploadsRef.current = [successUpload(child)];
    await act(async () =>
      thread.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'reply' } })
    );
    expect(sentBodies(mx)).toEqual([root.name]);
    await act(async () => {
      childBuild.resolve(await buildFileContent(createUploadItem(child), 'mxc://mindroom/child'));
    });
    expect(sentBodies(mx)).toEqual([root.name, child.name, 'caption', 'reply']);
    thread.unmount();
  });

  it('restores a staged-draft caption to its origin after the promoted composer adopts it', async () => {
    const { api, mx, unmount, mountThreadView, restoreComposerFallbackForRoom } = renderHarness({
      stagedDraftKey: 'home-draft',
    });
    const sidecar = createDeferred<{ content_uri: string }>();
    mx.uploadContent.mockReturnValueOnce(sidecar.promise);
    const { file, started } = start(api, 'long caption '.repeat(5000));
    await started;
    unmount();
    await act(async () => changeUpload(api, successUpload(file)));
    const thread = mountThreadView('$event-0');
    expect(thread.current().joinedSendPending).toBe(true);
    await act(async () => sidecar.reject(new Error('sidecar unavailable')));
    expect(restoreComposerFallbackForRoom).toHaveBeenCalledExactlyOnceWith(
      '!room:example.org',
      [{ type: 'paragraph', children: [{ text: 'caption draft' }] }],
      undefined
    );
    expect(thread.restoreDraft).not.toHaveBeenCalled();
    thread.unmount();
  });

  it.each(['accepted after switch', 'rejected after switch', 'rejected before switch'])(
    'preserves caption ownership when a text-only send is %s',
    async (outcome) => {
      const { api, mx, unmount, localEvents, restoreComposerFallbackForRoom } = renderHarness();
      const { file, started } = start(api);
      await started;
      await act(async () => changeUpload(api, prepErrorUpload(file)));
      const echo = {
        getId: () => '~!room:example.org:txn-0',
        status: EventStatus.SENDING as EventStatus,
      };
      localEvents.set('txn-0', echo);
      const response = createDeferred<{ event_id: string }>();
      mx.sendMessage.mockReturnValueOnce(response.promise);
      await act(async () => readPendingSubmission(mx as never, id)?.sendTextOnly?.());
      expect(sentBodies(mx)).toEqual(['caption']);
      expect(readPendingSubmission(mx as never, id)).toMatchObject({
        phase: 'sending',
        firstSendStarted: true,
        cancel: undefined,
        sendTextOnly: undefined,
      });
      const rejectSend = () => {
        echo.status = EventStatus.NOT_SENT;
        response.reject(new Error('send refused'));
      };
      if (outcome === 'rejected before switch') {
        await act(async () => rejectSend());
        expect(mx.cancelPendingEvent).toHaveBeenCalledExactlyOnceWith(echo);
        expect(readPendingSubmission(mx as never, id)).toMatchObject({
          phase: 'failed',
          firstSendStarted: false,
          cancel: expect.any(Function),
          sendTextOnly: expect.any(Function),
          retry: expect.any(Function),
        });
      }
      await act(async () => {
        forgetPendingSubmissions(getDefaultStore());
        if (outcome === 'accepted after switch')
          response.resolve({ event_id: '$sent-after-switch' });
        if (outcome === 'rejected after switch') rejectSend();
      });
      if (outcome === 'rejected before switch') {
        expect(restoreComposerFallbackForRoom).toHaveBeenCalledExactlyOnceWith(
          '!room:example.org',
          [{ type: 'paragraph', children: [{ text: 'caption draft' }] }],
          undefined
        );
      } else {
        expect(mx.cancelPendingEvent).not.toHaveBeenCalled();
        expect(restoreComposerFallbackForRoom).not.toHaveBeenCalled();
      }
      expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
      expect(readPendingSubmission(mx as never, id)).toBeUndefined();
      unmount();
    }
  );

  it('drains queued text when a lifecycle-complete send fails before producing an event', async () => {
    const { api, mx, unmount } = renderHarness();
    const response = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(response.promise);
    let failed!: Promise<unknown>;
    await act(async () => {
      failed = api
        .startSendSession({
          textContent: { msgtype: 'm.text', body: 'first' },
          completeWithinCall: true,
        })
        .catch((error: unknown) => error);
    });
    await act(async () =>
      api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'queued text' },
      })
    );
    expect(sentBodies(mx)).toEqual(['first']);
    const failure = new Error('send refused');
    await act(async () => {
      response.reject(failure);
      expect(await failed).toBe(failure);
    });
    expect(sentBodies(mx)).toEqual(['first', 'queued text']);
    unmount();
  });

  it('allows Cancel and Send text only once the first attachment send has rejected', async ({
    onTestFinished,
  }) => {
    const { api, mx, localEvents, unmount } = renderHarness();
    onTestFinished(unmount);
    const response = createDeferred<{ event_id: string }>();
    const echo = {
      getId: () => '~!room:example.org:txn-0',
      status: EventStatus.SENDING as EventStatus,
    };
    mx.sendMessage.mockImplementationOnce(() => {
      localEvents.set('txn-0', echo);
      return response.promise;
    });
    const { file, started } = start(api);
    await started;
    await act(async () => changeUpload(api, successUpload(file)));
    expect(sentBodies(mx)).toEqual([file.name]);
    expect(readPendingSubmission(mx as never, id)).toMatchObject({
      phase: 'sending',
      firstSendStarted: true,
      cancel: undefined,
      sendTextOnly: undefined,
    });

    await act(async () => {
      echo.status = EventStatus.NOT_SENT;
      response.reject(new Error('attachment send refused'));
    });
    expect(mx.cancelPendingEvent).toHaveBeenCalledExactlyOnceWith(echo);
    expect(readPendingSubmission(mx as never, id)).toMatchObject({
      phase: 'failed',
      firstSendStarted: false,
      cancel: expect.any(Function),
      sendTextOnly: expect.any(Function),
      retry: expect.any(Function),
    });
    expect(sentBodies(mx)).toEqual([file.name]);
  });

  it.for([true, false])(
    'keeps a partially sent attachment batch irrevocable (threadingEnabled: %s)',
    async (threadingEnabled, { onTestFinished }) => {
      const { api, mx, unmount } = renderHarness({ threadingEnabled });
      onTestFinished(unmount);
      const first = createFile('first.txt');
      const second = createFile('second.txt');
      api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
      api.uploadsRef.current = [loadingUpload(first), loadingUpload(second)];
      mx.sendMessage
        .mockResolvedValueOnce({ event_id: '$first' })
        .mockRejectedValueOnce(new Error('second attachment send refused'));
      await act(async () =>
        api.startSendSession({
          submissionId: id,
          projection: { origin: 'room', thread: { open: () => true, promote: () => true } },
        })
      );
      await act(async () => {
        changeUpload(api, successUpload(first));
        changeUpload(api, successUpload(second));
      });

      expect(sentBodies(mx)).toEqual([first.name, second.name]);
      expect(readPendingSubmission(mx as never, id)).toMatchObject({
        phase: 'failed',
        rootEventId: threadingEnabled ? '$first' : undefined,
        firstSendStarted: true,
        cancel: undefined,
        sendTextOnly: undefined,
        retry: expect.any(Function),
      });
    }
  );

  it('ignores a stale Cancel after the first Matrix call and sends the same marked multipart submission', async () => {
    const { api, mx, unmount } = renderHarness();
    const root = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(root.promise);
    const { file, promote, started } = start(api);
    await started;
    const cancel = readPendingSubmission(mx as never, id)?.cancel;
    await act(async () => {
      changeUpload(api, successUpload(file));
    });
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(readPendingSubmission(mx as never, id)).toMatchObject({
      firstSendStarted: true,
      cancel: undefined,
    });
    cancel?.();
    await act(async () => root.resolve({ event_id: '$real-root' }));
    expect(promote).toHaveBeenCalledExactlyOnceWith(id, '!room:example.org', '$real-root');
    expect(mx.sendMessage.mock.calls.map(([, content]) => content)).toMatchObject([
      { body: file.name, 'io.mindroom.submission': { id, more: true } },
      {
        body: 'caption',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$real-root' },
        'io.mindroom.submission': { id, more: false },
      },
    ]);
    expect(readPendingSubmission(mx as never, id)).toBeUndefined();
    unmount();
  });

  it('restores the caption and model when a failed upload loses both its composer and pane', async () => {
    const model = threadModelContent('@router:example.org', 'DEV1', 'sonnet@high');
    let draftModel: ThreadModelContent | undefined = model;
    const restoreRootModelDraft = vi.fn((_room: unknown, restored: ThreadModelContent) => {
      draftModel = restored;
    });
    const { api, mx, unmount, mountAgain, restoreComposerFallbackForRoom } = renderHarness({
      takeRootModelDraft: () => {
        const selected = draftModel;
        draftModel = undefined;
        return selected;
      },
      restoreRootModelDraft,
    });
    const { file, started } = start(
      api,
      createPasteMarker({ id: 'paste-a3f19c', chars: 11, fileName: 'mindroom-paste-a3f19c.txt' })
    );
    await started;
    const Watcher = () => {
      usePendingSubmission(mx as never, id, true);
      return null;
    };
    let pane!: ReturnType<typeof create>;
    await act(async () => {
      pane = create(React.createElement(Watcher));
    });
    unmount();
    await act(async () => {
      changeUpload(api, prepErrorUpload(file));
    });
    expect(readPendingSubmission(mx as never, id)).toMatchObject({
      phase: 'failed',
      canSendTextOnly: false,
      sendTextOnly: undefined,
    });
    expect(restoreComposerFallbackForRoom).not.toHaveBeenCalled();
    expect(restoreRootModelDraft).not.toHaveBeenCalled();
    await act(async () => pane.unmount());
    expect(restoreComposerFallbackForRoom).toHaveBeenCalledExactlyOnceWith(
      '!room:example.org',
      [{ type: 'paragraph', children: [{ text: 'caption draft' }] }],
      undefined
    );
    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(readPendingSubmission(mx as never, id)).toBeUndefined();
    expect(restoreRootModelDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ roomId: '!room:example.org' }),
      model
    );
    const reopened = mountAgain();
    await act(async () =>
      reopened.api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'caption draft' },
      })
    );
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.lastCall?.[1]).toMatchObject({
      body: 'caption draft',
      [THREAD_MODEL_KEY]: model[THREAD_MODEL_KEY],
    });
    reopened.unmount();
  });

  it('can retry the upload or cancel text-only during its sidecar await without blocking the next Send', async () => {
    const retryUpload = vi.fn();
    const { api, mx, unmount } = renderHarness({ retryUpload });
    const { file, started } = start(api, 'large caption '.repeat(5000));
    await started;
    await act(async () => changeUpload(api, prepErrorUpload(file)));
    const pending = readPendingSubmission(mx as never, id);
    expect(pending).toMatchObject({ phase: 'failed', canSendTextOnly: true });
    expect(mx.sendMessage).not.toHaveBeenCalled();
    await act(async () => pending?.retry?.());
    expect(retryUpload).toHaveBeenCalledExactlyOnceWith(createUploadItem(file));

    const sidecar = createDeferred<{ content_uri: string }>();
    mx.uploadContent.mockReturnValueOnce(sidecar.promise);
    await act(async () => readPendingSubmission(mx as never, id)?.sendTextOnly?.());
    expect(mx.uploadContent).toHaveBeenCalledTimes(1);
    expect(readPendingSubmission(mx as never, id)).toMatchObject({
      firstSendStarted: false,
      orderedFiles: [],
    });
    await act(async () => {
      readPendingSubmission(mx as never, id)?.cancel?.();
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'replacement' },
        batch: { fileItems: [] },
      });
    });
    expect(sentBodies(mx)).toEqual(['replacement']);
    await act(async () => {
      sidecar.resolve({ content_uri: 'mxc://mindroom/sidecar' });
    });
    expect(sentBodies(mx)).toEqual(['replacement']);
    expect(mocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    expect(readPendingSubmission(mx as never, id)).toBeUndefined();
    unmount();
  });
});

describe('useRoomInputSendSessionController after its composer unmounts', () => {
  /**
   * Sends the root once the child's upload fails, then retries that upload: the send waits for
   * the child in the thread the root opened (no file goes out while another one uploads).
   */
  const sendRootWhileChildRetries = async (
    api: ReturnType<typeof renderHarness>['api'],
    root: File,
    child: File
  ) => {
    api.selectedFilesRef.current = [createUploadItem(root), createUploadItem(child)];
    api.uploadsRef.current = [successUpload(root, 'mxc://mindroom/root'), prepErrorUpload(child)];
    await act(async () => {
      await api.startSendSession();
    });
    api.uploadsRef.current = [successUpload(root, 'mxc://mindroom/root'), loadingUpload(child)];
  };

  it('sends the message once its upload finishes after the composer went', async () => {
    const onRoomMessageSent = vi.fn();
    const { api, mx, unmount, current, changeThread } = renderHarness({ onRoomMessageSent });
    const file = createFile('slow.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();
    // Its own send shows on its board, not as another composer's.
    changeThread(undefined);
    expect(current().joinedSendPending).toBe(false);

    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/slow.txt' });
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(2));
    expect(sentBodies(mx)).toEqual(['slow.txt', 'caption']);
    expect(api.hasActiveSendSession()).toBe(false);
    // The composer that went opens no thread for the root it sent.
    expect(onRoomMessageSent).not.toHaveBeenCalled();
  });

  it("parks a send that opened its thread for that thread's composer", async () => {
    const { api, mx, unmount, mountThreadView } = renderHarness({ onRoomMessageSent: () => true });
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    await sendRootWhileChildRetries(api, root, child);
    expect(sentBodies(mx)).toEqual(['root.txt']);

    // The root opened its thread, which fills the page: the thread's composer comes (it lists
    // itself before the room's goes, as in one commit), the room's goes, and the thread's holds
    // what is still to go.
    const { api: thread, current } = mountThreadView('$event-0');
    const listed = [{ key: JSON.stringify(['!room:example.org', '$event-0']), view: 'column' }];
    getDefaultStore().set(threadViewVoiceComposersAtom, listed);
    unmount();
    getDefaultStore().set(threadViewVoiceComposersAtom, []);
    expect(current().joinedSendPending).toBe(true);
    expect(thread.selectedFilesRef.current.map((item) => item.file.name)).toEqual(['child.txt']);
    // It left the room's board, which would otherwise offer it to the room's next message.
    expect(api.selectedFilesRef.current).toEqual([]);

    thread.uploadsRef.current = [successUpload(child, 'mxc://mindroom/child')];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(child), { mxc: 'mxc://mindroom/child' });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(2));
    expect(sentBodies(mx)).toEqual(['root.txt', 'child.txt']);
    const [, childContent] = mx.sendMessage.mock.calls[1] ?? [];
    expect(childContent).toMatchObject({
      'm.relates_to': { rel_type: 'm.thread', event_id: '$event-0' },
    });
  });

  it("gives a send the thread's view took over back to the room's composer as the view goes", async () => {
    const store = getDefaultStore();
    const { api, unmount, mountThreadView, mountAgain } = renderHarness({
      onRoomMessageSent: () => true,
    });
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    await sendRootWhileChildRetries(api, root, child);
    const viewKey = { key: JSON.stringify(['!room:example.org', '$event-0']), view: 'column' };
    const thread = mountThreadView('$event-0');
    store.set(threadViewVoiceComposersAtom, [viewKey]);
    unmount();
    expect(thread.current().joinedSendPending).toBe(true);
    // Back to the room while the file still uploads (the root may have its own ID by now): the
    // room's composer, which the send started in, takes it back, with its Retry should it fail.
    store.set(threadViewVoiceComposersAtom, []);
    thread.unmount();
    const room = mountAgain();
    expect(room.current().joinedSendPending).toBe(true);
    expect(room.api.selectedFilesRef.current.map((item) => item.file.name)).toEqual(['child.txt']);
  });

  it("gives a send back to the room's composer that is mounted already as the thread's view goes", async () => {
    const store = getDefaultStore();
    const { api, unmount, mountThreadView, mountAgain } = renderHarness({
      onRoomMessageSent: () => true,
    });
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    await sendRootWhileChildRetries(api, root, child);
    const thread = mountThreadView('$event-0');
    store.set(threadViewVoiceComposersAtom, [
      { key: JSON.stringify(['!room:example.org', '$event-0']), view: 'column' },
    ]);
    unmount();
    expect(thread.current().joinedSendPending).toBe(true);
    // Show beside: the room's composer comes back while the thread's view holds the send; then Back.
    const room = mountAgain();
    expect(room.current().joinedSendPending).toBe(false);
    store.set(threadViewVoiceComposersAtom, []);
    thread.unmount();
    expect(room.current().joinedSendPending).toBe(true);
  });

  it('takes a send parked for its thread over once its own send is done', async () => {
    const store = getDefaultStore();
    const { api, mx, unmount, mountThreadView } = renderHarness({ onRoomMessageSent: () => true });
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    await sendRootWhileChildRetries(api, root, child);
    // The thread beside the messages has a send of its own going out.
    const thread = mountThreadView('$event-0');
    store.set(threadViewVoiceComposersAtom, [
      { key: JSON.stringify(['!room:example.org', '$event-0']), view: 'column' },
    ]);
    const own = createFile('own.txt');
    thread.api.selectedFilesRef.current = [createUploadItem(own)];
    thread.api.uploadsRef.current = [loadingUpload(own)];
    await act(async () => {
      await thread.api.startSendSession();
    });
    unmount();
    store.set(threadViewVoiceComposersAtom, []);
    expect(thread.current().joinedSendPending).toBe(false);

    thread.api.uploadsRef.current = [
      successUpload(own, 'mxc://mindroom/own'),
      loadingUpload(child),
    ];
    await act(async () => {
      store.set(roomUploadAtomFamily(own), { mxc: 'mxc://mindroom/own' });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toContain('own.txt'));
    await vi.waitFor(() => expect(thread.current().joinedSendPending).toBe(true));
  });

  it('parks a send under its room when no view of the thread it opened is there to take it', async () => {
    const { api, unmount, mountAgain } = renderHarness({ onRoomMessageSent: () => true });
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    await sendRootWhileChildRetries(api, root, child);
    // The thread opened beside the messages and closed again; the room's composer goes later.
    unmount();
    expect(mountAgain().current().joinedSendPending).toBe(true);
  });

  it('parks a send that opened no thread under its room, as before', async () => {
    const { api, unmount, mountThreadView, mountAgain } = renderHarness();
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    await sendRootWhileChildRetries(api, root, child);

    unmount();
    expect(mountThreadView('$event-0').current().joinedSendPending).toBe(false);
    expect(mountAgain().current().joinedSendPending).toBe(true);
  });

  it('lets a composer mounted again join the send instead of sending its files twice', async () => {
    const { api, mx, unmount, mountAgain, changeThread } = renderHarness();
    const file = createFile('shared.txt');
    const item = createUploadItem(file);
    const fileSend = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(fileSend.promise);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [successUpload(file)];
    act(() => {
      void api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(1));

    unmount();
    // The room's page keeps its staged files: the composer mounted again still lists this one.
    const { api: again, current } = mountAgain();
    expect(again.joinedSendPending).toBe(true);
    again.selectedFilesRef.current = [item];
    again.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await again.startSendSession();
    });
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);

    await act(async () => {
      fileSend.resolve({ event_id: '$file' });
      await fileSend.promise;
    });
    await vi.waitFor(() => expect(again.hasActiveSendSession()).toBe(false));
    expect(current().joinedSendPending).toBe(false);
    expect(sentBodies(mx)).toEqual(['shared.txt', 'caption']);

    // Its own next send is its own, not the one it took over.
    const next = createFile('next.txt');
    again.selectedFilesRef.current = [createUploadItem(next)];
    again.uploadsRef.current = [loadingUpload(next)];
    await act(async () => {
      await again.startSendSession();
    });
    expect(again.hasActiveSendSession()).toBe(true);
    changeThread(undefined);
    expect(current().joinedSendPending).toBe(false);
    // A send of a mounted composer is its own: another mount does not take it over.
    expect(mountAgain().current().joinedSendPending).toBe(false);
  });

  it('sends the caption on its own when the root fails to send after the composer went', async () => {
    const { api, mx, unmount } = renderHarness();
    const file = createFile('root.txt');
    const rootSend = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(rootSend.promise);
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];
    act(() => {
      void api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(1));

    unmount();
    await act(async () => {
      rootSend.reject(new Error('offline'));
      await rootSend.promise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(2));
    expect((mx.sendMessage.mock.calls[1]![1] as { body: string }).body).toBe('caption');
    await vi.waitFor(() => expect(api.hasActiveSendSession()).toBe(false));
  });

  it('ends a session left waiting for a retry once its composer went', async () => {
    const { api, mx, unmount } = renderHarness();
    const file = createFile('broken.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [prepErrorUpload(file)];
    await act(async () => {
      await api.startSendSession();
    });
    expect(api.hasActiveSendSession()).toBe(true);

    unmount();
    await vi.waitFor(() => expect(api.hasActiveSendSession()).toBe(false));
    expect(mx.sendMessage).not.toHaveBeenCalled();
  });

  it('leaves a sent file on the board of the composer that took the send over no more', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('in-flight.txt');
    const fileSend = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(fileSend.promise);
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];
    act(() => {
      void api.startSendSession();
    });
    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(1));

    unmount();
    const again = mountAgain();
    expect(again.api.selectedFilesRef.current.map((item) => item.file)).toEqual([file]);
    await act(async () => {
      fileSend.resolve({ event_id: '$file' });
      await fileSend.promise;
    });
    await vi.waitFor(() => expect(again.api.selectedFilesRef.current).toEqual([]));
    await act(async () => {
      await again.api.startSendSession();
    });
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('starts the sends queued behind a taken-over send with the composer holding it', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('first.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession();
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'queued' } });
    });
    unmount();
    const again = mountAgain();
    // Staged in the composer that took over, as the queued text goes out with it.
    const later = createFile('later.txt');
    again.api.selectedFilesRef.current = [
      ...again.api.selectedFilesRef.current,
      createUploadItem(later),
    ];
    again.api.uploadsRef.current = [successUpload(file), loadingUpload(later)];
    await act(async () => {
      await again.api.processSendSession();
    });
    await vi.waitFor(() => expect(again.api.sendSessionFilesRef.current).toEqual([later]));
    expect(sentBodies(mx)).toEqual(['first.txt']);
  });

  it('takes a file over as the board last changed it', async () => {
    const { api, unmount, mountAgain } = renderHarness();
    const file = createFile('photo.png');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession();
    });
    // Marked as a spoiler on the board after Send.
    const spoiler = { ...createUploadItem(file), metadata: { markedAsSpoiler: true } };
    api.selectedFilesRef.current = [spoiler];
    unmount();
    const again = mountAgain();
    expect(again.api.selectedFilesRef.current).toEqual([spoiler]);
    expect(again.api.selectedFilesRef.current[0]).toBe(spoiler);
  });

  it('parks a queued send under its own room once it goes out after the composer went', async () => {
    const { api, mx, unmount, mountAgain, changeRoom, current } = renderHarness();
    const file = createFile('room-a.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession();
    });
    // In room B, a text too long for one event waits behind room A's upload.
    changeRoom('!b:example.org');
    const sidecar = createDeferred<{ content_uri: string }>();
    mx.uploadContent.mockReturnValueOnce(sidecar.promise);
    await act(async () => {
      await current().startSendSession({
        textContent: { msgtype: 'm.text', body: 'x'.repeat(50_000) },
      });
    });
    unmount();
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/room-a.txt' });
      await Promise.resolve();
    });
    // Room A's file went; room B's text is uploading its long-text file.
    await vi.waitFor(() => expect(mx.uploadContent).toHaveBeenCalledTimes(1));

    const inA = mountAgain();
    expect(inA.current().joinedSendPending).toBe(false);
    const inB = mountAgain('!b:example.org');
    expect(inB.current().joinedSendPending).toBe(true);
    await act(async () => {
      await inB.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'next' } });
    });
    expect(sentBodies(mx)).toEqual(['room-a.txt']);
    await act(async () => {
      sidecar.resolve({ content_uri: 'mxc://mindroom/sidecar' });
      await sidecar.promise;
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toHaveLength(3));
    expect(sentBodies(mx)[2]).toBe('next');
  });

  it("keeps another room's parked send where it is as a queued send parks again", async () => {
    const { mx, mountAgain, unmount } = renderHarness();
    // One room page composer at a time: the first one goes, the ones below come and go.
    unmount();
    // Room B's send, parked as its composer went.
    const inB = mountAgain('!b:example.org');
    const fileB = createFile('room-b.txt');
    inB.api.selectedFilesRef.current = [createUploadItem(fileB)];
    inB.api.uploadsRef.current = [loadingUpload(fileB)];
    await act(async () => {
      await inB.api.startSendSession();
    });
    inB.unmount();
    // Room A's send, with a text for room B queued behind it, parked as its composer went.
    const inA = mountAgain();
    const fileA = createFile('room-a.txt');
    inA.api.selectedFilesRef.current = [createUploadItem(fileA)];
    inA.api.uploadsRef.current = [loadingUpload(fileA)];
    await act(async () => {
      await inA.api.startSendSession();
    });
    inA.changeRoom('!b:example.org');
    await act(async () => {
      await inA.current().startSendSession({ textContent: { msgtype: 'm.text', body: 'hi' } });
    });
    inA.unmount();
    inA.api.uploadsRef.current = [successUpload(fileA)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(fileA), { mxc: 'mxc://mindroom/room-a.txt' });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toEqual(['room-a.txt', 'hi']));

    // Room B's composer still takes room B's file over.
    const backInB = mountAgain('!b:example.org');
    expect(backInB.current().joinedSendPending).toBe(true);
    expect(backInB.api.selectedFilesRef.current.map((item) => item.file)).toEqual([fileB]);
  });

  it('takes a send over when the composer moves to its room, not only as it mounts', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('room-a.txt');
    const item = createUploadItem(file);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    unmount();

    const again = mountAgain('!other:example.org');
    expect(again.current().joinedSendPending).toBe(false);
    again.changeRoom('!room:example.org');
    expect(again.current().joinedSendPending).toBe(true);
    // The room's board still lists the file: Send sends nothing of it a second time.
    again.api.selectedFilesRef.current = [item];
    again.api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await again.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'later' } });
      await again.api.processSendSession();
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toEqual(['room-a.txt', 'caption', 'later']));
  });

  it('sends no file a send nobody took over still claims', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('claimed.txt');
    const item = createUploadItem(file);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession();
    });
    unmount();

    // A composer elsewhere whose send would take the same file along.
    const elsewhere = mountAgain('!other:example.org');
    elsewhere.api.selectedFilesRef.current = [item];
    elsewhere.api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await elsewhere.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'own' } });
    });
    expect(sentBodies(mx)).toEqual(['own']);
  });

  it("sends no file another mounted composer's send holds", async () => {
    const { api, mx, mountAgain } = renderHarness();
    const file = createFile('held.txt');
    const item = createUploadItem(file);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession();
    });
    // Another composer of the room lists the same file, as a queued send of one that unmounted
    // would read the room's board.
    const other = mountAgain('!other:example.org');
    other.api.selectedFilesRef.current = [item];
    other.api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await other.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'other' } });
    });
    expect(sentBodies(mx)).toEqual(['other']);
  });

  it('keeps the sends of two composers mounted at once apart', async () => {
    const { api, mx, mountAgain } = renderHarness();
    // A second view of the same thread, mounted beside the first, with files of its own.
    const other = mountAgain();
    const slow = createFile('slow.txt');
    api.selectedFilesRef.current = [createUploadItem(slow)];
    api.uploadsRef.current = [loadingUpload(slow)];
    await act(async () => {
      await api.startSendSession();
    });
    const own = createFile('own.txt');
    other.api.selectedFilesRef.current = [createUploadItem(own)];
    other.api.uploadsRef.current = [successUpload(own)];
    await act(async () => {
      await other.api.startSendSession();
    });
    expect(sentBodies(mx)).toEqual(['own.txt']);
    expect(other.current().joinedSendPending).toBe(false);
  });

  it('sends a file once when the composer moves to another thread before it goes', async () => {
    const { api, mx, changeThread } = renderHarness({ threadId: '$first' });
    const file = createFile('first.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    changeThread('$second');
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'second' } });
    });
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await api.processSendSession();
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toEqual(['first.txt', 'caption', 'second']));
  });

  it('lets the composer that took a send over cancel its file, and sends what follows', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('cancelled.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    unmount();
    const again = mountAgain();
    // The file shows on its board again, claimed by the send it took over.
    expect(again.api.selectedFilesRef.current.map((item) => item.file)).toEqual([file]);
    expect(again.api.sendSessionFilesRef.current).toEqual([file]);

    // Cancelled there, as the card's cancel removes it.
    again.api.selectedFilesRef.current = [];
    again.api.sendSessionUploadItemsRef.current = [];
    again.api.uploadsRef.current = [];
    await act(async () => {
      await again.api.processSendSession();
    });
    await act(async () => {
      await again.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'next' } });
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toEqual(['caption', 'next']));
  });
});

describe('useRoomInputSendSessionController active session query', () => {
  it('tracks waiting, failed, retried, and completed sessions', async () => {
    const { api, mx } = renderHarness();
    const root = createFile('root.txt');
    const child = createFile('child.txt');

    expect(api.hasActiveSendSession()).toBe(false);

    api.selectedFilesRef.current = [createUploadItem(root), createUploadItem(child)];
    api.uploadsRef.current = [loadingUpload(root), successUpload(child)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(api.hasActiveSendSession()).toBe(true);
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.uploadsRef.current = [successUpload(root), successUpload(child)];
    mx.sendMessage.mockRejectedValueOnce(new Error('root send failed'));

    await act(async () => {
      await api.processSendSession();
    });

    expect(api.hasActiveSendSession()).toBe(true);

    await act(async () => {
      await api.startSendSession();
    });

    expect(api.hasActiveSendSession()).toBe(false);
    expect(mx.sendMessage).toHaveBeenCalledTimes(3);
  });

  it('drops the unsent echo of a failed upload that stays staged for another try', async () => {
    const { api, localEvents, mx } = renderHarness();
    const file = createFile('file.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];
    mx.sendMessage.mockImplementationOnce(
      async (targetRoomId: string, _content: unknown, txnId?: string) => {
        localEvents.set(txnId!, {
          getId: () => `~${targetRoomId}:${txnId}`,
          status: EventStatus.NOT_SENT,
        });
        throw new Error('upload send failed');
      }
    );

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.cancelPendingEvent).toHaveBeenCalledWith(localEvents.get('txn-0'));
    expect(api.selectedFilesRef.current.map((item) => item.file)).toEqual([file]);

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    expect(api.hasActiveSendSession()).toBe(false);
  });

  it.each([
    ['root', false, ['root.txt']],
    ['child', true, ['root.txt', 'voice.m4a']],
  ] as const)(
    'uses explicit items and surfaces the original lifecycle-complete %s error',
    async (_failedMember, rootSucceeds, expectedBodies) => {
      const { api, mx } = renderHarness();
      const root = createFile('root.txt');
      const voice = createFile('voice.m4a');
      const sendFailure = new Error('send failed');
      const fileItems = [createUploadItem(root), createUploadItem(voice)];
      if (rootSucceeds) {
        mx.sendMessage.mockResolvedValueOnce({ event_id: '$root' });
      }
      mx.sendMessage.mockRejectedValueOnce(sendFailure);

      let failure: unknown;
      await act(async () => {
        try {
          await api.startSendSession({
            batch: { fileItems, uploads: [successUpload(root), successUpload(voice)] },
            completeWithinCall: true,
          });
        } catch (error) {
          failure = error;
        }
      });

      expect(failure).toBe(sendFailure);
      expect(mx.sendMessage).toHaveBeenCalledTimes(expectedBodies.length);
      expect(sentBodies(mx)).toEqual([...expectedBodies]);
      expect(api.hasActiveSendSession()).toBe(false);
      expect(api.sendSessionFilesRef.current).toEqual([]);
      expect(api.sendSessionUploadItemsRef.current).toEqual([]);
    }
  );

  it('clears a consumed reply through the captured room context', async () => {
    const replyDraft: IReplyDraft = {
      userId: '@alice:example.org',
      eventId: '$reply',
      body: 'Original reply',
    };
    const { api, clearReplyDraft } = renderHarness({ replyDraft });
    const file = createFile('reply.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(clearReplyDraft).toHaveBeenCalledWith({
      roomId: '!room:example.org',
      replyDraft,
    });
  });
});

describe('useRoomInputSendSessionController prep-error uploads', () => {
  beforeEach(() => {
    mocks.resetEditor.mockReset();
    mocks.resetEditorHistory.mockReset();
  });

  it('does not deadlock later sends after a single prep-error attachment', async () => {
    const { api, mx } = renderHarness();
    const failed = createFile('failed.txt');
    const later = createFile('later.txt');

    api.selectedFilesRef.current = [createUploadItem(failed, prepErrorUpload(failed).error)];
    api.uploadsRef.current = [prepErrorUpload(failed)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.selectedFilesRef.current = [createUploadItem(later)];
    api.uploadsRef.current = [successUpload(later)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'later.txt',
      url: 'mxc://mindroom/later.txt',
    });
  });

  it('sends text without waiting on a prep-error attachment', async () => {
    const { api, mx } = renderHarness();
    const failed = createFile('failed.txt');

    api.selectedFilesRef.current = [createUploadItem(failed, prepErrorUpload(failed).error)];
    api.uploadsRef.current = [prepErrorUpload(failed)];

    await act(async () => {
      await api.startSendSession({
        textContent: {
          msgtype: 'm.text',
          body: 'text survives prep failure',
        },
      });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      msgtype: 'm.text',
      body: 'text survives prep failure',
    });
    expect(api.sendSessionFilesRef.current).toEqual([]);
  });

  it('blocks text containing a failed paste marker until the failed paste upload is removed', async () => {
    const { api, mx } = renderHarness();
    const failed = createFile('mindroom-paste-a3f19c.txt');
    const marker = createPasteMarker({
      id: 'paste-a3f19c',
      chars: 11,
      fileName: 'mindroom-paste-a3f19c.txt',
    });

    api.selectedFilesRef.current = [createPasteUploadItem(failed, prepErrorUpload(failed).error)];
    api.uploadsRef.current = [prepErrorUpload(failed)];

    await act(async () => {
      await api.startSendSession({
        textContent: {
          msgtype: 'm.text',
          body: `${marker}\n\ntext after paste`,
        },
      });
    });

    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.selectedFilesRef.current = [];
    api.uploadsRef.current = [];

    await act(async () => {
      await api.startSendSession({
        textContent: {
          msgtype: 'm.text',
          body: `${marker}\n\ntext after paste`,
        },
      });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: `${marker}\n\ntext after paste`,
    });
  });

  it('promotes the first prepared file to auto-thread root when the first attachment has a prep error', async () => {
    const { api, mx } = renderHarness();
    const failed = createFile('failed.txt');
    const root = createFile('root.txt');
    const child = createFile('child.txt');

    api.selectedFilesRef.current = [
      createUploadItem(failed, prepErrorUpload(failed).error),
      createUploadItem(root),
      createUploadItem(child),
    ];
    api.uploadsRef.current = [
      prepErrorUpload(failed),
      successUpload(root, 'mxc://mindroom/root'),
      successUpload(child, 'mxc://mindroom/child'),
    ];

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'root.txt',
      url: 'mxc://mindroom/root',
    });
    expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    expect(mx.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'child.txt',
      url: 'mxc://mindroom/child',
      'm.relates_to': {
        event_id: '$event-0',
        rel_type: 'm.thread',
        is_falling_back: true,
      },
    });
  });

  it('notifies the auto-thread upload root once and skips child uploads', async () => {
    const notificationSnapshots: Array<{ selectedFiles: string[]; uploadFiles: string[] }> = [];
    const onRoomMessageSent = vi.fn();
    const apiRef: { current?: HarnessApi } = {};
    const { api } = renderHarness({
      onRoomMessageSent: (eventId) => {
        onRoomMessageSent(eventId);
        notificationSnapshots.push({
          selectedFiles:
            apiRef.current?.selectedFilesRef.current.map((item) => item.file.name) ?? [],
          uploadFiles: apiRef.current?.uploadsRef.current.map((upload) => upload.file.name) ?? [],
        });
      },
    });
    apiRef.current = api;
    const root = createFile('root.txt');
    const child = createFile('child.txt');

    api.selectedFilesRef.current = [createUploadItem(root), createUploadItem(child)];
    api.uploadsRef.current = [
      successUpload(root, 'mxc://mindroom/root'),
      successUpload(child, 'mxc://mindroom/child'),
    ];

    await act(async () => {
      await api.startSendSession();
    });

    expect(onRoomMessageSent).toHaveBeenCalledTimes(1);
    expect(onRoomMessageSent).toHaveBeenCalledWith('$event-0');
    expect(notificationSnapshots).toEqual([
      {
        selectedFiles: ['child.txt'],
        uploadFiles: ['child.txt'],
      },
    ]);
  });
});

describe('useRoomInputSendSessionController caption send failures', () => {
  it('keeps caption recovery scoped to its composer when retry destination differs', async () => {
    const { api, mx, restoreComposerFallbackForRoom } = renderHarness({ threadId: '$composer' });
    const attachment = createFile('retry.txt');
    const failure = new Error('Offline retry');
    mx.sendMessage.mockRejectedValueOnce(failure);
    api.mountedRef.current = false;
    const composerFallback = [{ type: 'paragraph', children: [{ text: 'New caption' }] }] as never;
    await act(async () => {
      await expect(
        api.startSendSession({
          textContent: { msgtype: 'm.text', body: 'New caption' },
          batch: {
            fileItems: [createUploadItem(attachment)],
            uploads: [successUpload(attachment)],
          },
          context: {
            roomId: '!room:example.org',
            room: { getEventForTxnId: () => undefined } as never,
            threadId: '$retry',
            replyDraft: undefined,
            threadingEnabled: true,
            signalBridgedRoom: false,
          },
          completeWithinCall: true,
          composerFallback,
          composerAlreadyReset: true,
        })
      ).rejects.toBe(failure);
    });
    expect(restoreComposerFallbackForRoom).toHaveBeenCalledWith(
      '!room:example.org',
      composerFallback,
      '$composer'
    );
  });

  it('returns a failed caption to its original thread after composer navigation', async () => {
    const { api, mx, restoreComposerFallbackForRoom, changeThread } = renderHarness({
      threadId: '$original',
    });
    const send = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(send.promise);
    const attachment = createFile('attachment.txt');
    const composerFallback = [
      { type: 'paragraph', children: [{ text: 'Original caption' }] },
    ] as never;
    let sending!: Promise<void>;
    act(() => {
      sending = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'Original caption' },
        batch: { fileItems: [createUploadItem(attachment)], uploads: [successUpload(attachment)] },
        completeWithinCall: true,
        composerFallback,
        composerAlreadyReset: true,
      });
    });
    changeThread('$other');
    const failure = new Error('Offline');
    await act(async () => {
      send.reject(failure);
      await expect(sending).rejects.toBe(failure);
    });
    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(restoreComposerFallbackForRoom).toHaveBeenCalledWith(
      '!room:example.org',
      composerFallback,
      '$original'
    );
  });

  beforeEach(() => {
    mocks.resetEditor.mockReset();
    mocks.resetEditorHistory.mockReset();
    mocks.restoreEditorContent.mockReset();
  });

  it('restores the caption and clears the session when lifecycle-complete sending fails', async () => {
    const { api, mx, editor } = renderHarness();
    const image = createFile('image.png');
    const textFailure = new Error('caption send failed');

    api.selectedFilesRef.current = [createUploadItem(image)];
    api.uploadsRef.current = [successUpload(image)];

    mx.sendMessage.mockImplementationOnce(async () => ({ event_id: '$root' }));
    mx.sendMessage.mockRejectedValueOnce(textFailure);

    let failure: unknown;
    await act(async () => {
      try {
        await api.startSendSession({
          textContent: { msgtype: 'm.text', body: 'caption draft' },
          completeWithinCall: true,
        });
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toBe(textFailure);
    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      url: 'mxc://mindroom/image.png',
    });
    expect(mocks.resetEditor).toHaveBeenCalledWith(editor);
    expect(mocks.restoreEditorContent).toHaveBeenCalledWith(editor, [
      { type: 'paragraph', children: [{ text: 'caption draft' }] },
    ]);

    // The failed caption must not piggyback onto a later unrelated send.
    const later = createFile('later.txt');
    api.selectedFilesRef.current = [createUploadItem(later)];
    api.uploadsRef.current = [successUpload(later)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(3);
    expect(mx.sendMessage.mock.calls[2]![1]).toMatchObject({
      body: 'later.txt',
      url: 'mxc://mindroom/later.txt',
    });
  });

  it('restores an already-cleared caption when an earlier lifecycle upload fails', async () => {
    const { api, mx, editor } = renderHarness();
    const root = createFile('root.txt');
    const failed = createFile('failed.txt');
    const voice = createFile('voice.m4a');
    const sendFailure = new Error('companion send failed');
    const composerFallback = [
      { type: 'paragraph', children: [{ text: 'captured caption' }] },
    ] as never;
    const onUploadSent = vi.fn();

    mx.sendMessage.mockResolvedValueOnce({ event_id: '$root' });
    mx.sendMessage.mockRejectedValueOnce(sendFailure);

    let failure: unknown;
    await act(async () => {
      try {
        await api.startSendSession({
          textContent: { msgtype: 'm.text', body: 'captured caption' },
          batch: {
            fileItems: [createUploadItem(root), createUploadItem(failed), createUploadItem(voice)],
            uploads: [successUpload(root), successUpload(failed), successUpload(voice)],
          },
          completeWithinCall: true,
          composerFallback,
          composerAlreadyReset: true,
          onUploadSent,
        });
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toBe(sendFailure);
    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    // By identity: on Node 22, Files with the same content and type are deeply equal whatever
    // their names, so `not.toHaveBeenCalledWith(voice)` failed for the call with root.
    expect(onUploadSent).toHaveBeenCalledTimes(1);
    expect(onUploadSent.mock.calls[0]?.[0]).toBe(root);
    expect(mocks.resetEditor).not.toHaveBeenCalledWith(editor);
    expect(mocks.restoreEditorContent).toHaveBeenCalledWith(editor, composerFallback);
    expect(api.hasActiveSendSession()).toBe(false);
  });

  it('restores a lifecycle caption through room draft storage after unmount', async () => {
    const { api, mx, restoreComposerFallbackForRoom } = renderHarness();
    const attachment = createFile('attachment.txt');
    const sendFailure = new Error('attachment send failed');
    const composerFallback = [
      { type: 'paragraph', children: [{ text: 'durable caption' }] },
    ] as never;
    api.mountedRef.current = false;
    mx.sendMessage.mockRejectedValueOnce(sendFailure);

    await act(async () => {
      await expect(
        api.startSendSession({
          textContent: { msgtype: 'm.text', body: 'durable caption' },
          batch: {
            fileItems: [createUploadItem(attachment)],
            uploads: [successUpload(attachment)],
          },
          completeWithinCall: true,
          composerFallback,
          composerAlreadyReset: true,
        })
      ).rejects.toBe(sendFailure);
    });

    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(restoreComposerFallbackForRoom).toHaveBeenCalledWith(
      '!room:example.org',
      composerFallback,
      undefined
    );
  });

  it('restores a failed text snapshot without erasing newer composer input', async () => {
    const { api, mx, editor, sendTypingStatus } = renderHarness();
    const send = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(send.promise);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'caption draft' },
      });
      await Promise.resolve();
    });

    expect(mocks.resetEditor).toHaveBeenCalledWith(editor);
    editor.children = [
      {
        type: 'paragraph',
        children: [{ text: 'newer composer input' }],
      },
    ];
    sendTypingStatus.mockClear();
    await act(async () => {
      send.reject(new Error('text send failed'));
      await sendPromise;
    });

    expect(mocks.restoreEditorContent).toHaveBeenCalledWith(editor, [
      { type: 'paragraph', children: [{ text: 'caption draft' }] },
    ]);
    expect(editor.children).toEqual([
      {
        type: 'paragraph',
        children: [{ text: 'newer composer input' }],
      },
    ]);
    expect(sendTypingStatus).not.toHaveBeenCalled();

    // The failed text must not piggyback onto a later unrelated send.
    const later = createFile('later.txt');
    api.selectedFilesRef.current = [createUploadItem(later)];
    api.uploadsRef.current = [successUpload(later)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    expect(mx.sendMessage.mock.calls[1]![1]).toMatchObject({
      body: 'later.txt',
      url: 'mxc://mindroom/later.txt',
    });
  });

  it('keeps upload retries resumable after a failed caption without resending the caption', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');

    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), successUpload(second)];

    mx.sendMessage.mockImplementationOnce(async () => ({ event_id: '$root' }));
    mx.sendMessage.mockImplementationOnce(async () => {
      throw new Error('upload send failed');
    });
    mx.sendMessage.mockImplementationOnce(async () => {
      throw new Error('caption send failed');
    });

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'caption draft' },
      });
    });

    // Root upload sent, the second upload send failed, then the caption failed and was
    // restored to the composer.
    expect(mx.sendMessage).toHaveBeenCalledTimes(3);
    expect(mocks.restoreEditorContent).toHaveBeenCalledTimes(1);

    // Send-again resumes the failed upload but must not resend the restored caption.
    await act(async () => {
      await api.startSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(4);
    expect(mx.sendMessage.mock.calls[3]![1]).toMatchObject({
      body: 'second.png',
      url: 'mxc://mindroom/second.png',
      'm.relates_to': {
        event_id: '$root',
        rel_type: 'm.thread',
      },
    });
    const textSends = mx.sendMessage.mock.calls.filter(
      (call) => (call[1] as { msgtype?: string }).msgtype === 'm.text'
    );
    expect(textSends).toHaveLength(1);
  });
});

describe('useRoomInputSendSessionController long messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // About 50 KB: over the one-event budget, but short enough that the composer kept it inline.
  const longBody = 'word '.repeat(10_000).trim();

  it('sends a message too large for one event as a long-text sidecar', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const mentions = { user_ids: ['@mindroom_writer:example.org'] };

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: longBody, 'm.mentions': mentions },
      });
    });

    // The whole message, relation included, is uploaded as the file MindRoom reads back.
    expect(mx.uploadContent).toHaveBeenCalledTimes(1);
    const uploaded = parseLongTextJsonSidecar(await mx.uploadContent.mock.calls[0]![0].text());
    expect(uploaded).toMatchObject({
      msgtype: 'm.text',
      body: longBody,
      'm.mentions': mentions,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
    });

    // The event is a preview that points at the file and keeps the routing.
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    const sent = mx.sendMessage.mock.calls[0]![1] as Record<string, unknown>;
    expect(sent).toMatchObject({
      msgtype: 'm.file',
      url: 'mxc://mindroom/sidecar',
      'm.mentions': mentions,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    expect(sent.body).toMatch(/^word word /);
    expect(sent.body).toMatch(/\[Message continues in attached file\]$/);
    expect(new TextEncoder().encode(JSON.stringify(sent)).length).toBeLessThan(10_000);
    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
  });

  it('sends a message that fits one event as it is', async () => {
    const { api, mx } = renderHarness();

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'short' } });
    });

    expect(mx.uploadContent).not.toHaveBeenCalled();
    expect(mx.sendMessage.mock.calls[0]![1]).toEqual({ msgtype: 'm.text', body: 'short' });
  });

  it('returns a long message to the composer when its file upload fails', async () => {
    const { api, mx, editor } = renderHarness();
    mx.uploadContent.mockRejectedValueOnce(new Error('offline'));
    const composed = structuredClone(editor.children);

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: longBody } });
    });

    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(mocks.restoreEditorContent).toHaveBeenCalledWith(editor, composed);
    expect(api.hasActiveSendSession()).toBe(false);
  });
});

describe('useRoomInputSendSessionController optimistic room roots', () => {
  beforeEach(() => {
    mocks.resetEditor.mockReset();
    mocks.resetEditorHistory.mockReset();
    mocks.restoreEditorContent.mockReset();
  });

  it('opens the local root before acknowledgement and leaves a failed owned root in the timeline', async () => {
    const send = createDeferred<{ event_id: string }>();
    const onRoomMessageSent = vi.fn(() => true);
    const { api, editor, localEvents, mx } = renderHarness({ onRoomMessageSent });
    mx.sendMessage.mockImplementationOnce(
      (targetRoomId: string, _content: unknown, txnId?: string) => {
        if (!txnId) throw new Error('Expected a transaction id');
        localEvents.set(txnId, {
          getId: () => `~${targetRoomId}:${txnId}`,
        });
        return send.promise;
      }
    );

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'root message' },
      });
      await Promise.resolve();
    });

    expect(onRoomMessageSent).toHaveBeenCalledWith('~!room:example.org:txn-0');
    expect(mocks.resetEditor).toHaveBeenCalledWith(editor);
    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();

    await act(async () => {
      localEvents.get('txn-0')!.status = EventStatus.NOT_SENT;
      send.reject(new Error('root send failed'));
      await sendPromise;
    });

    // The unsent root stays in the timeline, where it can be retried or deleted.
    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(mx.cancelPendingEvent).not.toHaveBeenCalled();

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'later message' },
      });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('falls back to the confirmed event when no exact local echo is available', async () => {
    const send = createDeferred<{ event_id: string }>();
    const onRoomMessageSent = vi.fn(() => true);
    const { api, mx } = renderHarness({ onRoomMessageSent });
    mx.sendMessage.mockReturnValueOnce(send.promise);

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'root message' },
      });
      await Promise.resolve();
    });

    expect(onRoomMessageSent).not.toHaveBeenCalled();

    await act(async () => {
      send.resolve({ event_id: '$confirmed-root' });
      await sendPromise;
    });

    expect(onRoomMessageSent).toHaveBeenCalledOnce();
    expect(onRoomMessageSent).toHaveBeenCalledWith('$confirmed-root');
  });

  it('leaves a failed root in the timeline when the view does not open its thread', async () => {
    const send = createDeferred<{ event_id: string }>();
    const onRoomMessageSent = vi.fn(() => false);
    const { api, localEvents, mx, restoreComposerFallbackForRoom } = renderHarness({
      onRoomMessageSent,
    });
    mx.sendMessage.mockImplementationOnce(
      (targetRoomId: string, _content: unknown, txnId?: string) => {
        if (!txnId) throw new Error('Expected a transaction id');
        localEvents.set(txnId, {
          getId: () => `~${targetRoomId}:${txnId}`,
        });
        return send.promise;
      }
    );

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'root message' },
      });
      await Promise.resolve();
      localEvents.get('txn-0')!.status = EventStatus.NOT_SENT;
      send.reject(new Error('root send failed'));
      await sendPromise;
    });

    expect(onRoomMessageSent).toHaveBeenCalledWith('~!room:example.org:txn-0');
    // The unsent message keeps its row, with Retry and Delete; the composer is left alone.
    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(restoreComposerFallbackForRoom).not.toHaveBeenCalled();
    expect(mx.cancelPendingEvent).not.toHaveBeenCalled();
    expect(api.hasActiveSendSession()).toBe(false);
  });
});

describe('useRoomInputSendSessionController sends that cannot go out yet', () => {
  beforeEach(() => {
    mocks.resetEditor.mockReset();
    mocks.resetEditorHistory.mockReset();
    mocks.restoreEditorContent.mockReset();
  });

  /** Sends that create their local echo and then wait for the server until settled by hand. */
  const holdSends = (
    mx: ReturnType<typeof renderHarness>['mx'],
    localEvents: ReturnType<typeof renderHarness>['localEvents']
  ) => {
    const held: ReturnType<typeof createDeferred<{ event_id: string }>>[] = [];
    mx.sendMessage.mockImplementation((targetRoomId: string, _content: unknown, txnId?: string) => {
      if (!txnId) throw new Error('Expected a transaction id');
      localEvents.set(txnId, { getId: () => `~${targetRoomId}:${txnId}` });
      const send = createDeferred<{ event_id: string }>();
      held.push(send);
      return send.promise;
    });
    return held;
  };

  const textBodies = (mx: ReturnType<typeof renderHarness>['mx']) =>
    mx.sendMessage.mock.calls
      .map((call) => call[1] as { msgtype?: string; body?: string })
      .filter((content) => content.msgtype === 'm.text')
      .map((content) => content.body);

  it('gives each text its own row at once while the one before it is still going out', async () => {
    const { api, mx, localEvents, restoreComposerFallbackForRoom } = renderHarness({
      threadId: '$thread',
    });
    const held = holdSends(mx, localEvents);

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'first' } });
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'second' } });
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'third' } });
    });

    // The client's queue sends them in this order; none waits for the server's answer.
    expect(textBodies(mx)).toEqual(['first', 'second', 'third']);
    expect(mocks.resetEditor).toHaveBeenCalledTimes(3);
    expect(api.hasActiveSendSession()).toBe(false);

    // All three fail: each keeps its row, and nothing comes back into the composer.
    await act(async () => {
      for (const [index, send] of held.entries()) {
        localEvents.get(`txn-${index}`)!.status = EventStatus.NOT_SENT;
        send.reject(new Error('offline'));
      }
      await Promise.resolve();
    });
    expect(mocks.restoreEditorContent).not.toHaveBeenCalled();
    expect(restoreComposerFallbackForRoom).not.toHaveBeenCalled();
    expect(mx.cancelPendingEvent).not.toHaveBeenCalled();
  });

  it('sends a text at once while an attachment waits for a retry of its failed upload', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const file = createFile('tide-table.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [prepErrorUpload(file)];

    // Send with only the failed file staged: it waits for its upload's Retry.
    await act(async () => {
      await api.startSendSession();
    });
    expect(api.hasActiveSendSession()).toBe(true);
    expect(mx.sendMessage).not.toHaveBeenCalled();

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'after the file' } });
    });
    expect(textBodies(mx)).toEqual(['after the file']);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
    });
    expect(mocks.resetEditor).toHaveBeenCalledTimes(1);

    // The retried upload resumes the waiting session, which sends the file once.
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    expect(mx.sendMessage.mock.calls[1]![1]).toMatchObject({ body: 'tide-table.txt' });
    expect(api.hasActiveSendSession()).toBe(false);
  });

  it('sends the texts held behind an upload in progress, in order, once that upload fails', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const file = createFile('tide-table.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];

    await act(async () => {
      await api.startSendSession();
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'one' } });
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'two' } });
    });
    // They follow the file, which is still uploading.
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.uploadsRef.current = [prepErrorUpload(file)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(textBodies(mx)).toEqual(['one', 'two']);
    expect(api.hasActiveSendSession()).toBe(true);
  });

  it('keeps the mid-turn mode of each text queued behind an upload', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const file = createFile('tide-table.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];

    await act(async () => {
      await api.startSendSession();
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'one', [MID_TURN_MODE_KEY]: 'queue' },
      });
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'two', [MID_TURN_MODE_KEY]: 'steer' },
      });
    });
    api.uploadsRef.current = [prepErrorUpload(file)];
    await act(async () => {
      await api.processSendSession();
    });

    const sent = mx.sendMessage.mock.calls.map((call) => call[1] as Record<string, unknown>);
    expect(sent.map((content) => [content.body, content[MID_TURN_MODE_KEY]])).toEqual([
      ['one', 'queue'],
      ['two', 'steer'],
    ]);
  });

  it('attaches io.mindroom.mid_turn to standalone uploads', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const file = createFile('harbour-map.png');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession({ midTurnMode: 'steer' });
    });

    const sent = mx.sendMessage.mock.calls.map((call) => call[1] as Record<string, unknown>);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      body: 'harbour-map.png',
      [MID_TURN_MODE_KEY]: 'steer',
    });
  });

  it('attaches io.mindroom.mid_turn to every event in an [upload, text] bundle', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const file = createFile('chart.pdf');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'Check this chart', [MID_TURN_MODE_KEY]: 'queue' },
      });
    });

    const sent = mx.sendMessage.mock.calls.map((call) => call[1] as Record<string, unknown>);
    expect(sent.map((content) => [content.body, content[MID_TURN_MODE_KEY]])).toEqual([
      ['chart.pdf', 'queue'],
      ['Check this chart', 'queue'],
    ]);
  });

  it('preserves io.mindroom.mid_turn on ordinary retry and lets an explicit menu pick override it', async () => {
    const { api, mx } = renderHarness({ threadId: '$thread' });
    const file = createFile('retry-photo.png');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];
    mx.sendMessage
      .mockRejectedValueOnce(new Error('first transient failure'))
      .mockRejectedValueOnce(new Error('second transient failure'));

    await act(async () => {
      await api.startSendSession({ midTurnMode: 'steer', explicitMidTurnMode: true });
    });
    expect(api.hasActiveSendSession()).toBe(true);

    // An ordinary click passes the default mode with explicitMidTurnMode: false -> keeps steer.
    await act(async () => {
      await api.startSendSession({ midTurnMode: 'auto', explicitMidTurnMode: false });
    });
    expect(api.hasActiveSendSession()).toBe(true);

    // An explicit menu pick on retry overrides steer with queue.
    await act(async () => {
      await api.startSendSession({ midTurnMode: 'queue', explicitMidTurnMode: true });
    });
    expect(api.hasActiveSendSession()).toBe(false);

    const sent = mx.sendMessage.mock.calls.map((call) => call[1] as Record<string, unknown>);
    expect(sent.map((content) => content[MID_TURN_MODE_KEY])).toEqual(['steer', 'steer', 'queue']);
  });
});

describe('openedThreadParkKey', () => {
  const room = {
    getThread: (id: string) =>
      id === '~!room:example.org:txn-1' ? { rootEvent: { getId: () => '$confirmed' } } : undefined,
    findEventById: () => undefined,
  } as never;
  const viewKey = (threadId: string) => JSON.stringify(['!room:example.org', threadId]);

  it("names the view of the thread by its root's confirmed ID once the root has one", () => {
    expect(
      openedThreadParkKey(room, '!room:example.org', '~!room:example.org:txn-1', [
        viewKey('$confirmed'),
      ])
    ).toBe(viewKey('$confirmed'));
  });

  it('names no view of a thread that has none mounted', () => {
    expect(openedThreadParkKey(room, '!room:example.org', '$event-0', [viewKey('$other')])).toBe(
      undefined
    );
  });
});

describe('useRoomInputSendSessionController in a fork draft', () => {
  const ref = { threadId: '$parent', eventId: '$point' };

  beforeEach(() => {
    mocks.resetEditor.mockReset();
    mocks.resetEditorHistory.mockReset();
    mocks.restoreEditorContent.mockReset();
  });

  it('sends the text as one new top-level message that carries the reference, and opens its thread', async () => {
    const onRoomMessageSent = vi.fn(() => true);
    const { api, mx } = renderHarness({ forkFrom: ref, onRoomMessageSent });

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Try Porto instead' } });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).toEqual({
      msgtype: 'm.text',
      body: 'Try Porto instead',
      ...threadForkContent(ref),
    });
    expect(onRoomMessageSent).toHaveBeenCalledWith('~!room:example.org:txn-0');
  });

  it('puts the reference on the root upload, and the caption joins the thread it opens', async () => {
    const onRoomMessageSent = vi.fn(() => true);
    const { api, mx } = renderHarness({ forkFrom: ref, onRoomMessageSent });
    const file = createFile('itinerary.pdf');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'With this plan' } });
    });

    expect(sentBodies(mx)).toEqual(['itinerary.pdf', 'With this plan']);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject(threadForkContent(ref));
    expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
    const caption = mx.sendMessage.mock.calls[1]![1] as Record<string, unknown>;
    expect(caption['m.relates_to']).toMatchObject({ rel_type: 'm.thread', event_id: '$event-0' });
    expect(caption).not.toHaveProperty('io.mindroom.fork');
    expect(onRoomMessageSent).toHaveBeenCalledTimes(1);
    expect(onRoomMessageSent).toHaveBeenCalledWith('$event-0');
  });

  it('keeps the reference on the event of a first message too large for one', async () => {
    const { api, mx } = renderHarness({ forkFrom: ref });
    const longBody = 'word '.repeat(10_000).trim();

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: longBody } });
    });

    const uploaded = parseLongTextJsonSidecar(await mx.uploadContent.mock.calls[0]![0].text());
    expect(uploaded).toMatchObject(threadForkContent(ref));
    const sent = mx.sendMessage.mock.calls[0]![1] as Record<string, unknown>;
    expect(sent).toMatchObject({ msgtype: 'm.file', ...threadForkContent(ref) });
    expect(sent).not.toHaveProperty('m.relates_to');
  });

  /** The bodies of the sent messages that carry the reference: the fork's start. */
  const forkStarts = (mx: ReturnType<typeof renderHarness>['mx']) =>
    mx.sendMessage.mock.calls
      .map((call) => call[1] as Record<string, unknown>)
      .filter((content) => 'io.mindroom.fork' in content)
      .map((content) => content.body);
  const relationOf = (mx: ReturnType<typeof renderHarness>['mx'], index: number) =>
    (mx.sendMessage.mock.calls[index]![1] as Record<string, unknown>)['m.relates_to'];

  it.each([
    ['joins the thread of', true],
    ['starts the fork after', false],
  ])(
    "holds a file back that %s an earlier message's send while another file uploads again",
    async (_what, earlierSent) => {
      const { api, mx, localEvents } = renderHarness({ forkFrom: ref });
      const earlier = createDeferred<{ event_id: string }>();
      mx.sendMessage.mockImplementationOnce(
        (targetRoomId: string, _content: unknown, txnId?: string) => {
          localEvents.set(txnId!, { getId: () => `~${targetRoomId}:${txnId}` });
          return earlier.promise;
        }
      );
      await act(async () => {
        await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Try Porto' } });
      });
      const photo = createFile('photo.png');
      const clip = createFile('clip.mp4');
      api.selectedFilesRef.current = [createUploadItem(photo), createUploadItem(clip)];
      api.uploadsRef.current = [successUpload(photo), prepErrorUpload(clip)];

      // The photo waits for the fork's start while the video's upload is retried.
      let sending!: Promise<void>;
      act(() => {
        sending = api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Look' } });
      });
      // Its content is built by now; it waits for the earlier message's ID.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      api.uploadsRef.current = [successUpload(photo), loadingUpload(clip)];
      await act(async () => {
        if (earlierSent) earlier.resolve({ event_id: '$porto' });
        else earlier.reject(new Error('offline'));
        await sending;
      });
      expect(sentBodies(mx)).toEqual(['Try Porto']);

      api.uploadsRef.current = [successUpload(photo), successUpload(clip)];
      await act(async () => {
        await api.processSendSession();
      });
      expect(sentBodies(mx)).toEqual(['Try Porto', 'photo.png', 'clip.mp4', 'Look']);
      const markers = mx.sendMessage.mock.calls.map(
        (call) => (call[1] as Record<string, unknown>)['io.mindroom.submission']
      );
      const { id } = markers[1] as { id: string };
      expect(markers.slice(1)).toEqual([
        { id, more: true },
        { id, more: true },
        { id, more: false },
      ]);
      const thread = earlierSent ? '$porto' : '$event-0';
      expect(forkStarts(mx)).toEqual(earlierSent ? ['Try Porto'] : ['Try Porto', 'photo.png']);
      if (earlierSent) {
        expect(relationOf(mx, 1)).toMatchObject({ rel_type: 'm.thread', event_id: thread });
      } else {
        expect(relationOf(mx, 1)).toBeUndefined();
      }
      expect(relationOf(mx, 2)).toMatchObject({ rel_type: 'm.thread', event_id: thread });
      expect(relationOf(mx, 3)).toMatchObject({ rel_type: 'm.thread', event_id: thread });
    }
  );

  it('joins a message sent while the root still uploads to the fork that root starts', async () => {
    const onRoomMessageSent = vi.fn(() => true);
    const { api, mx } = renderHarness({ forkFrom: ref, onRoomMessageSent });
    const file = createFile('itinerary.pdf');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'With this plan' } });
    });
    // The draft is still open with nothing sent: another message waits behind the first.
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'And Braga' } });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/itinerary.pdf' });
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(mx.sendMessage).toHaveBeenCalledTimes(3));
    expect(sentBodies(mx)).toEqual(['itinerary.pdf', 'With this plan', 'And Braga']);
    expect(forkStarts(mx)).toEqual(['itinerary.pdf']);
    expect(relationOf(mx, 2)).toMatchObject({ rel_type: 'm.thread', event_id: '$event-0' });
    expect(onRoomMessageSent.mock.calls).toEqual([['$event-0']]);
  });

  it('joins a message typed while the root waits to be sent again to the fork its caption started', async () => {
    const onRoomMessageSent = vi.fn(() => true);
    const { api, mx } = renderHarness({ forkFrom: ref, onRoomMessageSent });
    const file = createFile('itinerary.pdf');
    api.selectedFilesRef.current = [createUploadItem(file)];
    // The root's upload failed: the caption goes on alone and starts the fork.
    api.uploadsRef.current = [prepErrorUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'With this plan' } });
    });
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'And Braga' } });
    });

    expect(sentBodies(mx)).toEqual(['With this plan', 'And Braga']);
    expect(forkStarts(mx)).toEqual(['With this plan']);
    expect(relationOf(mx, 1)).toMatchObject({ rel_type: 'm.thread', event_id: '$event-0' });
    expect(onRoomMessageSent.mock.calls).toEqual([['~!room:example.org:txn-0']]);
  });

  it('joins a root sent again after its send failed to the fork its caption started', async () => {
    const { api, mx } = renderHarness({ forkFrom: ref, onRoomMessageSent: () => true });
    const file = createFile('itinerary.pdf');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];
    mx.sendMessage.mockRejectedValueOnce(new Error('root send failed'));
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'With this plan' } });
    });
    // The root's send failed; the caption went on alone and started the fork.
    expect(sentBodies(mx)).toEqual(['itinerary.pdf', 'With this plan']);
    expect(relationOf(mx, 1)).toBeUndefined();
    expect(mx.sendMessage.mock.calls[1]![1]).toMatchObject(threadForkContent(ref));

    // Send again.
    await act(async () => {
      await api.startSendSession();
    });

    expect(sentBodies(mx)).toEqual(['itinerary.pdf', 'With this plan', 'itinerary.pdf']);
    expect(mx.sendMessage.mock.calls[2]![1]).not.toHaveProperty('io.mindroom.fork');
    expect(relationOf(mx, 2)).toMatchObject({ rel_type: 'm.thread', event_id: '$event-0' });
    expect(api.hasActiveSendSession()).toBe(false);
  });

  it("puts a caption that fails before it has a row back into the draft's own text, not the thread's", async () => {
    const { api, mx, restoreComposerFallbackForRoom, unmount } = renderHarness({ forkFrom: ref });
    mx.uploadContent.mockRejectedValueOnce(new Error('offline'));
    let sending!: Promise<void>;
    act(() => {
      sending = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'word '.repeat(10_000).trim() },
      });
    });
    unmount();
    await act(async () => {
      await sending;
    });

    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(restoreComposerFallbackForRoom).toHaveBeenCalledWith(
      '!room:example.org',
      expect.anything(),
      'fork:$parent:$point'
    );
  });

  it('writes room_id for a cross-room fork and omits room_id when ref.roomId matches the target room', async () => {
    const crossRef = { roomId: '!alpha:example.org', threadId: '$parent', eventId: '$point' };
    const cross = renderHarness({ forkFrom: crossRef, onRoomMessageSent: () => true });
    await act(async () => {
      await cross.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Cross room' } });
    });
    expect(cross.mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      'io.mindroom.fork': {
        room_id: '!alpha:example.org',
        thread_id: '$parent',
        event_id: '$point',
      },
    });

    const sameRef = { roomId: '!room:example.org', threadId: '$parent', eventId: '$point' };
    const same = renderHarness({ forkFrom: sameRef, onRoomMessageSent: () => true });
    await act(async () => {
      await same.api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Same room' } });
    });
    expect(
      (same.mx.sendMessage.mock.calls[0]![1] as Record<string, unknown>)['io.mindroom.fork']
    ).toEqual({
      thread_id: '$parent',
      event_id: '$point',
    });
  });
});

describe('useRoomInputSendSessionController submission markers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const markerOf = (mx: ReturnType<typeof renderHarness>['mx'], index: number) =>
    (mx.sendMessage.mock.calls[index]![1] as Record<string, unknown>)['io.mindroom.submission'];

  it('marks the files and the caption of one send as one submission the caption ends', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), successUpload(second)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'What are these?' } });
    });

    expect(sentBodies(mx)).toEqual(['first.png', 'second.png', 'What are these?']);
    const id = (markerOf(mx, 0) as { id: string }).id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect([markerOf(mx, 0), markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      { id, more: true },
      { id, more: true },
      { id, more: false },
    ]);
  });

  it('holds the files while one uploads, and marks what goes out once its upload fails', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    const third = createFile('third.png');
    api.selectedFilesRef.current = [first, second, third].map((file) => createUploadItem(file));
    api.uploadsRef.current = [successUpload(first), loadingUpload(second), successUpload(third)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'What are these?' } });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.uploadsRef.current = [successUpload(first), prepErrorUpload(second), successUpload(third)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'third.png', 'What are these?']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      { id, more: true },
      { id, more: true },
      { id, more: false },
    ]);

    // The retried file goes after the caption and ends the submission again.
    api.uploadsRef.current = [successUpload(first), successUpload(second), successUpload(third)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'third.png', 'What are these?', 'second.png']);
    expect(markerOf(mx, 3)).toEqual({ id, more: false });
  });

  it('ends the submission with the caption when the root fails to send, and the root after it', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), successUpload(second)];
    mx.sendMessage.mockRejectedValueOnce(new Error('offline'));

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption']);
    const { id } = markerOf(mx, 1) as { id: string };
    expect(markerOf(mx, 1)).toEqual({ id, more: false });

    await act(async () => {
      await api.startSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption', 'first.png', 'second.png']);
    expect([markerOf(mx, 2), markerOf(mx, 3)]).toEqual([
      { id, more: true },
      { id, more: false },
    ]);
  });

  it('ends the submission with the caption when the root upload fails, and the files after its retry', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [prepErrorUpload(first), successUpload(second)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(sentBodies(mx)).toEqual(['Caption']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect(markerOf(mx, 0)).toEqual({ id, more: false });

    api.uploadsRef.current = [successUpload(first), successUpload(second)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['Caption', 'first.png', 'second.png']);
    expect([markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      { id, more: true },
      { id, more: false },
    ]);
  });

  // A file dropped on a closed board has no card to start its upload: it goes once that starts.
  it('sends the ready root while another file has not started uploading', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), { file: second, status: UploadStatus.Idle }];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(sentBodies(mx)).toEqual(['first.png']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect(markerOf(mx, 0)).toEqual({ id, more: true });

    api.uploadsRef.current = [successUpload(second)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'second.png', 'Caption']);
    expect([markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      { id, more: true },
      { id, more: false },
    ]);
  });

  it('holds a built file back while another file it waits for uploads again', async () => {
    const photoBuild = createDeferred<IContent>();
    const { api, mx } = renderHarness({
      buildUploadMessageContent: (fileItem, mxc) =>
        fileItem.file.name === 'photo.png' ? photoBuild.promise : buildFileContent(fileItem, mxc),
    });
    const photo = createFile('photo.png');
    const clip = createFile('clip.mp4');
    api.selectedFilesRef.current = [createUploadItem(photo), createUploadItem(clip)];
    api.uploadsRef.current = [successUpload(photo), prepErrorUpload(clip)];

    let sending!: Promise<void>;
    act(() => {
      sending = api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Look' } });
    });
    // The video's upload is retried while the photo's content builds.
    api.uploadsRef.current = [successUpload(photo), loadingUpload(clip)];
    await act(async () => {
      photoBuild.resolve({
        msgtype: 'm.image',
        body: 'photo.png',
        url: 'mxc://mindroom/photo.png',
      });
      await sending;
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(api.hasActiveSendSession()).toBe(true);

    api.uploadsRef.current = [successUpload(photo), successUpload(clip)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['photo.png', 'clip.mp4', 'Look']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      { id, more: true },
      { id, more: true },
      { id, more: false },
    ]);
  });

  it('sends the rest of a submission once a file still uploading is removed', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), loadingUpload(second)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.selectedFilesRef.current = api.selectedFilesRef.current.filter(
      (item) => item.file !== second
    );
    api.sendSessionUploadItemsRef.current = api.sendSessionUploadItemsRef.current.filter(
      (item) => item.file !== second
    );
    api.uploadsRef.current = [successUpload(first)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1)]).toEqual([
      { id, more: true },
      { id, more: false },
    ]);
  });

  it('sends a text without attachments unmarked', async () => {
    const { api, mx } = renderHarness();

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'hello' } });
    });

    expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty('io.mindroom.submission');
  });

  it('marks a caption too large for one event in its sidecar and on its preview', async () => {
    const { api, mx } = renderHarness();
    const file = createFile('report.pdf');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];
    const longBody = 'word '.repeat(10_000).trim();

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: longBody } });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(2);
    const { id } = markerOf(mx, 0) as { id: string };
    expect(markerOf(mx, 0)).toEqual({ id, more: true });
    const preview = mx.sendMessage.mock.calls[1]![1] as Record<string, unknown>;
    expect(preview).toMatchObject({
      msgtype: 'm.file',
      'io.mindroom.long_text': { version: 2 },
      'io.mindroom.submission': { id, more: false },
    });
    // MindRoom reads the sidecar's content in place of the preview's.
    const uploaded = parseLongTextJsonSidecar(await mx.uploadContent.mock.calls[0]![0].text());
    expect(uploaded).toMatchObject({
      body: longBody,
      'io.mindroom.submission': { id, more: false },
    });
  });
});

describe('useRoomInputSendSessionController root thread model stamping', () => {
  const pick = threadModelContent('@router:example.org', 'DEV1', 'sonnet@high');

  const onceDraft = () => {
    let remaining: ThreadModelContent | undefined = pick;
    return vi.fn(() => {
      const next = remaining;
      remaining = undefined;
      return next;
    });
  };

  it('stamps plain text root once and leaves subsequent sends unstamped', async () => {
    const takeRootModelDraft = onceDraft();
    const { api, mx } = renderHarness({ takeRootModelDraft });

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'first' } });
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'second' } });
    });

    expect(takeRootModelDraft).toHaveBeenCalledTimes(2);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'first',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
    expect(mx.sendMessage.mock.calls[1]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
  });

  it('stamps long text on both its preview event and sidecar', async () => {
    const takeRootModelDraft = onceDraft();
    const { api, mx } = renderHarness({ takeRootModelDraft });
    const longBody = 'word '.repeat(10_000).trim();

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: longBody } });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      msgtype: 'm.file',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
    const sidecar = parseLongTextJsonSidecar(await mx.uploadContent.mock.calls[0]![0].text());
    expect(sidecar).toMatchObject({
      body: longBody,
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
  });

  it('stamps only the first upload when sending multiple uploads with a caption', async () => {
    const takeRootModelDraft = onceDraft();
    const { api, mx } = renderHarness({ takeRootModelDraft });
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), successUpload(second)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(3);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'first.png',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
    expect(mx.sendMessage.mock.calls[1]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
    expect(mx.sendMessage.mock.calls[2]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
  });

  it('stamps the caption if the staged upload fails and is removed before sending', async () => {
    const takeRootModelDraft = onceDraft();
    const { api, mx } = renderHarness({ takeRootModelDraft });
    const file = createFile('broken.png');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Fallback root' } });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.selectedFilesRef.current = [];
    api.sendSessionUploadItemsRef.current = [];
    api.uploadsRef.current = [];
    await act(async () => {
      await api.processSendSession();
    });

    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
      body: 'Fallback root',
      [THREAD_MODEL_KEY]: pick[THREAD_MODEL_KEY],
    });
  });

  it.each(['!help', ' /schedule tomorrow'])(
    'does not consume or stamp command caption %s sent with an attachment',
    async (commandBody) => {
      const takeRootModelDraft = onceDraft();
      const { api, mx } = renderHarness({ takeRootModelDraft });
      const file = createFile('photo.png');
      api.selectedFilesRef.current = [createUploadItem(file)];
      api.uploadsRef.current = [successUpload(file)];

      await act(async () => {
        await api.startSendSession({ textContent: { msgtype: 'm.text', body: commandBody } });
      });

      expect(takeRootModelDraft).not.toHaveBeenCalled();
      expect(mx.sendMessage).toHaveBeenCalledTimes(2);
      expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
      expect(mx.sendMessage.mock.calls[1]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
    }
  );

  it('does not consume or stamp a command caption if its staged upload is removed before sending', async () => {
    const takeRootModelDraft = onceDraft();
    const { api, mx } = renderHarness({ takeRootModelDraft });
    const file = createFile('broken.png');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: '!help' } });
    });
    expect(takeRootModelDraft).not.toHaveBeenCalled();

    api.selectedFilesRef.current = [];
    api.sendSessionUploadItemsRef.current = [];
    api.uploadsRef.current = [];
    await act(async () => {
      await api.processSendSession();
    });

    expect(takeRootModelDraft).not.toHaveBeenCalled();
    expect(mx.sendMessage).toHaveBeenCalledTimes(1);
    expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
  });

  it.each(['!model fast', '  !help', '/schedule tomorrow', ' /status'])(
    'does not consume or stamp command %s',
    async (commandBody) => {
      const takeRootModelDraft = onceDraft();
      const { api, mx } = renderHarness({ takeRootModelDraft });

      await act(async () => {
        await api.startSendSession({ textContent: { msgtype: 'm.text', body: commandBody } });
      });

      expect(takeRootModelDraft).not.toHaveBeenCalled();
      expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
    }
  );

  it.each(['m.notice', 'm.emote'])(
    'does not consume or stamp non-m.text message (%s)',
    async (msgtype) => {
      const takeRootModelDraft = onceDraft();
      const { api, mx } = renderHarness({ takeRootModelDraft });

      await act(async () => {
        await api.startSendSession({ textContent: { msgtype, body: 'announcement' } });
      });

      expect(takeRootModelDraft).not.toHaveBeenCalled();
      expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
    }
  );

  it('does not consume or stamp replies, existing threads, or forks', async () => {
    for (const opts of [
      {
        replyDraft: {
          userId: '@other:example.org',
          eventId: '$msg',
          body: 'hi',
          formattedBody: undefined,
        },
      },
      { threadId: '$thread' },
      { forkFrom: { roomId: '!room:example.org', threadId: '$orig', eventId: '$ev' } },
    ]) {
      const takeRootModelDraft = onceDraft();
      const { api, mx } = renderHarness({ ...opts, takeRootModelDraft });

      await act(async () => {
        await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'hello' } });
      });

      expect(takeRootModelDraft).not.toHaveBeenCalled();
      expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty(THREAD_MODEL_KEY);
    }
  });
});

describe('useRoomInputSendSessionController detached handoff invariants', () => {
  it('parks a post-unmount startSendSession so a mounted composer for that key adopts it', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('post-unmount.png');
    const item = createUploadItem(file);
    api.sendSessionUploadItemsRef.current = [item];
    api.uploadsRef.current = [loadingUpload(file)];
    unmount();

    const reopened = mountAgain();
    expect(reopened.current().joinedSendPending).toBe(false);

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'dictated caption' },
        batch: { fileItems: [item] },
        composerContext: { roomId: '!room:example.org', threadId: undefined },
        composerAlreadyReset: true,
      });
    });
    expect(reopened.current().joinedSendPending).toBe(true);

    reopened.api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/post-unmount.png' });
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(sentBodies(mx)).toEqual(['post-unmount.png', 'dictated caption'])
    );
  });

  it('excludes already-enrolled files when starting a non-batch send on the same composer', async () => {
    const { api, mx, changeThread, current } = renderHarness({ threadId: '$threadA' });
    const fileA = createFile('thread-a.png');
    const itemA = createUploadItem(fileA);
    api.selectedFilesRef.current = [itemA];
    api.sendSessionUploadItemsRef.current = [itemA];
    api.uploadsRef.current = [successUpload(fileA)];

    changeThread('$threadB');
    await act(async () => {
      await current().startSendSession({
        textContent: { msgtype: 'm.text', body: 'thread B only' },
      });
    });
    expect(sentBodies(mx)).toEqual(['thread B only']);
  });

  it('isolates an off-context background send on a fresh slot while another thread sends', async () => {
    const { mx, changeThread, current } = renderHarness({ threadId: '$threadA' });
    const fileB = createFile('thread-b.png');
    changeThread('$threadB');
    current().selectedFilesRef.current = [createUploadItem(fileB)];
    current().uploadsRef.current = [loadingUpload(fileB)];
    await act(async () => {
      await current().startSendSession();
    });

    await act(async () => {
      await current().startSendSession({
        textContent: { msgtype: 'm.text', body: 'from thread A' },
        context: {
          roomId: '!room:example.org',
          room: { roomId: '!room:example.org', getEventForTxnId: mx.getEventForTxnId } as never,
          threadId: '$threadA',
          replyDraft: undefined,
          threadingEnabled: true,
          signalBridgedRoom: false,
        },
        composerContext: { roomId: '!room:example.org', threadId: '$threadA' },
        composerAlreadyReset: true,
      });
    });
    expect(sentBodies(mx)).toEqual(['from thread A']);
    expect(current().hasActiveSendSession()).toBe(true);
  });

  it('guards upload sends with beforeSend and clears the session when refused', async () => {
    const { api, mx } = renderHarness();
    const file = createFile('blocked.png');
    const item = createUploadItem(file);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'caption' },
        batch: { fileItems: [item] },
        beforeSend: () => false,
        composerAlreadyReset: true,
      });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(api.hasActiveSendSession()).toBe(false);
  });

  it('does not grab files staged after Finish & Send when batch has an empty fileItems list', async () => {
    const { api, mx } = renderHarness();
    const laterFile = createFile('next-message.png');
    api.selectedFilesRef.current = [createUploadItem(laterFile)];
    api.uploadsRef.current = [successUpload(laterFile)];

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'dictated only' },
        batch: { fileItems: [] },
        composerAlreadyReset: true,
      });
    });
    expect(sentBodies(mx)).toEqual(['dictated only']);
    expect(api.selectedFilesRef.current.map((item) => item.file)).toEqual([laterFile]);
  });

  it('invokes onTextConsumed only when text is handed off to Matrix, restored to fallback, or an attachment-only send completes', async () => {
    const { api, mx, restoreComposerFallbackForRoom } = renderHarness();

    // 1. Pending attachment: startSendSession resolves while upload is loading; onTextConsumed waits until text sends.
    const file = createFile('pending.png');
    const item = createUploadItem(file);
    api.selectedFilesRef.current = [item];
    api.uploadsRef.current = [loadingUpload(file)];
    const onConsumedDelivered = vi.fn();
    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'caption after upload' },
        batch: { fileItems: [item] },
        composerFallback: [
          { type: 'paragraph', children: [{ text: 'caption after upload' }] },
        ] as never,
        composerAlreadyReset: true,
        onTextConsumed: onConsumedDelivered,
      });
    });
    expect(api.hasActiveSendSession()).toBe(true);
    expect(onConsumedDelivered).not.toHaveBeenCalled();

    // 2. Queued send behind the active upload: startSendSession resolves immediately; onTextConsumed waits too.
    const onConsumedQueued = vi.fn();
    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'queued behind upload' },
        batch: { fileItems: [] },
        composerFallback: [
          { type: 'paragraph', children: [{ text: 'queued behind upload' }] },
        ] as never,
        composerAlreadyReset: true,
        onTextConsumed: onConsumedQueued,
      });
    });
    expect(onConsumedQueued).not.toHaveBeenCalled();

    // Complete upload -> both the caption and the queued text deliver, invoking each callback once.
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(file), { mxc: 'mxc://mindroom/pending.png' });
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(sentBodies(mx)).toEqual([
        'pending.png',
        'caption after upload',
        'queued behind upload',
      ])
    );
    expect(onConsumedDelivered).toHaveBeenCalledTimes(1);
    expect(onConsumedQueued).toHaveBeenCalledTimes(1);

    // 3. Refused beforeSend restores composerFallback and invokes onTextConsumed once.
    const blockedFile = createFile('refused.png');
    const blockedItem = createUploadItem(blockedFile);
    api.selectedFilesRef.current = [blockedItem];
    api.uploadsRef.current = [loadingUpload(blockedFile)];
    const onConsumedFallback = vi.fn();
    const fallbackDoc = [{ type: 'paragraph', children: [{ text: 'restored caption' }] }] as never;
    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'restored caption' },
        batch: { fileItems: [blockedItem] },
        composerFallback: fallbackDoc,
        composerAlreadyReset: true,
        beforeSend: () => false,
        onTextConsumed: onConsumedFallback,
      });
    });
    expect(onConsumedFallback).not.toHaveBeenCalled();
    api.uploadsRef.current = [successUpload(blockedFile)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(blockedFile), {
        mxc: 'mxc://mindroom/refused.png',
      });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onConsumedFallback).toHaveBeenCalledExactlyOnceWith(fallbackDoc));
    expect(mocks.restoreEditorContent).toHaveBeenCalledWith(expect.anything(), fallbackDoc);
    expect(restoreComposerFallbackForRoom).not.toHaveBeenCalled();

    // 4. Attachment-only send (textContent undefined): invokes onTextConsumed once the upload finishes.
    const fileOnly = createFile('only.png');
    const itemOnly = createUploadItem(fileOnly);
    api.selectedFilesRef.current = [itemOnly];
    api.uploadsRef.current = [loadingUpload(fileOnly)];
    const onConsumedNoText = vi.fn();
    await act(async () => {
      await api.startSendSession({
        textContent: undefined,
        batch: { fileItems: [itemOnly] },
        composerAlreadyReset: true,
        onTextConsumed: onConsumedNoText,
      });
    });
    expect(onConsumedNoText).not.toHaveBeenCalled();
    api.uploadsRef.current = [successUpload(fileOnly)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(fileOnly), { mxc: 'mxc://mindroom/only.png' });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onConsumedNoText).toHaveBeenCalledTimes(1));
  });

  it.each([
    { label: 'ordinary 413 + caption', paste: false, caption: 'dictated caption', released: true },
    { label: 'ordinary 413 without caption', paste: false, caption: undefined, released: true },
    {
      label: 'paste 413 + caption',
      paste: true,
      caption: 'dictated paste caption',
      released: false,
    },
  ])('batch 413 handoff: $label', async ({ paste, caption, released }) => {
    const { api, mx } = renderHarness();
    const file = createFile(paste ? 'mindroom-paste-a3f19c.txt' : 'huge.log');
    const item = paste ? createPasteUploadItem(file) : createUploadItem(file);
    const err413 = new MatrixError({ errcode: 'M_TOO_LARGE', error: 'too big' }, 413);
    const onConsumed = vi.fn();

    api.selectedFilesRef.current = [item];
    api.sendSessionUploadItemsRef.current = [item];
    api.sendSessionFilesRef.current = [file];
    api.uploadsRef.current = [{ file, status: UploadStatus.Error, error: err413 }];

    await act(async () => {
      await api.startSendSession({
        textContent: caption ? { msgtype: 'm.text', body: caption } : undefined,
        batch: { fileItems: [item] },
        composerAlreadyReset: true,
        onTextConsumed: onConsumed,
      });
    });

    expect(sentBodies(mx)).toEqual(caption ? [caption] : []);
    expect(api.selectedFilesRef.current).toEqual([item]);
    if (released) {
      expect(api.clearEnrollment).toHaveBeenCalledWith([file]);
      expect(api.sendSessionFilesRef.current).toEqual([]);
      expect(onConsumed).toHaveBeenCalledTimes(1);
    } else {
      expect(api.clearEnrollment).not.toHaveBeenCalledWith([file]);
      expect(api.sendSessionFilesRef.current).toEqual([file]);
    }
  });
});
