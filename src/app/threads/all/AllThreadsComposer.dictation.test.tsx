// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider, useAtom } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import type { ComponentProps, ReactNode } from 'react';
import { useEffect } from 'react';
import { createEditor, Node } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DictationFinishResult,
  DictationSession,
  DictationSnapshot,
} from '../../composer/dictation/dictationSession';
import { startDetachedDictationSend } from '../../composer/dictation/dictationSendHandoff';
import type { RoomInput } from '../../composer/RoomInput';
import {
  clearPendingSubmission,
  publishPendingSubmission,
} from '../../composer/pendingSubmissions';
import {
  detachedDictationSendsAtom,
  forgetComposerStateOfSession,
  keepStagedFileNames,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  spaceThreadsDestinationAtomFamily,
  type DetachedDictationSend,
} from '../../composer/roomInputDrafts';
import {
  useRoomInputSendSessionController,
  type StartRoomInputSendSessionOptions,
} from '../../composer/useRoomInputSendSessionController';
import type { TUploadItem } from '../../matrix/state/upload';
import {
  cleanupDock,
  client,
  draftKey,
  hasDraftAtom,
  makeDock,
  ME,
} from './test-utils/allThreadsComposerDock';
import { makeFakeRoom } from './test-utils/fakeRoom';

// jsdom doesn't lay out the room menu's focus targets.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

type MockInputProps = Pick<
  ComponentProps<typeof RoomInput>,
  'roomId' | 'onRoomMessageSent' | 'pendingThread'
>;
let mountedInput: MockInputProps | undefined;

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: ({
    roomId,
    stagedDraftKey,
    onRoomMessageSent,
    pendingThread,
  }: MockInputProps & { stagedDraftKey: string }) => {
    const [draft, setDraft] = useAtom(roomIdToMsgDraftAtomFamily(stagedDraftKey));
    useEffect(() => {
      mountedInput = { roomId, onRoomMessageSent, pendingThread };
      return () => {
        mountedInput = undefined;
      };
    }, [roomId, onRoomMessageSent, pendingThread]);
    return (
      <>
        <textarea
          aria-label="Draft"
          value={draft.map((node) => Node.string(node)).join('\n')}
          onChange={(event) =>
            setDraft([{ type: 'paragraph', children: [{ text: event.target.value }] }])
          }
        />
        <button type="button">Send to {roomId}</button>
      </>
    );
  },
}));

afterEach(cleanupDock);

const agentRoom = makeFakeRoom('!alpha', 'Alpha', { hasAgent: true });
const audienceRooms = ['!alpha', '!beta'];

const makeDetachedSend = () => ({
  ownerKey: draftKey,
  roomId: '!alpha',
  roomName: 'Alpha',
  session: {
    getSnapshot: () => detachedSnapshot,
    subscribe: () => () => undefined,
  } as unknown as DictationSession,
  retryAndSend: vi.fn(),
  sendAsVoice: vi.fn(),
  insertPartial: vi.fn(),
  discard: vi.fn(async () => undefined),
  abort: vi.fn(),
});

const detachedSnapshot: DictationSnapshot = {
  phase: 'failed',
  elapsedMs: 12_000,
  waveform: [],
  sampleCount: 0,
  pendingUploads: 0,
  failedSegments: 1,
  completedSegments: 0,
  hasPartialText: false,
  hasVoiceAudio: false,
  previewText: '',
  interrupted: false,
  recovered: false,
  hasClient: true,
};

it('pins a detached send through audience changes but ranks afresh on return to the same account', () => {
  const store = createStore();
  const destination = spaceThreadsDestinationAtomFamily(draftKey);
  const { dock } = makeDock(store);
  const view = render(dock(audienceRooms));
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
  expect(store.get(destination)).toBeUndefined();

  const entry = makeDetachedSend();
  act(() =>
    store.set(detachedDictationSendsAtom, new Map([[draftKey, { ...entry, status: 'sending' }]]))
  );
  expect(store.get(hasDraftAtom)).toBe(true);
  const beta = makeFakeRoom('!beta', 'Beta', { hasAgent: true });
  view.rerender(dock(audienceRooms, audienceRooms, beta, 'include'));
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();

  act(() =>
    store.set(detachedDictationSendsAtom, new Map([[draftKey, { ...entry, status: 'failed' }]]))
  );
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '!beta' })).toBeNull();

  view.unmount();
  forgetComposerStateOfSession(store);
  expect(entry.abort).toHaveBeenCalledOnce();
  expect(store.get(destination)).toBeUndefined();
  render(dock(audienceRooms, audienceRooms, beta, 'include'));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
});

const makeTestAttachments = (store: ReturnType<typeof createStore>) => ({
  snapshot: () => ({
    staged: store.get(roomIdToUploadItemsAtomFamily(draftKey)),
    enrolled: [],
    uploads: [],
  }),
  append: vi.fn(),
  remove: vi.fn(),
  release: vi.fn(),
  enroll: vi.fn(),
  clearEnrollment: vi.fn(),
  protectPasteItems: () => () => undefined,
  subscribe: () => () => undefined,
});

const makeTestSendRoom = () =>
  Object.assign(makeFakeRoom('!beta', 'Beta'), { getEventForTxnId: () => undefined });

const startTestSend = (
  store: ReturnType<typeof createStore>,
  startSendSession: (options?: StartRoomInputSendSessionOptions) => Promise<void>,
  stagedSnapshot: TUploadItem[] = []
) => {
  const room = makeTestSendRoom();
  const mx = {
    getRoom: (id: string) => (id === room.roomId ? room : null),
  } as unknown as MatrixClient;
  const composerContext = { roomId: room.roomId, threadId: undefined };
  let finish!: (result: DictationFinishResult) => void;
  const finishing = new Promise<DictationFinishResult>((resolve) => {
    finish = resolve;
  });
  act(() => {
    startDetachedDictationSend({
      store,
      mx,
      ownerKey: draftKey,
      draftKey,
      roomName: room.name,
      sendContext: {
        ...composerContext,
        room,
        replyDraft: undefined,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
      composerContext,
      session: {
        ...makeDetachedSend().session,
        getJournalId: () => undefined,
        finish: () => finishing,
      },
      docSnapshot: [],
      savedSelection: null,
      pendingMarks: null,
      stagedSnapshot,
      tracksEnrollment: false,
      midTurnMode: 'auto',
      explicitMidTurnMode: false,
      isMarkdown: false,
      ownUserId: ME,
      parseCommands: false,
      commandsSnapshot: {},
      mindroomCommands: [],
      attachments: makeTestAttachments(store),
      prepareAttachmentsForSend: async (_room, items) => items,
      sessions: { startSendSession, restoreText: vi.fn() },
      restoreReplyDraft: vi.fn(),
    });
  });
  return (text: string) => finish({ status: 'completed', text });
};

it('opens the confirmed thread in the selected room after detached transcription', async () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  render(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));

  let confirm!: (eventId: string) => void;
  const confirmation = new Promise<string>((resolve) => {
    confirm = resolve;
  });
  const startSendSession = vi.fn(async (options?: StartRoomInputSendSessionOptions) => {
    const eventId = await confirmation;
    // Like the send controller, notify only if the mounted composer still shows the send's room.
    if (mountedInput && mountedInput.roomId === options?.composerContext?.roomId) {
      mountedInput.onRoomMessageSent?.(eventId);
    }
    options?.onTextConsumed?.();
  });
  const finish = startTestSend(store, startSendSession);
  await act(async () => finish('Dictated note'));
  expect(startSendSession).toHaveBeenCalledOnce();
  expect(onThreadCreated).not.toHaveBeenCalled();
  await act(async () => confirm('$confirmed:example.org'));

  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$confirmed:example.org');
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBeUndefined();
});

it('keeps restored text addressed to the selected room when a detached send fails before local echo', async () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  render(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));

  const room = makeTestSendRoom();
  const editor = createEditor();
  let rejectSend!: (error: Error) => void;
  const confirmation = new Promise<never>((_, reject) => {
    rejectSend = reject;
  });
  const sendMessage = vi.fn(() => confirmation);
  const mx = { makeTxnId: () => 'failed-send', sendMessage } as unknown as MatrixClient;
  const attachments = makeTestAttachments(store);
  let startSendSession!: (options?: StartRoomInputSendSessionOptions) => Promise<void>;
  function SendControllerHost() {
    const controller = useRoomInputSendSessionController({
      mx,
      room,
      roomId: room.roomId,
      editor,
      attachments,
      clearReplyDraft: vi.fn(),
      sendTypingStatus: vi.fn(),
      buildUploadMessageContent: vi.fn(),
    });
    useEffect(() => {
      startSendSession = controller.startSendSession;
    }, [controller.startSendSession]);
    return null;
  }
  render(
    <Provider store={store}>
      <SendControllerHost />
    </Provider>
  );
  const finish = startTestSend(store, startSendSession);
  await act(async () => finish('Dictated note'));
  expect(sendMessage).toHaveBeenCalledWith(
    '!beta',
    expect.objectContaining({ body: 'Dictated note' }),
    'failed-send'
  );
  await act(async () => rejectSend(new Error('Send failed before local echo')));

  // The controller restores the live editor before Slate's change handler saves the draft.
  expect(Node.string(editor)).toBe('Dictated note');
  expect(onThreadCreated).not.toHaveBeenCalled();
  expect(store.get(detachedDictationSendsAtom).has(draftKey)).toBe(false);
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  act(() => store.set(roomIdToMsgDraftAtomFamily(draftKey), editor.children));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' }).value).toBe(
    'Dictated note'
  );
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBe('!beta');
});

it.each([
  ['no draft', undefined, '!alpha'],
  ['a new draft', 'A later note', '!beta'],
] as const)(
  'restores the right destination when a detached file send finishes unmounted with %s',
  async (_case, laterDraft, expectedRoomId) => {
    const store = createStore();
    const { dock, onThreadCreated } = makeDock(store);
    const view = render(dock(audienceRooms));
    fireEvent.click(screen.getByRole('button', { name: '!beta' }));
    const file = new File(['sample'], 'notes.txt');
    const item = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const uploads = roomIdToUploadItemsAtomFamily(draftKey);
    act(() => {
      store.set(uploads, { type: 'PUT', item });
      keepStagedFileNames(draftKey, [item], store);
    });

    const startSendSession = vi.fn(async (options?: StartRoomInputSendSessionOptions) => {
      // A lifecycle-complete send consumes its staged file without notifying an unmounted dock.
      store.set(uploads, { type: 'DELETE', item });
      keepStagedFileNames(draftKey, [], store);
      options?.onTextConsumed?.();
    });
    const finish = startTestSend(store, startSendSession, [item]);
    if (laterDraft) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), {
        target: { value: laterDraft },
      });
    }
    view.unmount();
    await act(async () => finish('Dictated note'));
    expect(startSendSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        batch: { fileItems: [item] },
        completeWithinCall: true,
      })
    );
    expect(onThreadCreated).not.toHaveBeenCalled();

    render(dock(audienceRooms, audienceRooms, agentRoom, 'include'));
    expect(screen.getByRole('button', { name: `Send to ${expectedRoomId}` })).toBeTruthy();
  }
);

it('keeps retry and confirmed discard reachable in a scope that excludes the send destination', async () => {
  const store = createStore();
  const { dock } = makeDock(store);
  const view = render(dock(audienceRooms));
  const entry = makeDetachedSend();
  const setEntry = (status: DetachedDictationSend['status']) =>
    act(() => store.set(detachedDictationSendsAtom, new Map([[draftKey, { ...entry, status }]])));
  entry.discard.mockImplementation(async () => {
    store.set(detachedDictationSendsAtom, new Map());
  });
  setEntry('sending');
  const draft = 'A note written while the send finishes';
  fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), { target: { value: draft } });
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBe(entry.roomId);
  view.rerender(dock(audienceRooms, ['!beta']));
  setEntry('failed');

  // Coming back from the notice leaves the same room filter selected.
  view.unmount();
  render(dock(audienceRooms, ['!beta']));
  expect(screen.getByText('Draft for !alpha is outside the current scope.')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Clear draft' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Move draft to…' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry and send' }));
  expect(entry.retryAndSend).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(entry.discard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' }));
  });
  expect(entry.discard).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(store.get(roomIdToMsgDraftAtomFamily(draftKey)).map((node) => Node.string(node))).toEqual([
    draft,
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Clear draft' }));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
});

it('keeps detached dictation retry reachable while a newer upload pane hides the composer', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  render(dock(audienceRooms));
  const entry = makeDetachedSend();
  const id = 'pending-after-dictation';
  act(() => {
    store.set(detachedDictationSendsAtom, new Map([[draftKey, { ...entry, status: 'failed' }]]));
    publishPendingSubmission(
      store,
      client,
      {
        submissionId: id,
        origin: 'all-threads',
        roomId: entry.roomId,
        composerContext: { roomId: entry.roomId },
        mode: 'auto-thread-upload-root',
        captionPreview: 'A newer caption',
        orderedFiles: [new File(['notes'], 'pending.txt')],
        phase: 'uploading',
        firstSendStarted: false,
        canSendTextOnly: false,
      },
      { onAccountExit: vi.fn() }
    );
    expect(mountedInput?.pendingThread?.open(id)).toBe(true);
  });
  expect(screen.getByRole('heading', { name: 'Starting thread' })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry and send' }));
  expect(entry.retryAndSend).toHaveBeenCalledOnce();
  expect(onThreadCreated).not.toHaveBeenCalled();
  act(() => clearPendingSubmission(client, id));
});
