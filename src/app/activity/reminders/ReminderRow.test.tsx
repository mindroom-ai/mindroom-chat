// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { matrixRoute, reminder } from '../../messages/reminders/__tests__/fixtures';
import { makeUiEvent, makeUiRoom } from '../../ui-actions/testUtils';
import { ReminderRow } from './ReminderRow';

vi.mock('../../event-store/cache/useRoomEvent', () => ({ useRoomEvent: vi.fn() }));
afterEach(cleanup);

function Location() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

it.each([null, '$thread/root'])(
  'shares exact Saved navigation (thread: %s) and safely renders notes',
  (threadRoot) => {
    const { mx, room } = makeUiRoom();
    const { route } = matrixRoute();
    vi.spyOn(mx, 'getRoom').mockReturnValue(room);
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    vi.mocked(useRoomEvent).mockReturnValue(
      makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Open the source' } })
    );
    const item = { ...reminder, thread_root_id: threadRoot, note: 'Note\u202e reordered' };
    const onEdit = vi.fn();
    const onNavigate = vi.fn();
    render(
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <Location />
            <ReminderRow
              route={route}
              item={item}
              now={new Date(item.due_at).getTime() + 1}
              onEdit={onEdit}
              onCancel={vi.fn()}
              onNavigate={onNavigate}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </MatrixClientProvider>
    );
    expect(screen.getByText('Note<U+202E> reordered').getAttribute('dir')).toBe('auto');
    expect(screen.getByText('Overdue')).toBeTruthy();
    const edit = screen.getByRole('button', { name: 'Edit' });
    fireEvent.click(edit);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(item, edit);
    fireEvent.click(screen.getByRole('button', { name: /Open the source/ }));
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toBe(
      `/activity/!room%3Aexample.org/%24event${threadRoot ? '?threadId=%24thread%2Froot' : '?focusEvent=1'}`
    );
  }
);
