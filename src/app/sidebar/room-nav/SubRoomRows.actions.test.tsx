// @vitest-environment jsdom
import { MatrixClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { makeSubRoomCategoryId, RoomBranch } from './SubRoomRows';

vi.unmock('../../ui/glass/GlassPrimitives');

vi.mock('../../rooms/RoomSummaryLoader', () => ({
  RoomSummaryLoader: ({ children }: { children: (state: object) => React.ReactNode }) =>
    children({ status: AsyncStatus.Success, data: { name: 'Desk layouts' } }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  ['manager', 100, false],
  ['member', 0, false],
  ['manager (multiple listings)', 100, true],
] as const)(
  'a parent %s sees only the permitted actions on a folded branch preview',
  async (_role, level, multiple) => {
    const rect = new DOMRect(0, 0, 36, 36);
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue(
      Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) })
    );
    const me = '@me:example.org';
    const mx = new MatrixClient({
      baseUrl: 'https://example.org',
      userId: me,
      store: new MemoryStore(),
    });
    const top = new Room('!top:example.org', mx, me);
    const parent = new Room('!parent:example.org', mx, me);
    const childId = '!preview:example.org';
    parent.name = 'Studio planning';
    top.name = 'Outside branch';
    [top, parent].forEach((room) => {
      room.updateMyMembership('join');
      mx.store.storeRoom(room);
    });
    for (const listing of multiple ? [parent, top] : [parent]) {
      listing.currentState.setStateEvents([
        new MatrixEvent({
          type: 'm.room.power_levels',
          state_key: '',
          room_id: listing.roomId,
          content: { users: { [me]: level }, state_default: 50 },
        }),
        new MatrixEvent({
          type: 'm.space.child',
          state_key: childId,
          room_id: listing.roomId,
          content: { via: ['example.org'] },
        }),
      ]);
    }
    const send = vi
      .spyOn(mx, 'sendStateEvent')
      .mockRejectedValueOnce(new Error('Listing write failed'))
      .mockResolvedValue({ event_id: '$unlinked' });
    render(
      <MatrixClientProvider value={mx}>
        <MemoryRouter>
          <RoomBranch
            tree={{ top: [top.roomId], children: new Map([[top.roomId, [parent.roomId]]]) }}
            parent={top}
            selectedRoomId={childId}
            closedCategories={new Set([makeSubRoomCategoryId(top.roomId)])}
            onCategoryClick={() => undefined}
            renderRow={() => null}
            previewPath={(roomId) => `/home/${roomId}/`}
          />
        </MemoryRouter>
      </MatrixClientProvider>
    );
    expect(screen.getByRole('link', { name: /Desk layouts/ })).toBeTruthy();
    const button = screen.queryByRole('button', { name: 'More Options' });
    if (!level || multiple) {
      expect(button).toBeNull();
      return;
    }
    const open = () => {
      fireEvent.click(button!);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Studio planning' }));
    };
    open();
    expect(
      screen.getByRole('dialog', { name: 'Remove from Studio planning' }).textContent
    ).toContain('Desk layouts');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(send).not.toHaveBeenCalled();
    open();
    const remove = screen.getByRole('button', { name: 'Remove' });
    await act(async () => fireEvent.click(remove));
    expect(screen.getByRole('alert').textContent).toContain('Listing write failed');
    expect(send).toHaveBeenCalledExactlyOnceWith(parent.roomId, 'm.space.child', {}, childId);
    await act(async () => fireEvent.click(remove));
    expect(send.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [parent.roomId, 'm.space.child', {}, childId])
    );
  }
);
