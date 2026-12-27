// @vitest-environment jsdom
import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSetAtom, useStore } from 'jotai';
import { threadViewVoiceComposersAtom, voiceComposerKey } from '../composer/roomInputDrafts';
import { useInConversationView } from '../navigation/conversationView';
import { act, create } from 'react-test-renderer';
import {
  createClient,
  MatrixEvent,
  Room,
  type IContent,
  type ISendEventResponse,
} from 'matrix-js-sdk';
import { createEditor } from 'slate';
import { expect, it, vi, type MockInstance } from 'vitest';
import { RoomView } from '../room/RoomView';
import { useRoomInputSendSessionController } from '../composer/useRoomInputSendSessionController';
import type { TUploadItem } from '../matrix/state/upload';
import { Upload, UploadStatus } from '../matrix/state/upload';
import {
  claimAttachmentBatch,
  type RoomInputAttachmentAccess,
} from '../composer/roomInputAttachmentAccess';
import { updateClaimedItem } from '../composer/roomInputAttachmentState';
import { LoadedThreadRowsContext } from '../event-store/threads/loadedThreadRows';
import { useThreadApprovals } from '../approvals/ThreadApprovalProvider';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';

const approvalHistory = vi.hoisted(() => ({
  load: vi.fn(async (..._args: unknown[]) => ({ events: [], repairedEventIds: [] })),
}));
let approvalState: ReturnType<typeof useThreadApprovals>;
const timelineScopes: [threadId: string, approvalThreadId: string | undefined][] = [];

const jobsBar = vi.hoisted(() => ({
  canCancel: true,
  props: [] as { threadId: string | null; canCancel: boolean }[],
}));
const mx = createClient({ baseUrl: 'https://matrix.example.org', userId: '@alice:example.org' });
const room = new Room('!room:example.org', mx, '@alice:example.org');
mx.store.storeRoom(room);
const editor = createEditor();
const ignored: string[] = [];
const scheduler = { abort: vi.fn() };
const noop = () => undefined;
let navigate: (id: string) => void;
let completeUpload: () => void;
let api: ReturnType<typeof useRoomInputSendSessionController>;
let mounts = 0;
let pauseSecondBuild: Promise<void> | undefined;
const first = new File(['first'], 'first.png');
const second = new File(['second'], 'second.png');
const item = (file: File): TUploadItem => ({
  file,
  originalFile: file,
  encInfo: undefined,
  metadata: { markedAsSpoiler: false },
});
const ready = (file: File): Upload => ({
  file,
  status: UploadStatus.Success,
  mxc: `mxc://example.org/${file.name}`,
});

vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  Box: 'div',
  Text: 'span',
}));
vi.mock('../matrix/hooks/useMatrixClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/useMatrixClient')>()),
  useMatrixClient: () => mx,
}));
vi.mock('../matrix/hooks/useIgnoredUsers', () => ({ useIgnoredUsers: () => ignored }));
vi.mock('../event-store/engine', () => ({
  enqueueThreadApprovalBackfill: approvalHistory.load,
  useSyncEngine: () => ({ scheduler }),
}));
vi.mock('../event-store/timeline/roomLiveEventArrive', () => ({
  useLiveEventArrive: () => undefined,
}));
vi.mock('../matrix/hooks/useStateEvent', () => ({ useStateEvent: () => undefined }));
vi.mock('../matrix/hooks/usePowerLevels', () => {
  // The thread column's view reads the room's levels itself, the same ones every render.
  const levels = {};
  return {
    usePowerLevelsContext: () => ({}),
    usePowerLevels: () => levels,
    PowerLevelsContextProvider: ({ children }: { children: React.ReactNode }) => children,
  };
});
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => [] }));
vi.mock('../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({
    event: (type: string) => type !== 'io.mindroom.background_job_cancel' || jobsBar.canCancel,
  }),
}));
vi.mock('../lib/hooks/useKeyDown', () => ({ useKeyDown: () => undefined }));
vi.mock('../preferences/useSetting', () => ({ useSetting: () => [false] }));
vi.mock('../editor/Editor', () => ({ useEditor: () => editor }));
vi.mock('../editor/utils', () => ({
  resetEditor: vi.fn(),
  resetEditorHistory: vi.fn(),
  restoreEditorContent: vi.fn(),
}));
vi.mock('../ui/page/Page', () => ({ Page: 'div' }));
vi.mock('../timeline/typing/RoomViewTyping', () => ({ RoomViewTyping: () => null }));
vi.mock('../timeline/RoomViewFollowing', () => ({
  RoomViewFollowing: () => null,
}));
vi.mock('../room/RoomTombstone', () => ({ RoomTombstone: () => null }));
vi.mock('../room/RoomViewHeader', () => ({ RoomViewHeader: () => null }));
vi.mock('./ThreadContextBanner', () => ({
  ThreadContextBanner: () => (
    <button type="button" data-thread-back="true">
      Back
    </button>
  ),
}));
vi.mock('../timeline/RoomTimeline', () => ({
  RoomTimeline: ({
    threadId,
    threadHeader,
  }: {
    threadId?: string;
    threadHeader?: React.ReactNode;
  }) => {
    const approvals = useThreadApprovals();
    const rows = useContext(LoadedThreadRowsContext);
    const store = useStore();
    useEffect(() => {
      if (rows && threadId) store.set(rows, { room, threadId, rows: [], complete: false });
    }, [rows, store, threadId]);
    if (threadId) timelineScopes.push([threadId, approvals?.threadId]);
    return threadHeader;
  },
}));
vi.mock('../approvals/ThreadApprovalControls', () => ({
  ThreadApprovalQueue: () => {
    approvalState = useThreadApprovals();
    return null;
  },
}));
vi.mock('../background-jobs/BackgroundJobsBar', () => ({
  BackgroundJobsBar: (props: { threadId: string | null; canCancel: boolean }) => {
    jobsBar.props.push({ threadId: props.threadId, canCancel: props.canCancel });
    return null;
  },
}));
vi.mock('../room/useRoomViewThreadState', () => ({
  useRoomViewThreadState: ({ threadId }: { threadId?: string }) => ({
    effectiveThreadId: threadId,
    viewMode: 'compact',
    handleExitThread: noop,
    handleThreadLoadError: noop,
    handleThreadRootDeleted: noop,
    storeThreadSummary: noop,
    summaryMap: new Map(),
    threadNotFound: false,
    threadSortFreezeState: null,
    // As the room's handler, it says whether it opened the sent message's thread.
    handleRoomMessageSent: (id: string) => {
      if (threadId) return false;
      navigate(id);
      return true;
    },
  }),
}));
// The thread's view opens a fork it started; none starts here.
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoomThread: noop }),
}));
vi.mock('../composer/RoomInput', () => ({ RoomInput: Composer }));

function Composer({
  threadId,
  onRoomMessageSent,
}: {
  threadId?: string;
  onRoomMessageSent?: (id: string) => boolean | void;
  ref?: React.Ref<HTMLDivElement>;
}) {
  const selectedFilesRef = useRef([item(first), item(second)]);
  const uploadsRef = useRef<Upload[]>([
    ready(first),
    {
      file: second,
      status: UploadStatus.Loading,
      promise: Promise.resolve({ content_uri: 'mxc://example.org/second.png' }),
      progress: { loaded: 0, total: second.size },
    },
  ]);
  const [version, setVersion] = useState(0);
  const store = useStore();
  const listenersRef = useRef(new Set<() => void>());
  const attachments = useMemo<RoomInputAttachmentAccess>(
    () => ({
      snapshot: () => ({
        staged: [...selectedFilesRef.current],
      }),
      upload: (file) => uploadsRef.current.find((upload) => upload.file === file),
      append: (_roomId, items) => {
        selectedFilesRef.current = [...selectedFilesRef.current, ...items];
        setVersion((value) => value + 1);
      },
      remove: (_roomId, files, reason) => {
        selectedFilesRef.current = selectedFilesRef.current.filter(
          (value) => !files.includes(value.file)
        );
        if (reason !== 'acknowledged') files.forEach((file) => updateClaimedItem(file, 'withdraw'));
        uploadsRef.current = uploadsRef.current.filter((value) => !files.includes(value.file));
        setVersion((value) => value + 1);
      },
      claim: (items) => claimAttachmentBatch(store, items),
      protectPasteItems: () => noop,
      release: (_roomId, files) => {
        selectedFilesRef.current = selectedFilesRef.current.filter(
          (value) => !files.includes(value.file)
        );
        setVersion((value) => value + 1);
      },
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
    }),
    [store]
  );
  useEffect(() => {
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) listenersRef.current.forEach((listener) => listener());
    });
    return () => {
      disposed = true;
    };
  }, [version]);
  const controller = useRoomInputSendSessionController({
    mx,
    room,
    roomId: room.roomId,
    threadId,
    editor,
    clearReplyDraft: noop,
    sendTypingStatus: noop,
    attachments,
    buildUploadMessageContent: async (fileItem, url) => {
      // Hold the room composer's build of the second file until the thread navigation from
      // the first file commits and hands off the session.
      if (fileItem.file === second && mounts < 2 && pauseSecondBuild) {
        await pauseSecondBuild;
      }
      return {
        msgtype: 'm.file',
        body: fileItem.file.name,
        url,
      };
    },
    onRoomMessageSent,
  });
  useEffect(() => {
    mounts += 1;
  }, []);
  // A thread view's composer lists itself, as RoomInput's voice hook does.
  const threadView = useInConversationView();
  const setThreadViewComposers = useSetAtom(threadViewVoiceComposersAtom);
  useLayoutEffect(() => {
    if (!threadView) return undefined;
    const key = voiceComposerKey({ roomId: room.roomId, threadId, threadView });
    const entry = { key, view: 'thread-view' };
    setThreadViewComposers((entries) => [...entries, entry]);
    return () => setThreadViewComposers((entries) => entries.filter((other) => other !== entry));
  }, [setThreadViewComposers, threadId, threadView]);
  useEffect(() => {
    api = controller;
    completeUpload = () => {
      uploadsRef.current = uploadsRef.current.map((upload) =>
        upload.file === second ? ready(second) : upload
      );
      setVersion((value) => value + 1);
    };
  }, [controller]);
  return null;
}

it('continues the pending second upload and caption when the first upload opens its thread', async () => {
  mounts = 0;
  let releaseSecondBuild!: () => void;
  pauseSecondBuild = new Promise<void>((resolve) => {
    releaseSecondBuild = resolve;
  });
  let sent = 0;
  const send = vi
    .spyOn(mx, 'sendMessage')
    .mockImplementation(async () => ({ event_id: `$sent-${++sent}` })) as unknown as MockInstance<
    (roomId: string, content: IContent) => Promise<ISendEventResponse>
  >;
  function Conversation() {
    const [threadId, setThreadId] = useState<string>();
    navigate = setThreadId;
    return <RoomView room={room} threadId={threadId} />;
  }
  let renderer!: ReturnType<typeof create>;
  try {
    await act(async () => {
      renderer = create(<Conversation />);
    });
    await act(async () => {
      await api.startSendSession({ textContent: { msgtype: 'm.text', body: 'caption' } });
    });
    // A submission's files wait until every upload settles, so nothing leaves yet.
    expect(send.mock.calls.map((call) => call[1].body)).toEqual([]);
    await act(async () => completeUpload());
    // The room's composer goes as the thread fills the page; the thread's takes the send over.
    expect(mounts).toBe(2);
    await act(async () => releaseSecondBuild());
    // The first file opens the thread, whose composer takes the send over with its own board.
    expect(send.mock.calls.map((call) => call[1].body)).toEqual(['first.png']);
    await act(async () => completeUpload());
    expect(send.mock.calls.map((call) => call[1].body)).toEqual([
      'first.png',
      'second.png',
      'caption',
    ]);
    expect(mounts).toBe(2);
    expect(send.mock.calls[1]![1]['m.relates_to']).toMatchObject({
      rel_type: 'm.thread',
      event_id: '$sent-1',
    });
    expect(send.mock.calls[2]![1]['m.relates_to']).toMatchObject({
      rel_type: 'm.thread',
      event_id: '$sent-1',
    });
  } finally {
    pauseSecondBuild = undefined;
    releaseSecondBuild();
    mounts = 0;
    act(() => renderer?.unmount());
    send.mockRestore();
  }
});

it('gives the jobs bar the open thread and whether the viewer may send a cancel', async () => {
  let renderer!: ReturnType<typeof create>;
  try {
    await act(async () => {
      renderer = create(<RoomView room={room} threadId="$thread" />);
    });
    expect(jobsBar.props.at(-1)).toEqual({ threadId: '$thread', canCancel: true });
    jobsBar.canCancel = false;
    await act(async () => {
      renderer.update(<RoomView room={room} />);
    });
    expect(jobsBar.props.at(-1)).toEqual({ threadId: null, canCancel: false });
  } finally {
    jobsBar.canCancel = true;
    act(() => renderer?.unmount());
  }
});

vi.mock('../event-store/engine/engineContext', () => ({
  useSyncEngine: () => ({
    noteRoomFocused: () => undefined,
    clearRoomFocus: () => undefined,
  }),
}));

it('keeps Back mounted as its local root confirms, then resets on another thread', async () => {
  approvalHistory.load.mockClear();
  scheduler.abort.mockClear();
  timelineScopes.length = 0;
  const pending = `~${room.roomId}:pending-root`;
  const confirmed = '$confirmed-root';
  const liveEvents = room.getLiveTimeline().getEvents();
  const echo = new MatrixEvent({
    event_id: confirmed,
    room_id: room.roomId,
    sender: '@alice:example.org',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'A new thread' },
    unsigned: { transaction_id: 'pending-root' },
  });
  let renderer!: ReturnType<typeof create>;
  const back = () => renderer.root.findByProps({ 'data-thread-back': 'true' });
  try {
    await act(async () => {
      renderer = create(<RoomView room={room} threadId={pending} />);
    });
    const pendingBack = back();
    expect(approvalHistory.load).not.toHaveBeenCalled();
    expect(approvalState).toBeUndefined();
    liveEvents.push(echo);
    expect(resolveCanonicalThreadRootId(room, pending)).toBe(confirmed);
    await act(async () => {
      renderer.update(<RoomView room={room} threadId={confirmed} />);
    });
    expect(back()).toBe(pendingBack);
    expect(timelineScopes).toContainEqual([confirmed, confirmed]);
    expect(timelineScopes).not.toContainEqual([confirmed, undefined]);
    expect(approvalHistory.load).toHaveBeenCalledTimes(1);
    expect(approvalHistory.load.mock.calls[0]?.slice(2, 4)).toEqual([room.roomId, confirmed]);
    expect(approvalState?.loading).toBe(false);
    expect(approvalState?.error).toBeUndefined();
    expect(approvalState?.threadId).toBe(confirmed);

    // The load may change the SDK's retained events without changing which thread is open.
    liveEvents.splice(liveEvents.indexOf(echo), 1);
    expect(resolveCanonicalThreadRootId(room, pending)).toBe(pending);
    await act(async () => {
      renderer.update(<RoomView room={room} threadId={confirmed} />);
    });
    expect(back()).toBe(pendingBack);
    expect(approvalHistory.load).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer.update(<RoomView room={room} threadId="$other-root" />);
    });
    expect(back()).not.toBe(pendingBack);
    expect(approvalHistory.load).toHaveBeenCalledTimes(2);
    expect(scheduler.abort).toHaveBeenCalledWith(room.roomId, confirmed, 'thread-approvals');
    expect(approvalState?.threadId).toBe('$other-root');
  } finally {
    const index = liveEvents.indexOf(echo);
    if (index >= 0) liveEvents.splice(index, 1);
    act(() => renderer?.unmount());
  }
});
