// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { createStore, useAtom } from 'jotai';
import type { ComponentProps, ReactNode } from 'react';
import { Node } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ALL_THREADS_SCOPE_KEY,
  keepStagedFileNames,
  readKeptFileNames,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  spaceThreadsDestinationAtomFamily,
} from '../../composer/roomInputDrafts';
import { clearRecentRoomsStore, getRecentRoomsAtom } from '../../navigation/recentRooms';
import {
  clearAllThreadsLastDestinationStore,
  getAllThreadsLastDestinationAtom,
} from './allThreadsLastDestination';
import { cleanupDock, draftKey, makeDock, ME } from './test-utils/allThreadsComposerDock';
import { makeFakeRoom } from './test-utils/fakeRoom';

// Exercise the real keyboard navigation without requiring layout in jsdom.
vi.mock('focus-trap-react', async (importOriginal) => {
  const { FocusTrap: RealTrap } = await importOriginal<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

vi.mock('../../matrix/hooks/useRoomThreadMode', () => ({
  useRoomThreadMode: (roomId: string) => (roomId === '!room-mode' ? 'room' : undefined),
}));

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: ({
    roomId,
    stagedDraftKey,
    threadingEnabled,
    onRoomMessageSent,
    top,
  }: {
    roomId: string;
    top?: ReactNode;
    stagedDraftKey: string;
    threadingEnabled: boolean;
    onRoomMessageSent: (eventId: string) => void;
  }) => {
    const [draft, setDraft] = useAtom(roomIdToMsgDraftAtomFamily(stagedDraftKey));
    return (
      <div data-testid="editor-frame">
        {top}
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
          }}
        >
          Send to {roomId}
        </button>
      </div>
    );
  },
}));

afterEach(() => {
  clearRecentRoomsStore(ME);
  cleanupDock();
});

it('offers and sends only to surviving destinations after the chosen room is excluded', () => {
  const { dock, onThreadCreated } = makeDock();
  const rooms = ['!alpha', '!beta'];
  const view = render(dock(rooms));
  fireEvent.click(screen.getByRole('button', { name: 'Post to !beta' }));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  view.rerender(dock(rooms, ['!alpha']));
  expect(screen.queryByRole('button', { name: /!beta/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Post to !alpha', expanded: false })).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'Recent' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Send to !alpha' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!alpha', '$sent:example.org');
  view.rerender(dock(rooms, []));
  expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('No rooms in the current scope.');
});

it('keeps an explicitly confirmed default when another room becomes more active before typing', () => {
  const { dock, onThreadCreated } = makeDock();
  const rooms = ['!alpha', '!beta'];
  const view = render(dock(rooms));
  fireEvent.click(screen.getByRole('button', { name: 'Post to !alpha', expanded: false }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: '!alpha', checked: true }));

  const activeBeta = Object.assign(makeFakeRoom('!beta', 'Beta'), {
    getLastActiveTimestamp: () => 1_000,
  });
  view.rerender(dock(rooms, rooms, activeBeta));
  expect(screen.getByRole('button', { name: 'Post to !alpha', expanded: false })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), {
    target: { value: 'Keep this in Alpha.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send to !alpha' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!alpha', '$sent:example.org');
});

it('quick-switches ranked destinations inside the editor frame and keeps the draft and files', () => {
  const store = createStore();
  store.set(getAllThreadsLastDestinationAtom(ME), {
    scopeKey: ALL_THREADS_SCOPE_KEY,
    roomId: '!studio:example.org',
  });
  store.set(getRecentRoomsAtom(ME), '!gamma');
  const { dock } = makeDock(store);
  render(dock(['!alpha', '!beta', '!gamma', '!studio:example.org', '!workshop', '!zebra']));
  const frame = within(screen.getByTestId('editor-frame'));
  const picker = () => frame.getByRole('button', { name: /^Post to /, expanded: false });
  const recent = () => within(frame.getByRole('group', { name: 'Recent' })).getAllByRole('button');
  expect(picker().textContent).toBe('!studio:example.org');
  expect(recent().map((button) => button.textContent)).toEqual(['!gamma', '!alpha', '!beta']);

  const draft = frame.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
  fireEvent.change(draft, { target: { value: 'Carry this note forward' } });
  const file = new File(['sample'], 'notes.txt');
  const uploads = roomIdToUploadItemsAtomFamily(draftKey);
  const item = {
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
  };
  act(() => store.set(uploads, { type: 'PUT', item }));

  fireEvent.click(picker());
  const options = screen.getAllByRole('menuitemradio');
  expect(options.map((option) => option.textContent)).toEqual([
    '!studio:example.org',
    '!gamma',
    '!alpha',
    '!beta',
    '!workshop',
    '!zebra',
  ]);
  expect(options[0]?.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('menuitemradio', { name: '!workshop' }));
  expect(document.activeElement).toBe(picker());
  fireEvent.click(picker());
  fireEvent.click(screen.getByRole('menuitemradio', { name: '!zebra' }));
  expect(recent().map((button) => button.textContent)).toEqual([
    '!studio:example.org',
    '!gamma',
    '!workshop',
  ]);

  fireEvent.click(
    within(frame.getByRole('group', { name: 'Recent' })).getByRole('button', {
      name: 'Post to !workshop',
    })
  );
  expect(document.activeElement).toBe(picker());
  expect(picker().textContent).toBe('!workshop');
  expect(draft.value).toBe('Carry this note forward');
  expect(store.get(uploads)).toEqual([item]);
});

it('filters destinations, skips Clear on ArrowDown, and restores results and focus on click', () => {
  const { dock } = makeDock();
  const rooms = ['!workshop', '!library'];
  const workshop = makeFakeRoom('!workshop', 'Workshop', { canonicalAlias: '#wood:example.org' });
  render(dock(rooms, rooms, workshop));
  fireEvent.click(screen.getByRole('button', { name: /^Post to /, expanded: false }));
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search destinations' });
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(rooms.length);

  for (const value of ['workshop', '#wood']) {
    fireEvent.change(search, { target: { value } });
    expect(screen.getAllByRole('menuitemradio')).toEqual([
      screen.getByRole('menuitemradio', { name: '!workshop' }),
    ]);
  }
  const clear = screen.getByRole('button', { name: 'Clear' });
  expect(clear.tabIndex).toBe(-1);
  act(() => search.focus());
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: '!workshop' }));

  fireEvent.change(search, { target: { value: 'no destination' } });
  expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
  expect(screen.getByRole('status').textContent).toBe('No destinations match your search.');

  act(() => clear.focus());
  fireEvent.click(clear);
  expect(search.value).toBe('');
  expect(document.activeElement).toBe(search);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(rooms.length);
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
  fireEvent.click(screen.getByRole('button', { name: 'Post to !thread-mode' }));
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
  fireEvent.click(screen.getByRole('button', { name: 'Post to !beta' }));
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

it('resets an unsent manual choice on audience changes only when the composer is empty', () => {
  const { dock } = makeDock();
  const view = render(dock(audienceRooms));
  const agentsOnly = () => dock(audienceRooms, audienceRooms, agentRoom, 'include');
  fireEvent.click(screen.getByRole('button', { name: 'Post to !beta' }));
  view.rerender(agentsOnly());
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();

  view.rerender(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: 'Post to !beta' }));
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
  fireEvent.click(screen.getByRole('button', { name: 'Post to !beta' }));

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
