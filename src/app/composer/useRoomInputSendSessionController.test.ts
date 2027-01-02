import React, { MutableRefObject, useEffect, useId, useMemo, useRef } from 'react';
import {
  THREAD_MODEL_KEY,
  threadModelContent,
  type ThreadModelContent,
} from '../matrix/protocol/threadModel';
import { act, create } from 'react-test-renderer';
import type { Descendant } from 'slate';
import { EventStatus, IContent, MatrixError, RelationType, type MatrixClient } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { getDefaultStore } from 'jotai';
import {
  composerUploadItemsAtom,
  IReplyDraft,
  threadViewVoiceComposersAtom,
} from './roomInputDrafts';
import { roomUploadAtomFamily, updateClaimedItem } from './roomInputAttachmentState';
import { claimPendingUpload, type PendingUploadSend } from './pendingUploadSend';
import { settleUploadDraft } from './recoverUploadDraft';
import { closeClient, markClientDeactivated } from '../matrix/client/closeClient';
import { liveTabWouldLoseWork } from '../ui/liveTabWork';
import {
  ConversationDraftViewContext,
  ConversationViewContext,
  createComposerWorkSignal,
} from '../navigation/conversationView';
import { TUploadItem, Upload, UploadStatus } from '../matrix/state/upload';
import { TUploadContent, toMatrixUploadError } from '../matrix/matrix';
import {
  claimAttachmentBatch,
  isAttachmentClaimed,
  type RoomInputAttachmentAccess,
} from './roomInputAttachmentAccess';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import { parseLongTextJsonSidecar } from '../matrix/protocol/longText';
import { threadForkContent, type ThreadForkRef } from '../event-store/threads/threadFork';
import { deferred as createDeferred } from '../threads/open/test-utils/deferred';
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

const refresh = vi.hoisted(() => ({ revision: 0 }));

// Model Fast Refresh discarding memo caches while preserving mounted state.
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  const useMemo: typeof react.useMemo = (factory, deps) =>
    react.useMemo(factory, deps && [...deps, refresh.revision]);
  return { ...react, useMemo };
});

vi.mock('../editor/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/utils')>()),
  resetEditor: mocks.resetEditor,
  resetEditorHistory: mocks.resetEditorHistory,
  restoreEditorContent: mocks.restoreEditorContent,
}));

type HarnessApi = {
  selectedFilesRef: MutableRefObject<TUploadItem[]>;
  claim: (items: TUploadItem[], uploads?: Upload[]) => ReturnType<typeof claimAttachmentBatch>;
  remove: (file: TUploadContent) => void;
  uploadsRef: MutableRefObject<Upload[]>;
  mountedRef: MutableRefObject<boolean>;
  hasActiveSendSession: () => boolean;
  joinedSendPending: boolean;
  startSendSession: (options?: StartRoomInputSendSessionOptions) => Promise<void>;
  processSendSession: () => Promise<void>;
};

const createFile = (name: string) => new File(['content'], name, { type: 'text/plain' });

const enrolledFiles = ({ selectedFilesRef }: HarnessApi) =>
  selectedFilesRef.current.filter((item) => isAttachmentClaimed(item)).map(({ file }) => file);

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

const relationOf = (mx: { sendMessage: Mock }, index: number) =>
  (mx.sendMessage.mock.calls[index]![1] as Record<string, unknown>)['m.relates_to'];

const threadFallback = (root: string) => ({
  'm.in_reply_to': { event_id: root },
  event_id: root,
  rel_type: 'm.thread',
  is_falling_back: true,
});

const plainReplyDraft: IReplyDraft = {
  userId: '@alice:example.org',
  eventId: '$reply',
  body: 'Original reply',
};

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
  roomId = '!room:example.org',
  buildUploadMessageContent = buildFileContent,
}: {
  onReady: (api: HarnessApi) => void;
  onRoomMessageSent?: (eventId: string) => boolean | void;
  mx: {
    getUserId: () => string;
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
  roomId?: string;
  buildUploadMessageContent?: BuildUploadMessageContent;
}) => {
  const store = getDefaultStore();
  const board = composerUploadItemsAtom('!send-harness:example.org', useId());
  const selectedFilesRef = useMemo<MutableRefObject<TUploadItem[]>>(
    () => ({
      get current() {
        return store.get(board);
      },
      set current(items) {
        store.set(board, { type: 'RESET' });
        store.set(board, { type: 'PUT', item: items });
      },
    }),
    [board, store]
  );
  const uploadsRef = useRef<Upload[]>([]);
  const mountedRef = useRef(true);
  const attachments = useMemo<RoomInputAttachmentAccess>(() => {
    const access: RoomInputAttachmentAccess = {
      board,
      snapshot: (targetRoomId, unclaimedOnly = targetRoomId === undefined) => ({
        staged: unclaimedOnly
          ? selectedFilesRef.current.filter((item) => !isAttachmentClaimed(item))
          : selectedFilesRef.current,
      }),
      upload: (file) => uploadsRef.current.find((upload) => upload.file === file),
      append: (_roomId, items, scope) =>
        store.set(board, {
          type: 'PUT',
          item: items,
          from: scope?.from?.rows,
          accepted: scope?.accepted,
        }),
      claim: (items) => claimAttachmentBatch(getDefaultStore(), items, access),
      protectPasteItems: () => () => {},
      subscribe: () => () => {},
      release: (_roomId, files) => store.set(board, { type: 'DETACH', files }),
      remove: (_roomId, files, reason) => {
        store.set(board, { type: reason === 'acknowledged' ? 'DETACH' : 'WITHDRAW', files });
        uploadsRef.current = uploadsRef.current.filter((item) => !files.includes(item.file));
      },
    };
    return access;
  }, [board, selectedFilesRef, store]);

  const controller = useRoomInputSendSessionController({
    mx: mx as never,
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
  });

  useEffect(() => {
    onReady({
      selectedFilesRef,
      uploadsRef,
      mountedRef,
      claim: (items, uploads) => {
        if (uploads) uploadsRef.current = uploads;
        return attachments.claim(items);
      },
      remove: (file) => attachments.remove(roomId, [file]),
      ...controller,
    });
  }, [attachments, controller, onReady, roomId, selectedFilesRef]);

  return null;
};

const claimTestUpload = (
  key: string,
  mx: Parameters<typeof TestHarness>[0]['mx'],
  items: TUploadItem[],
  onFinish: Parameters<typeof claimPendingUpload>[4],
  recovery?: Pick<PendingUploadSend, 'captionDraft' | 'rollback'>
) =>
  claimPendingUpload(
    getDefaultStore(),
    key,
    mx as never,
    {
      room: { roomId: '!room:example.org' } as never,
      batch: claimAttachmentBatch(getDefaultStore(), items),
      ...recovery,
    },
    onFinish
  );

const renderHarness = (
  options: {
    threadId?: string;
    appThread?: boolean;
    threadingEnabled?: boolean;
    forkFrom?: ThreadForkRef;
    onRoomMessageSent?: (eventId: string) => boolean | void;
    takeRootModelDraft?: (room: any) => ThreadModelContent | undefined;
    replyDraft?: Parameters<typeof TestHarness>[0]['replyDraft'];
    buildUploadMessageContent?: BuildUploadMessageContent;
  } = {}
) => {
  let sentEvents = 0;
  let transactionIds = 0;
  const localEvents = new Map<string, { getId: () => string; status?: EventStatus }>();
  const mx = {
    getUserId: () => '@me:example.org',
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
    threadingEnabled: options.threadingEnabled,
    clearReplyDraft,
    restoreComposerFallbackForRoom,
    onRoomMessageSent: options.onRoomMessageSent,
    forkFrom: options.forkFrom,
    takeRootModelDraft: options.takeRootModelDraft,
    buildUploadMessageContent: options.buildUploadMessageContent,
    onReady: (nextApi: HarnessApi) => {
      api = nextApi;
    },
  };

  const composerWork = createComposerWorkSignal();
  const show = (threadId?: string) => {
    const input = React.createElement(TestHarness, { ...props, threadId });
    return options.appThread
      ? React.createElement(
          ConversationViewContext,
          { value: 'full' },
          React.createElement(
            ConversationDraftViewContext,
            { value: { view: threadId, composerWork } },
            input
          )
        )
      : input;
  };
  act(() => {
    renderer = create(show(options.threadId));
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
      act(() => renderer.update(show(threadId)));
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
    unmount: ({ syncCommit = false } = {}) => {
      api.mountedRef.current = false;
      if (syncCommit) {
        const syncRenderer = renderer as typeof renderer & {
          unstable_flushSync: (callback: () => void) => void;
        };
        syncRenderer.unstable_flushSync(() => renderer.unmount());
      } else {
        act(() => renderer.unmount());
      }
    },
    /** Mounts the composer of a thread's own view (the thread column) for `threadId`. */
    mountThreadView: (threadId: string) => {
      let view!: HarnessApi;
      let viewRenderer!: ReturnType<typeof create>;
      act(() => {
        viewRenderer = create(
          React.createElement(
            ConversationViewContext,
            { value: 'thread-view' },
            React.createElement(TestHarness, {
              ...props,
              threadId,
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

  it('hands a stalled send to its already mounted thread when the room composer unmounts', async () => {
    const store = getDefaultStore();
    const { api, mx, unmount, mountThreadView } = renderHarness({ onRoomMessageSent: () => true });
    const root = createFile('root.txt');
    const child = createFile('child.txt');
    api.selectedFilesRef.current = [createUploadItem(root), createUploadItem(child)];
    api.uploadsRef.current = [successUpload(root), successUpload(child)];
    mx.sendMessage
      .mockResolvedValueOnce({ event_id: '$root' })
      .mockRejectedValueOnce(new Error('follow-up send failed'));
    await act(async () => {
      await api.startSendSession();
    });
    expect(sentBodies(mx)).toEqual(['root.txt', 'child.txt']);
    expect(api.hasActiveSendSession()).toBe(true);

    const thread = mountThreadView('$root');
    thread.api.uploadsRef.current = [successUpload(child)];
    store.set(threadViewVoiceComposersAtom, [
      { key: JSON.stringify(['!room:example.org', '$root']), view: 'column' },
    ]);
    // Show in full commits the unmount without draining ordinary updates as act would.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    try {
      unmount({ syncCommit: true });
      await Promise.resolve();
      expect(thread.api.hasActiveSendSession()).toBe(true);
      await vi.waitFor(() => expect(thread.current().joinedSendPending).toBe(true));
    } finally {
      vi.unstubAllGlobals();
      store.set(threadViewVoiceComposersAtom, []);
    }

    expect(thread.api.selectedFilesRef.current.map((item) => item.file.name)).toEqual([
      'child.txt',
    ]);
    await act(async () => {
      await thread.current().startSendSession();
    });
    expect(sentBodies(mx)).toEqual(['root.txt', 'child.txt', 'child.txt']);
    expect(relationOf(mx, 2)).toEqual(threadFallback('$root'));
    expect(thread.current().joinedSendPending).toBe(false);
    thread.unmount();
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

  it('sends B independently of an uploading A and never picks up a staged file in C', async () => {
    const { api, mx, changeThread, current, unmount } = renderHarness({
      appThread: true,
      threadId: '$a',
    });
    const slow = createFile('slow-in-a.txt');
    api.selectedFilesRef.current = [createUploadItem(slow)];
    api.uploadsRef.current = [loadingUpload(slow)];
    await act(async () => {
      await api.startSendSession();
    });

    changeThread('$b');
    api.selectedFilesRef.current = [];
    await act(async () => {
      await current().startSendSession({ textContent: { msgtype: 'm.text', body: 'text in B' } });
    });
    const sentBeforeAUploads = sentBodies(mx);

    changeThread('$c');
    const own = createFile('unsent-in-c.txt');
    api.selectedFilesRef.current = [createUploadItem(own)];
    api.uploadsRef.current = [successUpload(slow), successUpload(own)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(slow), { mxc: 'mxc://mindroom/slow' });
    });
    expect(sentBeforeAUploads).toEqual(['text in B']);
    expect(sentBodies(mx)).toEqual(['text in B', 'slow-in-a.txt']);
    expect(relationOf(mx, 0)).toEqual(threadFallback('$b'));
    expect(relationOf(mx, 1)).toEqual(threadFallback('$a'));
    expect(api.selectedFilesRef.current.map((item) => item.file)).toEqual([own]);
    unmount();
  });

  it('keeps the send and queue through Fast Refresh and stepping away and back', async () => {
    const { api, mx, changeThread, current, unmount } = renderHarness({
      appThread: true,
      threadId: '$a',
    });
    onTestFinished(() => {
      unmount();
      refresh.revision = 0;
    });
    const slow = createFile('slow.txt');
    const first = createUploadItem(slow);
    const finished = vi.fn();
    const restoreCaption = vi.fn();
    api.selectedFilesRef.current = [first];
    api.uploadsRef.current = [loadingUpload(slow)];
    await act(async () => {
      await api.startSendSession();
      for (const key of ['cancelled-first', 'cancelled-second']) {
        const items = [createUploadItem(createFile(`${key}.txt`))];
        const captionDraft: Descendant[] = [{ type: 'paragraph', children: [{ text: key }] }];
        const draft = { fragment: captionDraft };
        const pending = claimTestUpload(key, mx, items, finished, {
          captionDraft: draft,
          rollback: (stop) => {
            const { caption } = settleUploadDraft(draft, stop, { release: vi.fn() }, pending.batch);
            if (caption) restoreCaption(caption);
          },
        })!;
        await api.startSendSession({
          pending,
          textContent: { msgtype: 'm.text', body: key },
        });
        expect(pending.active()).toBe(true);
        pending.cancel();
        expect(finished).toHaveBeenLastCalledWith('restore');
        expect(restoreCaption).toHaveBeenLastCalledWith(captionDraft);
        expect(draft.fragment).toBeUndefined();
        expect(pending.batch.active()).toBe(false);
      }
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'text only' } });
    });

    refresh.revision += 1;
    changeThread('$a');
    await act(async () => {
      await current().startSendSession({
        textContent: { msgtype: 'm.text', body: 'after refresh' },
      });
    });
    const sentBeforeStepping = sentBodies(mx);

    changeThread('$b');
    const bHasSend = current().hasActiveSendSession();
    await act(async () => {
      await current().startSendSession({
        textContent: { msgtype: 'm.text', body: 'text in B' },
        batch: api.claim([]),
      });
    });
    changeThread('$a');
    const rejoined = current().joinedSendPending;

    const later = createUploadItem(createFile('later.txt'));
    api.selectedFilesRef.current = [first, later];
    api.uploadsRef.current = [successUpload(slow), successUpload(later.file)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBeforeStepping).toEqual([]);
    expect(bHasSend).toBe(false);
    expect(rejoined).toBe(true);
    expect(sentBodies(mx)).toEqual(['text in B', 'slow.txt', 'text only', 'after refresh']);
    expect(finished).toHaveBeenCalledTimes(2);
    expect(relationOf(mx, 0)).toEqual(threadFallback('$b'));
    expect(relationOf(mx, 3)).toEqual(threadFallback('$a'));
    expect(api.selectedFilesRef.current).toEqual([later]);
  });

  it('replays queued text and explicit files with the adopter without sending later drafts', async () => {
    const { api, mx, unmount, mountAgain } = renderHarness();
    const file = createFile('first.txt');
    const queued = createFile('queued.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession();
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'queued text' } });
      const item = createUploadItem(queued);
      api.selectedFilesRef.current = [...api.selectedFilesRef.current, item];
      await api.startSendSession({ batch: api.claim([item]) });
    });
    unmount();
    const again = mountAgain();
    const later = createUploadItem(createFile('later.txt'));
    again.api.selectedFilesRef.current = [...again.api.selectedFilesRef.current, later];
    // The queued file belongs to the adopter, but its upload has not finished.
    again.api.uploadsRef.current = [
      successUpload(file),
      loadingUpload(queued),
      successUpload(later.file),
    ];
    await act(async () => {
      await again.api.processSendSession();
    });
    await vi.waitFor(() => expect(enrolledFiles(again.api)).toEqual([queued]));
    expect(sentBodies(mx)).toEqual(['first.txt', 'queued text']);
    again.api.uploadsRef.current = again.api.uploadsRef.current.map((upload) =>
      upload.file === queued ? successUpload(queued) : upload
    );
    await act(async () => {
      await again.api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.txt', 'queued text', 'queued.txt']);
    expect(again.api.selectedFilesRef.current).toEqual([later]);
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
    act(() => {
      api.selectedFilesRef.current = [spoiler];
      updateClaimedItem(file, spoiler);
    });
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

  it('keeps sends to one thread separate in composers sharing a room key', async () => {
    const { api, mx, mountAgain } = renderHarness({ threadId: '$shared' });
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
    expect(relationOf(mx, 0)).toEqual(threadFallback('$shared'));
    expect(api.selectedFilesRef.current.map((item) => item.file)).toEqual([slow]);
    expect(other.api.selectedFilesRef.current).toEqual([]);
    expect(other.current().joinedSendPending).toBe(false);
  });

  it('keeps the first offer for a shared thread without later offering the hidden send', async () => {
    const { mx, mountThreadView, unmount } = renderHarness();
    unmount();
    const first = mountThreadView('$shared');
    const second = mountThreadView('$shared');
    const slow = createFile('slow.txt');
    const offered = createFile('offered.txt');
    first.api.selectedFilesRef.current = [createUploadItem(slow)];
    first.api.uploadsRef.current = [loadingUpload(slow)];
    second.api.selectedFilesRef.current = [createUploadItem(offered)];
    second.api.uploadsRef.current = [loadingUpload(offered)];
    await act(async () => {
      await first.api.startSendSession();
      await second.api.startSendSession();
    });
    // The send that started second makes the first offer.
    second.unmount();
    first.unmount();
    const replacement = mountThreadView('$shared');
    expect(replacement.current().joinedSendPending).toBe(true);
    expect(replacement.api.selectedFilesRef.current.map((item) => item.file)).toEqual([offered]);
    replacement.api.uploadsRef.current = [successUpload(offered)];
    await act(async () => {
      await replacement.api.processSendSession();
    });
    expect(replacement.current().joinedSendPending).toBe(false);
    expect(replacement.api.selectedFilesRef.current).toEqual([]);

    first.api.uploadsRef.current = [successUpload(slow)];
    await act(async () => {
      getDefaultStore().set(roomUploadAtomFamily(slow), { mxc: 'mxc://mindroom/slow.txt' });
    });
    expect(sentBodies(mx)).toEqual(['offered.txt', 'slow.txt']);
    expect(relationOf(mx, 1)).toEqual(threadFallback('$shared'));
  });

  it('sends a file once when the composer moves to another thread before it goes', async () => {
    const { api, mx, changeThread, current } = renderHarness({ threadId: '$first' });
    const file = createFile('first.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [loadingUpload(file)];
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    changeThread('$second');
    await act(async () => {
      await current().startSendSession({ textContent: { msgtype: 'm.text', body: 'second' } });
    });
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => {
      await api.processSendSession();
    });
    await vi.waitFor(() => expect(sentBodies(mx)).toEqual(['first.txt', 'caption', 'second']));
    expect(relationOf(mx, 0)).toEqual(threadFallback('$first'));
    expect(relationOf(mx, 1)).toEqual(threadFallback('$first'));
    expect(relationOf(mx, 2)).toEqual(threadFallback('$second'));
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
    expect(enrolledFiles(again.api)).toEqual([file]);

    // Cancelled there, as the card's cancel removes it.
    act(() => again.api.remove(file));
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
            batch: api.claim(fileItems, [successUpload(root), successUpload(voice)]),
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
      expect(fileItems.some((item) => isAttachmentClaimed(item))).toBe(false);
    }
  );

  it('clears a consumed reply through the captured room context', async () => {
    const { api, clearReplyDraft } = renderHarness({ replyDraft: plainReplyDraft });
    const file = createFile('reply.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession();
    });

    expect(clearReplyDraft).toHaveBeenCalledWith({
      roomId: '!room:example.org',
      replyDraft: plainReplyDraft,
    });
  });
});

it.each([
  { threadId: '$surrounding', threadingEnabled: true },
  { threadId: undefined, threadingEnabled: true },
  { threadId: '$surrounding', threadingEnabled: false },
])(
  'keeps a reply on the attachment and caption (thread: $threadId, enabled: $threadingEnabled)',
  async ({ threadId, threadingEnabled }) => {
    const replyDraft: IReplyDraft = {
      ...plainReplyDraft,
      relation: { rel_type: RelationType.Thread, event_id: '$replied-thread' },
    };
    const { api, mx } = renderHarness({ threadId, replyDraft, threadingEnabled });
    const file = createFile('reply.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [successUpload(file)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });

    expect(sentBodies(mx)).toEqual(['reply.txt', 'Caption']);
    const expected = {
      'm.in_reply_to': { event_id: '$reply' },
      ...(threadingEnabled
        ? { rel_type: 'm.thread', event_id: '$replied-thread', is_falling_back: false }
        : {}),
    };
    expect(relationOf(mx, 0)).toEqual(expected);
    expect(relationOf(mx, 1)).toEqual(expected);
  }
);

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
    expect(enrolledFiles(api)).toEqual([]);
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
          batch: api.claim([createUploadItem(attachment)], [successUpload(attachment)]),
          context: {
            roomId: '!room:example.org',
            room: {
              getEventForTxnId: () => undefined,
              hasEncryptionStateEvent: () => false,
            } as never,
            threadId: '$retry',
            replyDraft: undefined,
            threadingEnabled: true,
            signalBridgedRoom: false,
          },
          completeWithinCall: true,
          capturedDraft: { fragment: composerFallback },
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
        batch: api.claim([createUploadItem(attachment)], [successUpload(attachment)]),
        completeWithinCall: true,
        capturedDraft: { fragment: composerFallback },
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
          batch: api.claim(
            [createUploadItem(root), createUploadItem(failed), createUploadItem(voice)],
            [successUpload(root), successUpload(failed), successUpload(voice)]
          ),
          completeWithinCall: true,
          capturedDraft: { fragment: composerFallback },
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
    expect(onUploadSent.mock.calls[0]?.[0]?.file).toBe(root);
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
          batch: api.claim([createUploadItem(attachment)], [successUpload(attachment)]),
          completeWithinCall: true,
          capturedDraft: { fragment: composerFallback },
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

// These sends use the real tab work registry, but do not render a browser document.
const watchTestSend = (mx: unknown) => {
  vi.stubGlobal('document', { querySelectorAll: () => [] });
  onTestFinished(() => {
    markClientDeactivated(mx as MatrixClient);
    vi.unstubAllGlobals();
  });
};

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

  it('protects queued text until it is handed to Matrix', async () => {
    const { api, mx } = renderHarness();
    const first = createDeferred<{ event_id: string }>();
    const second = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    watchTestSend(mx);
    const send = (body: string) =>
      api.startSendSession({ textContent: { msgtype: 'm.text', body } });

    let sending!: Promise<void>;
    await act(async () => {
      sending = send('one');
    });
    expect(textBodies(mx)).toEqual(['one']);
    expect(liveTabWouldLoseWork()).toBe(false);
    await act(async () => send('two'));
    expect(textBodies(mx)).toEqual(['one']);
    expect(liveTabWouldLoseWork()).toBe(true);
    await act(async () => {
      first.resolve({ event_id: '$one' });
      await sending;
    });
    expect(textBodies(mx)).toEqual(['one', 'two']);
    expect(liveTabWouldLoseWork()).toBe(false);
    await act(async () => second.resolve({ event_id: '$two' }));
    expect(api.hasActiveSendSession()).toBe(false);
    expect(liveTabWouldLoseWork()).toBe(false);
  });

  it('protects text preparing beside a stalled upload even after the upload session ends', async () => {
    const { api, mx, unmount } = renderHarness();
    const file = createFile('tide-table.txt');
    api.selectedFilesRef.current = [createUploadItem(file)];
    api.uploadsRef.current = [prepErrorUpload(file)];
    const sidecar = createDeferred<{ content_uri: string }>();
    mx.uploadContent.mockReturnValueOnce(sidecar.promise);
    watchTestSend(mx);
    await act(async () => api.startSendSession());
    expect(api.hasActiveSendSession()).toBe(true);
    expect(liveTabWouldLoseWork()).toBe(false);

    let sending!: Promise<void>;
    await act(async () => {
      sending = api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'Long follow-up '.repeat(4_000) },
      });
    });
    expect(mx.uploadContent).toHaveBeenCalledOnce();
    expect(mx.sendMessage).not.toHaveBeenCalled();
    expect(liveTabWouldLoseWork()).toBe(true);
    api.uploadsRef.current = [successUpload(file)];
    await act(async () => api.processSendSession());
    expect(api.hasActiveSendSession()).toBe(false);
    unmount();
    expect(liveTabWouldLoseWork()).toBe(true);

    // Refusing the sidecar's send restores its text without leaving the tab busy.
    await act(async () => {
      sidecar.reject(new Error('sidecar upload failed'));
      await sending;
    });
    expect(textBodies(mx)).toEqual([]);
    expect(liveTabWouldLoseWork()).toBe(false);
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

  it.each(['steer', undefined] as const)(
    'stamps both parts with the chosen mid-turn mode (override: %s)',
    async (midTurnMode) => {
      const { api, mx } = renderHarness({ threadId: '$thread' });
      const file = createFile('chart.pdf');
      api.selectedFilesRef.current = [createUploadItem(file)];
      api.uploadsRef.current = [successUpload(file)];

      await act(async () => {
        await api.startSendSession({
          midTurnMode,
          textContent: { msgtype: 'm.text', body: 'Chart', [MID_TURN_MODE_KEY]: 'queue' },
        });
      });

      const sent = mx.sendMessage.mock.calls.map((call) => call[1] as Record<string, unknown>);
      expect(sent.map((content) => [content.body, content[MID_TURN_MODE_KEY]])).toEqual([
        ['chart.pdf', midTurnMode ?? 'queue'],
        ['Chart', midTurnMode ?? 'queue'],
      ]);
    }
  );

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

  it.each([false, true])(
    'opens the confirmed fork root and sends the caption in it (pending claim: %s)',
    async (claimed) => {
      const onRoomMessageSent = vi.fn(() => true);
      const { api, mx } = renderHarness({ forkFrom: ref, onRoomMessageSent });
      const file = createFile('itinerary.pdf');
      const items = [createUploadItem(file)];
      api.selectedFilesRef.current = items;
      api.uploadsRef.current = [successUpload(file)];
      const pending = claimed ? claimTestUpload('fork-draft', mx, items, vi.fn()) : undefined;

      await act(async () => {
        await api.startSendSession({
          pending,
          textContent: { msgtype: 'm.text', body: 'With this plan' },
        });
      });

      expect(sentBodies(mx)).toEqual(['itinerary.pdf', 'With this plan']);
      expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject(threadForkContent(ref));
      expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty('m.relates_to');
      const caption = mx.sendMessage.mock.calls[1]![1] as Record<string, unknown>;
      expect(caption['m.relates_to']).toEqual(threadFallback('$event-0'));
      expect(caption).not.toHaveProperty('io.mindroom.fork');
      expect(onRoomMessageSent).toHaveBeenCalledTimes(1);
      expect(onRoomMessageSent).toHaveBeenCalledWith('$event-0');
    }
  );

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
  it.each(['confirm', 'reject', 'leave during media build', 'leave during fork wait'] as const)(
    'settles an upload that waits for the earlier fork root (%s)',
    async (outcome) => {
      const leaves = outcome.startsWith('leave');
      const earlierSent = outcome !== 'reject';
      const media = createDeferred<IContent>();
      const buildUploadMessageContent = vi.fn<BuildUploadMessageContent>((item, mxc) =>
        outcome === 'leave during media build' ? media.promise : buildFileContent(item, mxc)
      );
      const { api, mx, localEvents, unmount } = renderHarness({
        forkFrom: ref,
        buildUploadMessageContent,
      });
      onTestFinished(() => unmount());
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

      const onTextConsumed = vi.fn();
      const draft: Descendant[] = [{ type: 'paragraph', children: [{ text: 'Look' }] }];
      let sending!: Promise<void>;
      await act(async () => {
        sending = api.startSendSession({
          textContent: { msgtype: 'm.text', body: 'Look' },
          capturedDraft: { fragment: draft },
          onTextConsumed,
        });
      });
      expect(buildUploadMessageContent).toHaveBeenCalledOnce();
      expect(sentBodies(mx)).toEqual(['Try Porto']);
      // Completing media or resolving the fork must not start another event after deactivation.
      if (leaves) markClientDeactivated(mx as never);
      else api.uploadsRef.current = [successUpload(photo), loadingUpload(clip)];
      await act(async () => {
        if (earlierSent) earlier.resolve({ event_id: '$porto' });
        else earlier.reject(new Error('offline'));
        if (outcome === 'leave during media build')
          media.resolve(
            await buildFileContent(api.selectedFilesRef.current[0]!, 'mxc://mindroom/photo')
          );
        await sending;
      });
      expect(sentBodies(mx)).toEqual(['Try Porto']);
      if (leaves) {
        expect(onTextConsumed).toHaveBeenCalledExactlyOnceWith(draft, 'dispose');
        expect(api.hasActiveSendSession()).toBe(false);
        return;
      }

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
        part(id, 0, 3, true),
        part(id, 1, 3, true),
        part(id, 2, 3, false, 'caption'),
      ]);
      const thread = earlierSent ? '$porto' : '$event-0';
      expect(forkStarts(mx)).toEqual(earlierSent ? ['Try Porto'] : ['Try Porto', 'photo.png']);
      expect(relationOf(mx, 1)).toEqual(earlierSent ? threadFallback(thread) : undefined);
      expect(relationOf(mx, 2)).toEqual(threadFallback(thread));
      expect(relationOf(mx, 3)).toEqual(threadFallback(thread));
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

const part = (id: string, index: number, total: number, more: boolean, role = 'attachment') => ({
  id,
  more,
  version: 2,
  index,
  total,
  role,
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
      part(id, 0, 3, true),
      part(id, 1, 3, true),
      part(id, 2, 3, false, 'caption'),
    ]);
  });

  it('uses the first transformed item and the last defined upload for a repeated original', async () => {
    const { api, mx } = renderHarness();
    const originalFile = createFile('original.txt');
    const files = ['first.zip', 'second.zip', 'unstarted.zip'].map(createFile);
    api.selectedFilesRef.current = files.map((file) => ({
      ...createUploadItem(file),
      originalFile,
    }));
    api.uploadsRef.current = [loadingUpload(files[0]!), successUpload(files[1]!)];

    await act(async () => api.startSendSession());

    expect(sentBodies(mx)).toEqual(['first.zip']);
    expect(mx.sendMessage.mock.calls[0]?.[1]).toMatchObject({ url: 'mxc://mindroom/second.zip' });
    const { id } = markerOf(mx, 0) as { id: string };
    expect(markerOf(mx, 0)).toEqual(part(id, 0, 3, false));
  });

  it('holds the files while one uploads, and marks what goes out once its upload fails', async () => {
    const { api, mx } = renderHarness({ replyDraft: plainReplyDraft });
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
    expect(relationOf(mx, 0)).toEqual({ 'm.in_reply_to': { event_id: '$reply' } });
    expect(relationOf(mx, 1)).toEqual(threadFallback('$event-0'));
    expect(relationOf(mx, 2)).toEqual(threadFallback('$event-0'));
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      part(id, 0, 4, true),
      part(id, 2, 4, true),
      part(id, 3, 4, false, 'caption'),
    ]);

    // The sent files have left the board. The retry still joins the root and ends the submission.
    api.uploadsRef.current = [successUpload(second)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'third.png', 'What are these?', 'second.png']);
    expect(relationOf(mx, 3)).toEqual(threadFallback('$event-0'));
    expect(markerOf(mx, 3)).toEqual(part(id, 1, 4, false));
  });

  it('ends the submission with the caption when the root fails to send, and the root after it', async () => {
    const { api, mx, localEvents } = renderHarness({ replyDraft: plainReplyDraft });
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [successUpload(first), successUpload(second)];
    const rootSend = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockImplementationOnce((roomId, _content, txnId) => {
      localEvents.set(txnId!, { getId: () => `~${roomId}:${txnId}`, status: EventStatus.SENDING });
      return rootSend.promise;
    });

    let sending!: Promise<void>;
    await act(async () => {
      sending = api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(sentBodies(mx)).toEqual(['first.png']);
    await act(async () => {
      localEvents.get('txn-0')!.status = EventStatus.NOT_SENT;
      rootSend.reject(new Error('offline'));
      await sending;
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption']);
    expect(relationOf(mx, 1)).toEqual({ 'm.in_reply_to': { event_id: '$reply' } });
    const { id } = markerOf(mx, 1) as { id: string };
    expect(markerOf(mx, 1)).toEqual(part(id, 2, 3, false, 'caption'));

    await act(async () => {
      await api.startSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption', 'first.png', 'second.png']);
    expect(relationOf(mx, 2)).toEqual({ 'm.in_reply_to': { event_id: '$reply' } });
    expect(relationOf(mx, 3)).toEqual(threadFallback('$event-1'));
    expect([markerOf(mx, 2), markerOf(mx, 3)]).toEqual([
      part(id, 0, 3, true),
      part(id, 1, 3, false),
    ]);
  });

  it('reads a root upload retried while the closing caption awaits delivery', async () => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('second.png');
    api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
    api.uploadsRef.current = [prepErrorUpload(first), successUpload(second)];
    const caption = createDeferred<{ event_id: string }>();
    mx.sendMessage.mockReturnValueOnce(caption.promise);

    let sending!: Promise<void>;
    await act(async () => {
      sending = api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(sentBodies(mx)).toEqual(['Caption']);
    expect(relationOf(mx, 0)).toBeUndefined();
    const { id } = markerOf(mx, 0) as { id: string };
    expect(markerOf(mx, 0)).toEqual(part(id, 2, 3, false, 'caption'));

    api.uploadsRef.current = [
      successUpload(first, 'mxc://mindroom/retried-root'),
      successUpload(second),
    ];
    await act(async () => {
      caption.resolve({ event_id: '$caption' });
      await sending;
    });
    expect(sentBodies(mx)).toEqual(['Caption', 'first.png', 'second.png']);
    expect(mx.sendMessage.mock.calls[1]?.[1]).toMatchObject({ url: 'mxc://mindroom/retried-root' });
    expect([markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      part(id, 0, 3, true),
      part(id, 1, 3, false),
    ]);
  });

  // A file dropped on a closed board has no card to start its upload: it goes once that starts.
  it.each([UploadStatus.Idle, undefined])(
    'sends the ready root with a %s upload',
    async (status) => {
      const { api, mx } = renderHarness();
      const first = createFile('first.png');
      const second = createFile('second.png');
      api.selectedFilesRef.current = [createUploadItem(first), createUploadItem(second)];
      api.uploadsRef.current = [successUpload(first)];
      if (status === UploadStatus.Idle) api.uploadsRef.current.push({ file: second, status });

      await act(async () => {
        await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
      });
      expect(sentBodies(mx)).toEqual(['first.png']);
      const { id } = markerOf(mx, 0) as { id: string };
      expect(markerOf(mx, 0)).toEqual(part(id, 0, 3, true));

      api.uploadsRef.current = [successUpload(second)];
      await act(async () => {
        await api.processSendSession();
      });
      expect(sentBodies(mx)).toEqual(['first.png', 'second.png', 'Caption']);
      expect([markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
        part(id, 1, 3, true),
        part(id, 2, 3, false, 'caption'),
      ]);
    }
  );

  it('cancels while building content, permits an immediate retry, and refuses Cancel once admitted', async () => {
    const build = createDeferred<IContent>();
    const delivery = createDeferred<{ event_id: string }>();
    const { api, mx, editor } = renderHarness({
      buildUploadMessageContent: vi.fn(buildFileContent).mockReturnValueOnce(build.promise),
    });
    const file = createFile('handover.txt');
    const items = [createUploadItem(file)];
    api.selectedFilesRef.current = items;
    api.uploadsRef.current = [successUpload(file)];
    const submit = () => {
      const pending = claimTestUpload('cancel-build', mx, items, vi.fn())!;
      const sending = api.startSendSession({
        pending,
        textContent: { msgtype: 'm.text', body: 'Caption' },
      });
      return { pending, sending };
    };
    let first!: ReturnType<typeof submit>;
    act(() => {
      first = submit();
    });
    act(() => first.pending.cancel());
    expect(mocks.restoreEditorContent).toHaveBeenCalledExactlyOnceWith(editor, editor.children);
    expect(api.selectedFilesRef.current).toEqual(items);
    expect(mx.sendMessage).not.toHaveBeenCalled();
    mx.sendMessage.mockReturnValueOnce(delivery.promise);
    let retry!: ReturnType<typeof submit>;
    await act(async () => {
      retry = submit();
    });
    expect(retry.pending.cancellable).toBe(false);
    act(() => retry.pending.cancel());
    expect(retry.pending.active()).toBe(true);
    await act(async () => {
      build.resolve(await buildFileContent(items[0]!, 'mxc://mindroom/stale'));
      delivery.resolve({ event_id: '$root' });
      await Promise.all([first.sending, retry.sending]);
    });
    expect(mocks.restoreEditorContent).toHaveBeenCalledTimes(1);
    expect(sentBodies(mx)).toEqual(['handover.txt', 'Caption']);
  });

  it.each([{ queued: [] }, { queued: ['First text', 'Second text'] }])(
    'sends plain text after cancelling an image whose thumbnail is still building (queue: $queued)',
    async ({ queued }) => {
      const thumbnail = createDeferred<IContent>();
      const buildUploadMessageContent = vi.fn(() => thumbnail.promise);
      const { api, mx, editor } = renderHarness({ buildUploadMessageContent });
      const file = new File(['image'], 'pier.png', { type: 'image/png' });
      const items = [createUploadItem(file)];
      api.selectedFilesRef.current = items;
      api.uploadsRef.current = [successUpload(file)];
      const finish = vi.fn();
      const pending = claimTestUpload('cancel-thumbnail', mx, items, finish)!;
      const sendText = (body: string) =>
        api.startSendSession({ textContent: { msgtype: 'm.text', body } });
      let imageSend!: Promise<void>;
      await act(async () => {
        imageSend = api.startSendSession({
          pending,
          textContent: { msgtype: 'm.text', body: 'Caption' },
        });
        for (const body of queued) await sendText(body);
      });
      expect(buildUploadMessageContent).toHaveBeenCalledOnce();
      expect(mx.sendMessage).not.toHaveBeenCalled();

      await act(async () => {
        pending.cancel();
        expect(api.selectedFilesRef.current).toEqual(items);
        api.selectedFilesRef.current = [];
        await sendText('After cancel');
      });
      expect(sentBodies(mx)).toEqual([...queued, 'After cancel']);

      await act(async () => {
        thumbnail.resolve({ msgtype: 'm.image', body: file.name });
        await imageSend;
      });
      expect(sentBodies(mx)).toEqual([...queued, 'After cancel']);
      expect(pending.active()).toBe(false);
      expect(finish).toHaveBeenCalledExactlyOnceWith('restore');
      expect(mocks.restoreEditorContent).toHaveBeenCalledExactlyOnceWith(editor, editor.children);
      expect(api.hasActiveSendSession()).toBe(false);
    }
  );

  it('does not deliver a pending caption after client close during its sidecar upload', async () => {
    const { api, mx } = renderHarness();
    const client = Object.assign(mx, { stopClient: vi.fn(), store: {} }) as never;
    const sidecar = createDeferred<{ content_uri: string }>();
    const file = createFile('handover.txt');
    const items = [createUploadItem(file)];
    api.selectedFilesRef.current = items;
    api.uploadsRef.current = [successUpload(file)];
    mx.uploadContent.mockReturnValueOnce(sidecar.promise);
    const restore = vi.fn();
    const pending = claimTestUpload('close-during-caption', client, items, restore)!;
    let sending!: Promise<void>;
    await act(async () => {
      sending = api.startSendSession({
        pending,
        textContent: { msgtype: 'm.text', body: 'Long caption '.repeat(4_000) },
        beforeSend: () => true,
      });
    });
    expect(mx.uploadContent).toHaveBeenCalledTimes(1);
    expect(sentBodies(mx)).toEqual(['handover.txt']);
    const draft = [{ type: 'paragraph', children: [{ text: 'Follow-up' }] }] as never;
    const onTextConsumed = vi.fn();
    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'Follow-up' },
        capturedDraft: { fragment: draft },
        onTextConsumed,
      });
    });
    expect(onTextConsumed).not.toHaveBeenCalled();
    act(() => closeClient(client));
    expect(restore).toHaveBeenCalledExactlyOnceWith('dispose');
    expect(pending.active()).toBe(false);
    expect(onTextConsumed).not.toHaveBeenCalled();
    await act(async () => {
      sidecar.resolve({ content_uri: 'mxc://mindroom/late-caption' });
      await sending;
    });
    expect(sentBodies(mx)).toEqual(['handover.txt']);
    expect(onTextConsumed).toHaveBeenCalledExactlyOnceWith(draft, 'dispose');
    expect(api.hasActiveSendSession()).toBe(false);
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

    api.uploadsRef.current = [successUpload(photo), successUpload(clip, 'mxc://mindroom/retried')];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['photo.png', 'clip.mp4', 'Look']);
    expect(mx.sendMessage.mock.calls[1]?.[1]).toMatchObject({ url: 'mxc://mindroom/retried' });
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      part(id, 0, 3, true),
      part(id, 1, 3, true),
      part(id, 2, 3, false, 'caption'),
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

    act(() => api.remove(second));
    api.uploadsRef.current = [successUpload(first)];
    await act(async () => {
      await api.processSendSession();
    });
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1)]).toEqual([
      part(id, 0, 3, true),
      part(id, 2, 3, false, 'caption'),
    ]);
  });

  it.each([false, true])('handles 413 release from an active send (all files: %s)', async (all) => {
    const { api, mx } = renderHarness();
    const first = createFile('first.png');
    const second = createFile('too-large.png');
    const retained = all ? [] : [successUpload(first)];
    api.selectedFilesRef.current = (all ? [second] : [first, second]).map((file) =>
      createUploadItem(file)
    );
    api.uploadsRef.current = [...retained, loadingUpload(second)];

    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'Caption' } });
    });
    expect(mx.sendMessage).not.toHaveBeenCalled();

    api.uploadsRef.current = [
      ...retained,
      {
        file: second,
        status: UploadStatus.Error,
        error: new MatrixError({ errcode: 'M_TOO_LARGE', error: 'too big' }, 413),
      },
    ];
    await act(async () => {
      await api.processSendSession();
    });
    expect(isAttachmentClaimed(createUploadItem(second))).toBe(false);
    if (all) {
      expect(sentBodies(mx)).toEqual(['Caption']);
      expect(markerOf(mx, 0)).toBeUndefined();
      return;
    }
    expect(sentBodies(mx)).toEqual(['first.png', 'Caption']);
    const { id } = markerOf(mx, 0) as { id: string };
    expect([markerOf(mx, 0), markerOf(mx, 1)]).toEqual([
      part(id, 0, 3, true),
      part(id, 2, 3, false, 'caption'),
    ]);
  });

  it('versions media-only multipart sends but keeps the single upload marker unchanged', async () => {
    const { api, mx } = renderHarness();
    const send = async (names: string[]) => {
      const files = names.map((name) => createFile(name));
      api.selectedFilesRef.current = files.map((file) => createUploadItem(file));
      api.uploadsRef.current = files.map((file) => successUpload(file));
      await act(async () => {
        await api.startSendSession();
      });
    };

    await send(['only.png']);
    await send(['first.png', 'second.png']);
    expect(sentBodies(mx)).toEqual(['only.png', 'first.png', 'second.png']);
    const { id: singleId } = markerOf(mx, 0) as { id: string };
    const { id } = markerOf(mx, 1) as { id: string };
    expect(id).not.toBe(singleId);
    expect(markerOf(mx, 0)).toEqual({ id: singleId, more: false });
    expect([markerOf(mx, 1), markerOf(mx, 2)]).toEqual([
      part(id, 0, 2, true),
      part(id, 1, 2, false),
    ]);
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
    expect(markerOf(mx, 0)).toEqual(part(id, 0, 2, true));
    const preview = mx.sendMessage.mock.calls[1]![1] as Record<string, unknown>;
    expect(preview).toMatchObject({
      msgtype: 'm.file',
      'io.mindroom.long_text': { version: 2 },
      'io.mindroom.submission': part(id, 1, 2, false, 'caption'),
    });
    // MindRoom reads the sidecar's content in place of the preview's.
    const uploaded = parseLongTextJsonSidecar(await mx.uploadContent.mock.calls[0]![0].text());
    expect(uploaded).toMatchObject({
      body: longBody,
      'io.mindroom.submission': part(id, 1, 2, false, 'caption'),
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

    act(() => api.remove(file));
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

    act(() => api.remove(file));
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
    api.uploadsRef.current = [loadingUpload(file)];
    unmount();

    const reopened = mountAgain();
    expect(reopened.current().joinedSendPending).toBe(false);

    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'dictated caption' },
        batch: api.claim([item]),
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
    const held = api.claim([itemA]);
    onTestFinished(() => held.settle());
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
        batch: api.claim([item]),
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
        batch: api.claim([]),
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
        batch: api.claim([item]),
        capturedDraft: {
          fragment: [{ type: 'paragraph', children: [{ text: 'caption after upload' }] }] as never,
        },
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
        batch: api.claim([]),
        capturedDraft: {
          fragment: [{ type: 'paragraph', children: [{ text: 'queued behind upload' }] }] as never,
        },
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

    // 3. Refused beforeSend restores the captured draft and invokes onTextConsumed once.
    const blockedFile = createFile('refused.png');
    const blockedItem = createUploadItem(blockedFile);
    api.selectedFilesRef.current = [blockedItem];
    api.uploadsRef.current = [loadingUpload(blockedFile)];
    const onConsumedFallback = vi.fn();
    const fallbackDoc = [{ type: 'paragraph', children: [{ text: 'restored caption' }] }] as never;
    await act(async () => {
      await api.startSendSession({
        textContent: { msgtype: 'm.text', body: 'restored caption' },
        batch: api.claim([blockedItem]),
        capturedDraft: { fragment: fallbackDoc },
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
    await vi.waitFor(() => expect(onConsumedFallback).toHaveBeenCalledTimes(1));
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
        batch: api.claim([itemOnly]),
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
    api.uploadsRef.current = [{ file, status: UploadStatus.Error, error: err413 }];

    await act(async () => {
      await api.startSendSession({
        textContent: caption ? { msgtype: 'm.text', body: caption } : undefined,
        batch: api.claim([item]),
        composerAlreadyReset: true,
        onTextConsumed: onConsumed,
      });
    });

    expect(sentBodies(mx)).toEqual(caption ? [caption] : []);
    if (caption && released) {
      // A file already too large before admission was not enrolled in this send.
      expect(mx.sendMessage.mock.calls[0]![1]).not.toHaveProperty('io.mindroom.submission');
    } else if (caption) {
      expect(mx.sendMessage.mock.calls[0]![1]).toMatchObject({
        'io.mindroom.submission': { version: 2, total: 2, index: 1, role: 'caption', more: false },
      });
    }
    expect(api.selectedFilesRef.current).toEqual([item]);
    if (released) {
      expect(enrolledFiles(api)).toEqual([]);
      expect(onConsumed).toHaveBeenCalledTimes(1);
    } else {
      expect(enrolledFiles(api)).toEqual([file]);
    }
  });
});
