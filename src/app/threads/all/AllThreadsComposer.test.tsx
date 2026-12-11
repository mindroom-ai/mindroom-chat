// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, useAtom, useAtomValue } from 'jotai';
import type { ComponentProps, ReactNode } from 'react';
import { Node } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import { useDetachedDictationCapsule } from '../../composer/dictation/DictationCapsule';
import { createDictationSession } from '../../composer/dictation/dictationSession';
import {
  ALL_THREADS_SCOPE_KEY,
  detachedDictationSendsAtom,
  keepStagedFileNames,
  readKeptFileNames,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  spaceThreadsDestinationAtomFamily,
  type DetachedDictationSend,
} from '../../composer/roomInputDrafts';
import type { RoomInput } from '../../composer/RoomInput';
import * as pendingCss from '../../composer/PendingSubmissionPane.css';
import {
  clearPendingSubmission,
  publishPendingSubmission,
  readPendingSubmission,
} from '../../composer/pendingSubmissions';
import {
  clearAllThreadsLastDestinationStore,
  getAllThreadsLastDestinationAtom,
} from './allThreadsLastDestination';
import { cleanupDock, client, draftKey, makeDock, ME } from './test-utils/allThreadsComposerDock';
import { makeFakeRoom } from './test-utils/fakeRoom';

// jsdom doesn't lay out the room menu's focus targets.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../../matrix/hooks/useRoomThreadMode', () => ({
  useRoomThreadMode: (roomId: string) => (roomId === '!room-mode' ? 'room' : undefined),
}));

const composer = vi.hoisted(() => ({
  pendingThread: undefined as ComponentProps<typeof RoomInput>['pendingThread'],
  onMessageDelivered: undefined as ComponentProps<typeof RoomInput>['onMessageDelivered'],
}));

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: ({
    roomId,
    stagedDraftKey,
    threadingEnabled,
    onRoomMessageSent,
    onMessageDelivered,
    pendingThread,
  }: {
    roomId: string;
    stagedDraftKey: string;
    threadingEnabled: boolean;
    onRoomMessageSent: (eventId: string) => void;
    onMessageDelivered: ComponentProps<typeof RoomInput>['onMessageDelivered'];
    pendingThread: ComponentProps<typeof RoomInput>['pendingThread'];
  }) => {
    composer.pendingThread = pendingThread;
    composer.onMessageDelivered = onMessageDelivered;
    const [draft, setDraft] = useAtom(roomIdToMsgDraftAtomFamily(stagedDraftKey));
    const detachedEntry = useAtomValue(detachedDictationSendsAtom).get(stagedDraftKey);
    const dictationCapsule = useDetachedDictationCapsule(detachedEntry, {
      targetMismatch: detachedEntry !== undefined && detachedEntry.roomId !== roomId,
    });
    return (
      <>
        <textarea
          aria-label="Draft"
          value={draft.map((node) => Node.string(node)).join('\n')}
          onChange={(event) =>
            setDraft([{ type: 'paragraph', children: [{ text: event.target.value }] }])
          }
        />
        <button
          type="button"
          data-threading-enabled={threadingEnabled}
          onClick={() => {
            setDraft([]);
            onRoomMessageSent('$sent:example.org');
            onMessageDelivered?.(roomId);
          }}
        >
          Send to {roomId}
        </button>
        {dictationCapsule}
      </>
    );
  },
}));

afterEach(cleanupDock);

it('keeps the All Threads pane local, with no promotion after its destination disappears', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  const view = render(dock(['!alpha', '!beta']));
  const commands = composer.pendingThread!;
  const pending = {
    submissionId: 'all-threads-pending',
    origin: 'all-threads' as const,
    roomId: '!alpha',
    composerContext: { roomId: '!alpha' },
    mode: 'auto-thread-upload-root' as const,
    captionPreview: 'Uploading from All Threads',
    orderedFiles: ['first', 'second', 'third'].map((name) => new File(['notes'], `${name}.txt`)),
    phase: 'failed' as const,
    firstSendStarted: false,
    canSendTextOnly: true,
    cancel: vi.fn(),
    retry: vi.fn(),
    sendTextOnly: vi.fn(),
  };
  const owner = { onAccountExit: vi.fn() };
  act(() => {
    publishPendingSubmission(store, client, pending, owner);
    commands.open(pending.submissionId);
  });
  const pane = screen
    .getByRole('heading', { name: 'Starting thread' })
    .closest('[data-pending-submission]');
  expect(pane?.classList.contains(pendingCss.DockedPane)).toBe(true);
  expect(screen.getByText('third.txt').closest(`.${pendingCss.ScrollableBody}`)).not.toBeNull();
  for (const name of ['Retry', 'Send text only', 'Cancel']) {
    expect(
      screen.getByRole('button', { name }).closest(`.${pendingCss.ScrollableBody}`)
    ).toBeNull();
  }
  expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
  view.rerender(dock(['!beta']));
  expect(screen.queryByRole('heading', { name: 'Starting thread' })).toBeNull();
  expect(commands.promote(pending.submissionId, '!alpha', '$root')).toBe(false);
  expect(onThreadCreated).not.toHaveBeenCalled();
  expect(pending.cancel).not.toHaveBeenCalled();
  act(() => clearPendingSubmission(client, pending.submissionId));
});

it('keeps one dictation capsule in RoomInput until that composer unmounts', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  const rooms = ['!alpha', '!beta'];
  const roomId = '!alpha';
  const view = render(dock(rooms));
  const entry = {
    ownerKey: draftKey,
    roomId,
    roomName: 'Alpha',
    status: 'failed',
    session: createDictationSession({}),
    retryAndSend: vi.fn(),
    sendAsVoice: vi.fn(),
    insertPartial: vi.fn(),
    discard: vi.fn(async () => undefined),
    abort: vi.fn(),
  } satisfies DetachedDictationSend;
  act(() => store.set(detachedDictationSendsAtom, new Map([[draftKey, entry]])));
  const retryLabel = 'Retry and send';
  const composerRetry = screen.getByRole('button', { name: retryLabel });
  const submissionId = 'upload-after-dictation';

  try {
    act(() => {
      publishPendingSubmission(
        store,
        client,
        {
          submissionId,
          origin: 'all-threads',
          roomId,
          composerContext: { roomId },
          mode: 'auto-thread-upload-root',
          captionPreview: 'A newer caption',
          orderedFiles: [new File(['notes'], 'pending.txt')],
          phase: 'failed',
          firstSendStarted: false,
          canSendTextOnly: true,
          retry: vi.fn(),
        },
        { onAccountExit: vi.fn() }
      );
      expect(composer.pendingThread?.open(submissionId)).toBe(true);
    });

    expect(screen.getByRole('heading', { name: 'Starting thread' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry', exact: true })).toBeTruthy();
    expect(screen.getAllByText(retryLabel)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back', exact: true }));
    expect(screen.queryByRole('heading', { name: 'Starting thread' })).toBeNull();
    expect(screen.getByRole('button', { name: retryLabel })).toBe(composerRetry);
    expect(readPendingSubmission(client, submissionId)?.phase).toBe('failed');
    expect(onThreadCreated).not.toHaveBeenCalled();

    view.rerender(dock(rooms, ['!beta']));
    expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull();
    const parkedRetry = screen.getByRole('button', { name: retryLabel });
    expect(parkedRetry).not.toBe(composerRetry);
    fireEvent.click(parkedRetry);
    expect(entry.retryAndSend).toHaveBeenCalledOnce();
  } finally {
    act(() => clearPendingSubmission(client, submissionId));
  }
});

it('offers and sends only to surviving destinations after the chosen room is excluded', () => {
  const { dock, onThreadCreated } = makeDock();
  const rooms = ['!alpha', '!beta'];
  const view = render(dock(rooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  view.rerender(dock(rooms, ['!alpha']));
  expect(screen.queryByRole('button', { name: /!beta/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Send to !alpha' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!alpha', '$sent:example.org');
  view.rerender(dock(rooms, []));
  expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('No rooms in the current scope.');
});

it.each(['leaves the scope', 'loses send permissions'])(
  'keeps a draft blocked across reopening when its room %s until explicitly moved',
  (reason) => {
    const { dock, onThreadCreated } = makeDock();
    const survivingRooms = ['!gamma', '!beta'];
    const roomIds = ['!alpha', ...survivingRooms];
    const view = render(dock(roomIds));
    expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
    const draft = 'A note for the next planning session';
    fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), { target: { value: draft } });
    const readOnlyRoom = makeFakeRoom('!alpha', '!alpha', { canSend: false });
    const remainingRooms = reason === 'leaves the scope' ? survivingRooms : roomIds;
    view.rerender(dock(remainingRooms, remainingRooms, readOnlyRoom));
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    expect(onThreadCreated).not.toHaveBeenCalled();
    view.unmount();

    const reopened = makeDock();
    render(reopened.dock(remainingRooms, remainingRooms, readOnlyRoom));
    expect(screen.getByRole('status').textContent).toContain('Draft for !alpha');
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Move draft to…' }));
    expect(screen.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual([
      '!beta',
      '!gamma',
    ]);
    fireEvent.click(screen.getByRole('menuitemradio', { name: '!beta' }));

    expect(reopened.onThreadCreated).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' }).value).toBe(draft);
    fireEvent.click(screen.getByRole('button', { name: 'Send to !beta' }));
    expect(reopened.onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$sent:example.org');
  }
);

it('clears a parked draft even with no remaining rooms', () => {
  const store = createStore();
  const destination = spaceThreadsDestinationAtomFamily(draftKey);
  const draft = roomIdToMsgDraftAtomFamily(draftKey);
  const uploads = roomIdToUploadItemsAtomFamily(draftKey);
  const file = new File(['sample'], 'notes.txt');
  const item = {
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
  };
  store.set(destination, '!alpha');
  store.set(draft, [{ type: 'paragraph', children: [{ text: 'Parked note' }] }]);
  store.set(uploads, { type: 'PUT', item });
  keepStagedFileNames(draftKey, [item], store);
  const { dock } = makeDock(store);
  render(dock([]));

  expect(screen.queryByRole('button', { name: 'Move draft to…' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear draft' }));

  expect(screen.queryByRole('button', { name: 'Clear draft' })).toBeNull();
  expect(store.get(uploads)).toEqual([]);
  expect(readKeptFileNames(draftKey)).toEqual([]);
  const reopened = createStore();
  expect(reopened.get(destination)).toBeUndefined();
  expect(reopened.get(draft)).toEqual([]);
});

it('disables threading for plain room-mode destinations', () => {
  const { dock } = makeDock();
  render(dock(['!thread-mode', '!room-mode']));
  expect(screen.getByRole('button', { name: 'Send to !room-mode' }).dataset.threadingEnabled).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('button', { name: '!thread-mode' }));
  expect(
    screen.getByRole('button', { name: 'Send to !thread-mode' }).dataset.threadingEnabled
  ).toBe('true');
});

const agentRoom = makeFakeRoom('!alpha', 'Alpha', { hasAgent: true });
const audienceRooms = ['!alpha', '!beta'];

it('remembers where a message was sent across reload, without overriding Agents only', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  const view = render(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send to !beta' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$sent:example.org');
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBeUndefined();
  view.unmount();

  // Simulate the atom registry and Jotai store being recreated with only localStorage retained.
  const key = `allThreadsLastDestination:${ME}`;
  const saved = localStorage.getItem(key)!;
  clearAllThreadsLastDestinationStore(ME);
  localStorage.setItem(key, saved);
  const reopened = makeDock();
  const reload = render(reopened.dock(audienceRooms));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  reload.rerender(reopened.dock(audienceRooms, audienceRooms, agentRoom, 'include'));
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
});

it.each(['promotion', 'Back'])(
  'records a delivered upload and unpins the empty composer after %s',
  (action) => {
    const store = createStore();
    const { dock, onThreadCreated } = makeDock(store);
    render(dock(audienceRooms, audienceRooms, agentRoom, 'include'));
    fireEvent.click(screen.getByRole('button', { name: '!beta' }));
    const { pendingThread, onMessageDelivered } = composer;
    const file = new File(['sample'], 'notes.txt');
    const staged = roomIdToUploadItemsAtomFamily(draftKey);
    const item = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const pending = {
      submissionId: 'pending-upload',
      origin: 'all-threads' as const,
      roomId: '!beta',
      composerContext: { roomId: '!beta' },
      mode: 'auto-thread-upload-root' as const,
      captionPreview: '',
      orderedFiles: [file],
      phase: 'uploading' as const,
      firstSendStarted: false,
      canSendTextOnly: false,
    };
    act(() => {
      store.set(staged, { type: 'PUT', item });
      publishPendingSubmission(store, client, pending, { onAccountExit: vi.fn() });
      pendingThread!.open(pending.submissionId);
    });
    const back = action === 'Back';
    if (back) fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    act(() => {
      store.set(staged, { type: 'DELETE', item });
      expect(pendingThread!.promote(pending.submissionId, '!beta', '$root')).toBe(!back);
      onMessageDelivered!('!beta');
      clearPendingSubmission(client, pending.submissionId);
    });

    expect(onThreadCreated.mock.calls).toEqual(back ? [] : [['!beta', '$root']]);
    expect(store.get(getAllThreadsLastDestinationAtom(ME))[ALL_THREADS_SCOPE_KEY]).toBe('!beta');
    expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
  }
);

it('resets an unsent manual choice on audience changes only when the composer is empty', () => {
  const { dock } = makeDock();
  const view = render(dock(audienceRooms));
  const agentsOnly = () => dock(audienceRooms, audienceRooms, agentRoom, 'include');
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  view.rerender(agentsOnly());
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();

  view.rerender(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  const text = 'A note for Beta';
  fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), { target: { value: text } });
  view.rerender(agentsOnly());
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' }).value).toBe(text);
});

it('keeps the selected human room pinned in Agents only when a send leaves a staged upload', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  render(dock(audienceRooms, audienceRooms, agentRoom, 'include'));
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));

  const file = new File(['sample'], 'notes.txt');
  const uploads = roomIdToUploadItemsAtomFamily(draftKey);
  act(() =>
    store.set(uploads, {
      type: 'PUT',
      item: { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
    })
  );
  const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
  fireEvent.change(draft, { target: { value: 'A note for Beta' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send to !beta' }));

  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$sent:example.org');
  expect(draft.value).toBe('');
  expect(store.get(uploads)).toHaveLength(1);
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBe('!beta');
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
});
