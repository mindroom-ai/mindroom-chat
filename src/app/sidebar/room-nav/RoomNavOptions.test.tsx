// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Room } from 'matrix-js-sdk';
import type { RectCords } from 'folds';
import { type ReactNode, type Ref, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { markMainTimelineAsRead } from '../../notifications/readReceipts';
import { useRoomEscapeReadReceipts } from '../../room/useRoomEscapeReadReceipts';
import { RoomNavOptions } from './RoomNavOptions';

vi.mock('../../ui/directional', () => ({
  PopOut: ({
    anchor,
    children,
    content,
  }: {
    anchor?: RectCords;
    children: ReactNode;
    content: ReactNode;
  }) => (
    <>
      {children}
      {anchor && createPortal(content, document.body)}
    </>
  ),
}));

vi.mock('../../room/RoomActionsMenu', () => ({
  RoomActionsMenu: ({ ref }: { ref: Ref<HTMLDivElement> }) => (
    <div ref={ref} role="menu">
      <button type="button">Room action</button>
    </div>
  ),
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => ({}) }));
vi.mock('../../notifications/readReceipts', () => ({
  markMainTimelineAsRead: vi.fn(),
  markThreadAsRead: vi.fn(),
}));

const room = { roomId: '!other:example.org' } as Room;
const openRoomId = '!open:example.org';

function Harness() {
  const [anchor, setAnchor] = useState<RectCords>();
  useRoomEscapeReadReceipts({ hideActivity: false, roomId: openRoomId });
  return (
    <RoomNavOptions
      room={room}
      anchor={anchor}
      onAnchorChange={setAnchor}
      showDialog={() => undefined}
      shown
    />
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('closes the pointer-opened room menu on Escape without marking the open room read', () => {
  // Give the menu action a layout box so the real focus trap can find it in jsdom.
  const rect = new DOMRect(0, 0, 40, 32);
  vi.spyOn(HTMLButtonElement.prototype, 'getClientRects').mockReturnValue(
    Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) })
  );
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: 'More Options' });
  act(() => trigger.focus());
  fireEvent.click(trigger, { detail: 1 });
  expect(screen.getByRole('menu')).toBeTruthy();
  expect(document.activeElement).toBe(trigger);

  fireEvent.keyDown(trigger, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(markMainTimelineAsRead).not.toHaveBeenCalled();

  fireEvent.keyDown(trigger, { key: 'Escape' });
  expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    openRoomId,
    false
  );
});
