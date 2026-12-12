// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { getSavedMessagesStore } from '../../messages/saved/useSavedMessages';
import { makeUiEvent, makeUiRoom } from '../../ui-actions/testUtils';
import { SavedList } from './SavedList';
import { SavedRow } from './SavedRow';

vi.mock('../../event-store/cache/useRoomEvent', () => ({ useRoomEvent: vi.fn() }));
afterEach(cleanup);

function Location() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

function setup(
  event: MatrixEvent | null | undefined,
  threadId?: string,
  membership: 'join' | 'leave' = 'join'
) {
  const { mx, room } = makeUiRoom();
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  vi.spyOn(room, 'getMyMembership').mockReturnValue(membership);
  vi.mocked(useRoomEvent).mockReturnValue(event);
  const item = {
    room_id: room.roomId,
    event_id: '$request',
    thread_root_id: threadId,
    saved_at: 1,
  };
  const onRemove = vi.fn();
  const onNavigate = vi.fn();
  render(
    <MatrixClientProvider value={mx}>
      <MemoryRouter>
        <Location />
        <SavedRow item={item} readOnly={false} onRemove={onRemove} onNavigate={onNavigate} />
      </MemoryRouter>
    </MatrixClientProvider>
  );
  return { onNavigate, onRemove, item };
}

it.each([undefined, '$thread/root'])(
  'focuses the exact message in Compact view or opens its thread (thread: %s)',
  (threadId) => {
    const event = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Original' } });
    event.makeReplaced(
      makeUiEvent(
        {},
        {
          event_id: '$edit',
          origin_server_ts: event.getTs() + 1,
          content: {
            msgtype: 'm.text',
            body: '* New preview',
            'm.new_content': { msgtype: 'm.text', body: 'New preview' },
            'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
          },
        }
      )
    );
    const { onNavigate } = setup(event, threadId);
    fireEvent.click(screen.getByText('New preview'));
    expect(screen.getByRole('status').textContent).toBe(
      `/activity/!room%3Aexample.org/%24request${threadId ? '?threadId=%24thread%2Froot' : '?focusEvent=1'}`
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
  }
);

it('clears and reopens the permalink when clicking the same bookmark again', async () => {
  const event = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Saved message' } });
  const { onNavigate } = setup(event);
  const row = screen.getByText('Saved message');
  const location = screen.getByRole('status');
  const roomPath = '/activity/!room%3Aexample.org';
  const focusedPath = `${roomPath}/%24request?focusEvent=1`;
  fireEvent.click(row);
  expect(location.textContent).toContain(`${roomPath}/%24request`);
  fireEvent.click(row);
  expect(location.textContent).toBe(roomPath);
  await waitFor(() => expect(location.textContent).toBe(focusedPath));
  expect(onNavigate).toHaveBeenCalledTimes(2);
});

it.each([
  ['This room is no longer available.', (): MatrixEvent => makeUiEvent(), 'leave'],
  [
    'This message was deleted.',
    (): MatrixEvent => makeUiEvent({}, { unsigned: { redacted_because: {} } }),
    'join',
  ],
  [
    'This message could not be decrypted.',
    (): MatrixEvent => new MatrixEvent({ type: 'm.room.encrypted' }),
    'join',
  ],
  [
    'Loading message…',
    (): MatrixEvent => {
      const event = new MatrixEvent({ type: 'm.room.encrypted' });
      vi.spyOn(event, 'isBeingDecrypted').mockReturnValue(true);
      return event;
    },
    'join',
  ],
  ['Loading message…', (): undefined => undefined, 'join'],
  ['This message could not be loaded.', (): null => null, 'join'],
] as const)(
  'renders "%s" without navigation, but allows a one-click removal',
  (preview, event, membership) => {
    const { onRemove, item } = setup(event(), undefined, membership);
    expect(screen.getByText(preview).closest('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(item);
  }
);

it('disables Remove on an optimistic saved row until the save PUT settles', async () => {
  const { mx, room } = makeUiRoom();
  const store = getSavedMessagesStore(mx);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ version: 1, items: [] });
  let finish!: (result: Record<string, never>) => void;
  const put = vi.spyOn(mx, 'setAccountDataRaw').mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  render(
    <MatrixClientProvider value={mx}>
      <MemoryRouter>
        <SavedList />
      </MemoryRouter>
    </MatrixClientProvider>
  );
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  let saving!: Promise<void>;
  act(() => {
    saving = store.mutate({ room_id: room.roomId, event_id: '$request' });
  });
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  const remove = screen.getByRole<HTMLButtonElement>('button', { name: 'Remove' });
  expect(remove.disabled).toBe(true);
  await act(async () => {
    finish({});
    await saving;
  });
  expect(remove.disabled).toBe(false);
});
