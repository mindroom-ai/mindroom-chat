// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiEvent, makeUiRoom } from '../../ui-actions/testUtils';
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
  'opens the exact message (thread: %s) and closes the surface',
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
      `/activity/!room%3Aexample.org/%24request${threadId ? '?threadId=%24thread%2Froot' : ''}`
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
  }
);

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
