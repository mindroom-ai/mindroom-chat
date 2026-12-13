// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { createStore, useAtom } from 'jotai';
import type { ComponentProps } from 'react';
import { Node } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import {
  keepStagedFileNames,
  readKeptFileNames,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  spaceThreadsDestinationAtomFamily,
} from '../../composer/roomInputDrafts';
import { clearAllThreadsLastDestinationStore } from './allThreadsLastDestination';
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
  }: {
    roomId: string;
    stagedDraftKey: string;
    threadingEnabled: boolean;
    onRoomMessageSent: (eventId: string) => void;
  }) => {
    const [draft, setDraft] = useAtom(roomIdToMsgDraftAtomFamily(stagedDraftKey));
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
          }}
        >
          Send to {roomId}
        </button>
      </>
    );
  },
}));

afterEach(cleanupDock);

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

it('filters destinations, skips Clear on ArrowDown, and restores results and focus on click', () => {
  const { dock } = makeDock();
  const rooms = ['!workshop', ...Array.from({ length: 10 }, (_, index) => `!room-${index}`)];
  const workshop = makeFakeRoom('!workshop', 'Workshop', { canonicalAlias: '#wood:example.org' });
  render(dock(rooms, rooms, workshop));
  fireEvent.click(screen.getByRole('button', { name: /^Post to / }));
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
