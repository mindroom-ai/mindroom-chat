// @vitest-environment jsdom
import { MatrixClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { makeSubRoomCategoryId, RoomBranch } from './SubRoomRows';

vi.unmock('../../ui/glass/GlassPrimitives');

let summary: { name?: string; canonical_alias?: string };
vi.mock('../../rooms/RoomSummaryLoader', () => ({
  RoomSummaryLoader: ({ children }: { children: (state: object) => React.ReactNode }) =>
    children({ status: AsyncStatus.Success, data: summary }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  ['manager in a folded branch', 100, false, true, 'Empty room'],
  ['member in a folded branch', 0, false, true, 'Empty room'],
  ['manager with multiple folded listings', 100, true, true, 'Empty room'],
  ['manager with an unnamed child', 100, false, false, undefined],
  ['manager with an alias-only child', 100, false, false, '#preview:example.org'],
] as const)(
  'a %s sees only the permitted actions on a preview',
  async (_role, level, multiple, closed, label) => {
    summary = label?.startsWith('#')
      ? { canonical_alias: label }
      : { name: label, canonical_alias: 'not-an-alias' };
    const name = label ?? 'Room';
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
    const childId = `!${'longPreviewId'.repeat(12)}:example.org`;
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
            closedCategories={new Set(closed ? [makeSubRoomCategoryId(top.roomId)] : [])}
            onCategoryClick={() => undefined}
            renderRow={() => null}
            previewPath={(roomId) => `/home/${roomId}/`}
          />
        </MemoryRouter>
      </MatrixClientProvider>
    );
    const link = screen.getByRole('link', { name: new RegExp(`^${name}`) });
    expect(link.textContent).not.toContain(childId);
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
    const dialog = screen.getByRole('dialog', { name: 'Remove from Studio planning' });
    expect(dialog.textContent).toContain(name);
    if (label) expect(dialog.textContent).not.toContain(childId);
    else {
      const detail = dialog.querySelector('bdi');
      expect(detail?.textContent).toBe(childId);
      expect(detail?.dir).toBe('ltr');
      expect(detail?.style.overflowWrap).toBe('anywhere');
    }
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
