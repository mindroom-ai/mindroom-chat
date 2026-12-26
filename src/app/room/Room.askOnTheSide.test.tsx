// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, MatrixEvent, Room as MatrixRoom } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { applyAiText, prepareAiTarget } from '../composer/aiEdit/slateAiEdit';
import {
  getMsgDraftStorageKey,
  getRoomInputDraftKey,
  readStoredMsgDraft,
  restoreTextToDraft,
} from '../composer/roomInputDrafts';
import { ClientConfigProvider } from '../config/useClientConfig';
import { toPlainText } from '../editor/output';
import { createParagraphElement } from '../editor/utils';
import { threadForkDraftId } from '../event-store/threads/threadFork';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { AutoDiscoveryInfoProvider } from '../matrix/hooks/useAutoDiscoveryInfo';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomProvider, useRoom } from '../matrix/hooks/useRoom';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import {
  overviewSecondThreadStorageKey,
  secondThreadStorageKey,
} from '../preferences/accountStorageKeys';
import { settingsAtom } from '../preferences/settings';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { withRoomThreadExitTargetState } from '../routes/roomNavigateState';
import { useStartThreadFork } from '../threads/fork/useStartThreadFork';
import type { RoomTimelineProps } from '../timeline/RoomTimeline';
import { Room } from './Room';

const ME = '@gardener:example.org';
const ROOM = '!greenhouse:example.org';
const REF = { threadId: '$greenhouse', eventId: '$reply' };
const NEXT_REPLY = '$potting-notes';
const NEXT_ASK = 'Ask about the potting notes';
const OTHER = '$orchard';
const OTHER_ROOM = '!orchard:example.org';
const SPACE = '!gardeners:example.org';
const SECOND_PASSAGE = 'Mist the leaves.';
const SENT_FORK = '$new-fork';
const QUOTE = 'The fern needs shade.\nMist the leaves.';
const editors = new Set<Editor>();

vi.mock('../editor/Editor', async (original) => {
  const real = await original<typeof import('../editor/Editor')>();
  return {
    ...real,
    CustomEditor: (props: Parameters<typeof real.CustomEditor>[0]) => {
      editors.add(props.editor);
      return <real.CustomEditor {...props} />;
    },
  };
});

vi.mock('../event-store/engine/engineContext', () => ({
  useSyncEngine: () => ({ noteRoomFocused: () => undefined, clearRoomFocus: () => undefined }),
}));
vi.mock('../approvals/ThreadApprovalProvider', async (original) => ({
  ...(await original<typeof import('../approvals/ThreadApprovalProvider')>()),
  ThreadApprovalProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../matrix/createRoom', () => ({ ensureActiveRunsPowerLevel: async () => undefined }));
vi.mock('../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({ viewMode: 'threaded', setViewMode: () => undefined }),
}));
vi.mock('./RoomViewHeader', () => ({ RoomViewHeader: () => null }));
vi.mock('../timeline/RoomMessageAnnouncer', () => ({ RoomMessageAnnouncer: () => null }));
vi.mock('../timeline/RoomTimeline', () => ({ RoomTimeline: TestTimeline }));

function TestTimeline({ threadId, forkAt, threadHeader, onAskOnTheSide }: RoomTimelineProps) {
  const startFork = useStartThreadFork(useRoom());
  return (
    <>
      {threadHeader}
      {threadId && <p data-testid={forkAt ? 'fork-timeline' : 'live-timeline'}>{threadId}</p>}
      {threadId === REF.threadId && !forkAt && (
        <button type="button" onClick={() => startFork(REF)}>
          Fork from here
        </button>
      )}
      {threadId && onAskOnTheSide && (
        <>
          <button
            type="button"
            onClick={() =>
              onAskOnTheSide(
                { threadId, eventId: threadId === REF.threadId ? REF.eventId : threadId },
                QUOTE
              )
            }
          >
            Ask on the side
          </button>
          {threadId === REF.threadId && (
            <>
              <button type="button" onClick={() => onAskOnTheSide(REF, SECOND_PASSAGE)}>
                Ask about misting
              </button>
              <button
                type="button"
                onClick={() => onAskOnTheSide({ threadId, eventId: NEXT_REPLY }, 'Use clay pots.')}
              >
                {NEXT_ASK}
              </button>
            </>
          )}
        </>
      )}
    </>
  );
}

function Page() {
  useHistoryStackRecorder(undefined);
  return <Room />;
}

const composer = (pane: HTMLElement) =>
  pane.querySelector<HTMLElement>('[data-editable-name="RoomInput"]');

let router: ReturnType<typeof createBrowserRouter> | undefined;
async function openRoom({
  pick,
  pickRoom = ROOM,
  width = 1280,
  phone = false,
  overview = false,
  encrypted = false,
}: {
  pick?: string;
  pickRoom?: string;
  width?: number;
  phone?: boolean;
  overview?: boolean;
  encrypted?: boolean;
} = {}) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  const sentMessages: unknown[] = [];
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    accessToken: 'room-test-access-token',
    fetchFn: async (input, init) => {
      if (init?.method === 'PUT' && String(input).includes('/send/m.room.message/')) {
        sentMessages.push(JSON.parse(String(init.body)));
        return Response.json({ event_id: SENT_FORK });
      }
      return Response.json({ chunk: [] });
    },
  });
  const room = new MatrixRoom(ROOM, mx, ME);
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: ROOM,
      event_id: '$create',
      sender: ME,
      type: 'm.room.create',
      state_key: '',
      content: { creator: ME, room_version: '10' },
    }),
    ...(encrypted
      ? [
          new MatrixEvent({
            room_id: ROOM,
            event_id: '$encryption',
            sender: ME,
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          }),
        ]
      : []),
  ]);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  expect(room.hasEncryptionStateEvent()).toBe(encrypted);
  for (const [id, body] of [
    [REF.threadId, 'Greenhouse plan'],
    [OTHER, 'Orchard plan'],
    [REF.eventId, QUOTE],
    [NEXT_REPLY, 'Use clay pots.'],
  ] as const) {
    room.addKnownEvent(
      new MatrixEvent({
        room_id: ROOM,
        event_id: id,
        sender: ME,
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body,
          ...((id === REF.eventId || id === NEXT_REPLY) && {
            'm.relates_to': { rel_type: 'm.thread', event_id: REF.threadId },
          }),
        },
      })
    );
  }
  if (pick) {
    if (overview)
      localStorage.setItem(
        overviewSecondThreadStorageKey(ME),
        JSON.stringify({ global: { roomId: pickRoom, rootId: pick } })
      );
    else localStorage.setItem(secondThreadStorageKey(ME), JSON.stringify({ [ROOM]: pick }));
  }
  window.history.replaceState(
    overview
      ? {
          usr: withRoomThreadExitTargetState(undefined, {
            roomId: ROOM,
            threadId: REF.threadId,
            exitPath: '/threads/',
            returnToOrigin: true,
          }),
        }
      : null,
    '',
    withSearchParam(getHomeRoomPath(ROOM), { threadId: REF.threadId })
  );
  const store = createStore();
  const keptRoom = new MatrixRoom(OTHER_ROOM, mx, ME);
  if (pickRoom === OTHER_ROOM) {
    keptRoom.updateMyMembership('join');
    mx.store.storeRoom(keptRoom);
    keptRoom.addKnownEvent(
      new MatrixEvent({
        room_id: OTHER_ROOM,
        event_id: OTHER,
        sender: ME,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Orchard plan' },
      })
    );
    const space = new MatrixRoom(SPACE, mx, ME);
    space.updateMyMembership('join');
    space.currentState.setStateEvents([
      new MatrixEvent({
        room_id: SPACE,
        type: 'm.room.create',
        state_key: '',
        sender: ME,
        content: { type: 'm.space' },
      }),
    ]);
    mx.store.storeRoom(space);
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: SPACE,
      children: [OTHER_ROOM],
      chatRoom: false,
    });
  }
  store.set(settingsAtom, { ...store.get(settingsAtom), isPeopleDrawer: false });
  restoreTextToDraft(store, getRoomInputDraftKey(ME, ROOM, REF.threadId), [
    createParagraphElement('Keep the original plan'),
  ]);
  restoreTextToDraft(store, getRoomInputDraftKey(ME, ROOM, threadForkDraftId(REF)), [
    createParagraphElement('Keep the unsent question'),
  ]);
  const nextRouter = createBrowserRouter([
    { path: '/home/:roomIdOrAlias/:eventId?', element: <Page /> },
    { path: '/threads/', element: <h1>All threads</h1> },
    {
      path: '/:spaceIdOrAlias/:roomIdOrAlias/:eventId?',
      element: (
        <RoomProvider value={keptRoom}>
          <Page />
        </RoomProvider>
      ),
    },
  ]);
  router = nextRouter;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    render(
      <Provider store={store}>
        <ScreenSizeProvider value={phone ? ScreenSize.Mobile : ScreenSize.Desktop}>
          <MatrixClientProvider value={mx}>
            <RoomProvider value={room}>
              <ClientConfigProvider value={{}}>
                <AutoDiscoveryInfoProvider
                  value={{ 'm.homeserver': { base_url: 'https://example.org' } }}
                >
                  <QueryClientProvider client={queryClient}>
                    <RouterProvider router={nextRouter} />
                  </QueryClientProvider>
                </AutoDiscoveryInfoProvider>
              </ClientConfigProvider>
            </RoomProvider>
          </MatrixClientProvider>
        </ScreenSizeProvider>
      </Provider>
    )
  );
  return { sentMessages };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  editors.clear();
  router?.dispose();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { name: 'empty', kept: REF.threadId },
  { name: 'occupied', pick: OTHER, kept: OTHER },
  { name: 'narrow', width: 480 },
  { name: 'phone', phone: true, width: 390 },
  { name: 'empty in an overview scope', overview: true, kept: REF.threadId },
  { name: 'occupied in an overview scope', overview: true, pick: OTHER, kept: OTHER },
])('quotes in the focused main fork draft with the pane $name', async ({ kept, ...options }) => {
  await openRoom(options);
  const main = screen.getByTestId('thread-column');
  expect(composer(main)?.textContent).toContain('Keep the original plan');
  if ('pick' in options)
    expect(
      within(screen.getByTestId('second-thread-panel')).getByTestId('live-timeline').textContent
    ).toBe(options.pick);
  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(REF.eventId);
  expect(within(main).getByTestId('fork-timeline').textContent).toBe(REF.threadId);
  const draft = composer(main);
  expect(
    Array.from(draft?.querySelectorAll('blockquote > p') ?? [], (line) => line.textContent)
  ).toEqual(QUOTE.split('\n'));
  expect(draft?.lastElementChild?.tagName).toBe('P');
  expect(draft?.lastElementChild?.querySelector('[data-slate-zero-width]')).toBeTruthy();
  expect(draft?.textContent).toContain('Keep the unsent question');
  await waitFor(() => expect(document.activeElement).toBe(draft));

  if (kept) {
    const pane = screen.getByTestId('second-thread-panel');
    expect(within(pane).getByTestId('live-timeline').textContent).toBe(kept);
    expect(composer(pane)?.querySelector('blockquote')).toBeNull();
    if (kept === REF.threadId)
      expect(composer(pane)?.textContent).toContain('Keep the original plan');
  } else {
    expect(screen.queryByTestId('second-thread-panel')).toBeNull();
    expect(screen.queryByTestId('second-thread-recovery')).toBeNull();
    expect(localStorage.getItem(secondThreadStorageKey(ME))).toBeNull();
  }
  if ('overview' in options) {
    expect(JSON.parse(localStorage.getItem(overviewSecondThreadStorageKey(ME)) ?? '{}')).toEqual({
      global: { roomId: ROOM, rootId: kept },
    });
    if ('pick' in options) {
      await act(async () =>
        fireEvent.click(within(main).getByRole('button', { name: /^Send message$/ }))
      );
      await waitFor(() =>
        expect(new URLSearchParams(window.location.search).get('threadId')).toBe(SENT_FORK)
      );
      expect(
        within(screen.getByTestId('second-thread-panel')).getByTestId('live-timeline').textContent
      ).toBe(kept);
    }
  }
});

it('asks from the kept thread without moving or replacing it', async () => {
  await openRoom({ pick: OTHER });
  const side = screen.getByTestId('second-thread-panel');
  const liveComposer = composer(side);
  const ask = within(side).getByRole('button', { name: 'Ask on the side' });
  await act(async () => fireEvent.click(ask));
  expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(OTHER);
  const draft = composer(screen.getByTestId('thread-column'));
  expect(draft?.querySelector('blockquote')?.textContent).toContain('The fern needs shade.');
  expect(composer(side)).toBe(liveComposer);
  await waitFor(() => expect(document.activeElement).toBe(draft));
});

it('appends a second quote from the same reply and refocuses the open fork at the end', async () => {
  await openRoom();
  const main = screen.getByTestId('thread-column');
  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  const draft = composer(main)!;
  await waitFor(() => expect(document.activeElement).toBe(draft));
  const side = screen.getByTestId('second-thread-panel');
  const again = within(side).getByRole('button', { name: 'Ask about misting' });
  await act(async () => again.focus());
  expect(document.activeElement).toBe(again);
  await act(async () => fireEvent.click(again));

  expect(composer(main)).toBe(draft);
  expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(REF.eventId);
  expect(Array.from(draft.querySelectorAll('blockquote'), (quote) => quote.textContent)).toEqual([
    QUOTE.replace('\n', ''),
    SECOND_PASSAGE,
  ]);
  await waitFor(() => expect(document.activeElement).toBe(draft));
  const editor = editorFor(draft);
  expect(editor.selection).toEqual({
    anchor: Editor.end(editor, []),
    focus: Editor.end(editor, []),
  });
});

it('hides Ask in a different-room kept thread while a fork with staged work is open', async () => {
  await openRoom({ overview: true, pick: OTHER, pickRoom: OTHER_ROOM });
  const main = screen.getByTestId('thread-column');
  const side = screen.getByTestId('second-thread-panel');
  expect(within(side).getByTestId('live-timeline').textContent).toBe(OTHER);
  expect(within(side).getByRole('button', { name: 'Ask on the side' })).toBeTruthy();

  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  const file = new File(['Water after repotting.'], 'fern-notes.txt', { type: 'text/plain' });
  await act(async () =>
    fireEvent.drop(main.querySelector('[data-room-area]')!, {
      dataTransfer: { types: ['Files'], files: [file] },
    })
  );
  expect(await within(main).findByTitle(file.name, {}, { timeout: 3000 })).toBeTruthy();
  expect(within(side).queryByRole('button', { name: 'Ask on the side' })).toBeNull();
});

it('asks again from the kept thread without sharing the first fork’s text or staged file', async () => {
  const { sentMessages } = await openRoom();
  const main = screen.getByTestId('thread-column');
  expect(within(main).getByRole('button', { name: NEXT_ASK })).toBeTruthy();
  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  const side = screen.getByTestId('second-thread-panel');
  const firstNote = 'Should I water after repotting?';
  const editor = editorFor(composer(main)!);
  await act(async () => {
    Transforms.select(editor, Editor.end(editor, []));
    Editor.insertText(editor, firstNote);
  });
  const file = new File(['Water after repotting.'], 'fern-notes.txt', { type: 'text/plain' });
  await act(async () =>
    fireEvent.drop(main.querySelector('[data-room-area]')!, {
      dataTransfer: { types: ['Files'], files: [file] },
    })
  );
  expect(await within(main).findByTitle(file.name, {}, { timeout: 3000 })).toBeTruthy();
  expect(within(side).getByTestId('live-timeline').textContent).toBe(REF.threadId);
  expect(composer(main)?.textContent).toContain(firstNote);
  expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(REF.eventId);

  await act(async () => fireEvent.click(within(side).getByRole('button', { name: NEXT_ASK })));
  expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(NEXT_REPLY);
  const second = composer(main)!;
  expect(second.querySelector('blockquote')?.textContent).toBe('Use clay pots.');
  expect(second.textContent).not.toContain(firstNote);
  expect(within(main).queryByTitle(file.name)).toBeNull();
  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: /^Send message$/ }))
  );
  await waitFor(() =>
    expect(new URLSearchParams(window.location.search).get('threadId')).toBe(SENT_FORK)
  );
  expect(sentMessages).toEqual([
    expect.objectContaining({
      msgtype: 'm.text',
      body: '> Use clay pots.',
      'io.mindroom.fork': { thread_id: REF.threadId, event_id: NEXT_REPLY },
    }),
  ]);

  await act(async () => router!.navigate(-1));
  await waitFor(() =>
    expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(REF.eventId)
  );
  expect(composer(main)?.querySelector('blockquote')?.textContent).toBe(QUOTE.replace('\n', ''));
  expect(composer(main)?.textContent).toContain(firstNote);
  expect(within(main).getByTitle(file.name)).toBeTruthy();
});

it.each([false, true])(
  'leaves the draft through ordinary Back (overview: %s)',
  async (overview) => {
    await openRoom({ overview });
    const main = screen.getByTestId('thread-column');
    await act(async () =>
      fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
    );
    await act(async () => fireEvent.click(within(main).getByRole('button', { name: /^Back$/ })));
    const search = new URLSearchParams(window.location.search);
    expect(search.has('forkAt')).toBe(false);
    expect(search.get('focusEvent')).toBe('1');
  }
);

it.each([
  { width: 480, phone: false },
  { width: 390, phone: true },
])(
  'returns to the room after the first send without a side pane (phone: $phone)',
  async (layout) => {
    for (const action of ['Fork from here', 'Ask on the side']) {
      await openRoom({ ...layout, overview: true });
      const main = screen.getByTestId('thread-column');
      await act(async () => fireEvent.click(within(main).getByRole('button', { name: action })));
      expect(screen.queryByTestId('second-thread-panel')).toBeNull();
      await act(async () =>
        fireEvent.click(within(main).getByRole('button', { name: /^Send message$/ }))
      );
      await waitFor(() =>
        expect(new URLSearchParams(window.location.search).get('threadId')).toBe(SENT_FORK)
      );
      await act(async () => fireEvent.click(within(main).getByRole('button', { name: /^Back$/ })));
      await waitFor(() => {
        expect(window.location.pathname).toMatch(/^\/home\//);
        expect(new URLSearchParams(window.location.search).has('threadId')).toBe(false);
      });
      cleanup();
      router?.dispose();
    }
  }
);

const forkDraftKey = getRoomInputDraftKey(ME, ROOM, threadForkDraftId(REF));

async function askInComposer(encrypted: boolean) {
  await openRoom({ phone: true, encrypted });
  const main = screen.getByTestId('thread-column');
  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  const input = composer(main)!;
  expect(input.querySelector('blockquote')?.textContent).toBe(QUOTE.replace('\n', ''));
  return { input, editor: editorFor(input) };
}

const editorFor = (input: HTMLElement) =>
  [...editors].findLast((candidate) => {
    try {
      return ReactEditor.toDOMNode(candidate, candidate) === input;
    } catch {
      return false;
    }
  })!;

it('keeps the typed unencrypted fork and quote in storage for reload', async () => {
  const { editor } = await askInComposer(false);
  await act(async () => {
    Transforms.select(editor, Editor.end(editor, []));
    Editor.insertText(editor, 'Could I use a clay pot?');
  });
  const kept = toPlainText(readStoredMsgDraft(forkDraftKey));
  expect(kept).toContain('The fern needs shade.');
  expect(kept).toContain('Could I use a clay pot?');
});

it('stores nothing when replacing a selection from an own line into an encrypted quote', async () => {
  const { input, editor } = await askInComposer(true);
  await act(async () => {
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: 'Keep the '.length },
      focus: { path: [1, 0, 0], offset: 'The fern '.length },
    });
    Editor.insertText(editor, 'a new note ');
  });
  expect(input.textContent).toContain('a new note');
  expect(input.textContent).toContain('needs shade.');
  expect(localStorage.getItem(getMsgDraftStorageKey(forkDraftKey))).toBeNull();
});

it('stores ordinary text again after clearing the encrypted quote from the composer', async () => {
  const { input, editor } = await askInComposer(true);
  await act(async () => {
    Transforms.select(editor, Editor.range(editor, []));
    Transforms.delete(editor);
    Editor.insertText(editor, 'Start over');
  });
  expect(input.querySelector('blockquote')).toBeNull();
  expect(toPlainText(readStoredMsgDraft(forkDraftKey))).toBe('Start over');
});

it('stores text below an encrypted quote after deleting only the quoted text', async () => {
  const { editor } = await askInComposer(true);
  await act(async () => {
    Transforms.select(editor, Editor.range(editor, [1]));
    Transforms.delete(editor);
    Transforms.select(editor, Editor.end(editor, []));
    Editor.insertText(editor, 'Water tomorrow');
  });
  expect(editor.children[1]).toMatchObject({
    type: 'block-quote',
    children: [{ children: [{ text: '', fromEncryptedMessage: true }] }],
  });
  const stored = toPlainText(readStoredMsgDraft(forkDraftKey));
  expect(stored).toContain('Water tomorrow');
  expect(stored).not.toMatch(/The fern needs shade|Mist the leaves/);
});

it('keeps the edited note in memory while the encrypted quote remains', async () => {
  const { input, editor } = await askInComposer(true);
  expect(prepareAiTarget(editor, Editor.range(editor, [1, 0]))).toEqual({
    problem: 'uneditable',
  });
  await act(async () => {
    Transforms.select(editor, Editor.end(editor, []));
    Editor.insertText(editor, 'rough note');
    const range = Editor.range(editor, [editor.children.length - 1]);
    const target = prepareAiTarget(editor, range);
    if (target.problem) throw new Error(target.problem);
    expect(target.text.context_before.trim()).toBe('Keep the unsent question');
    applyAiText(editor, target.range, 'Clearer note');
  });
  expect(input.querySelector('blockquote')?.textContent).toBe(QUOTE.replace('\n', ''));
  expect(input.textContent).toContain('Clearer note');
  expect(localStorage.getItem(getMsgDraftStorageKey(forkDraftKey))).toBeNull();
});
