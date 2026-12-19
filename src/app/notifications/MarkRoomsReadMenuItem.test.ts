import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { state, markRoomAndThreadsAsReadMock } = vi.hoisted(() => ({
  state: {
    hideActivity: false,
    mx: { clientId: 'mx' },
  },
  markRoomAndThreadsAsReadMock: vi.fn(),
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => state.mx,
}));

vi.mock('../preferences/useSetting', () => ({
  useSetting: () => [state.hideActivity],
}));

vi.mock('../preferences/settings', () => ({
  settingsAtom: {},
}));

vi.mock('./readReceipts', () => ({
  markRoomAndThreadsAsRead: markRoomAndThreadsAsReadMock,
}));

afterEach(() => {
  state.hideActivity = false;
  markRoomAndThreadsAsReadMock.mockReset();
});

describe('MarkRoomsReadMenuItem', () => {
  it.each([false, true])(
    'marks every listed room and closes the menu (private: %s)',
    async (hideActivity) => {
      const onClose = vi.fn();
      state.hideActivity = hideActivity;
      const { MarkRoomsReadMenuItem } = await import('./MarkRoomsReadMenuItem');
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          React.createElement(MarkRoomsReadMenuItem, {
            roomIds: ['!a:example.org', '!b:example.org'],
            onClose,
          })
        );
      });
      const button = renderer.root.findByType('button');

      await act(() => button.props.onClick());

      expect(button.props.disabled).toBeUndefined();
      expect(button.props['aria-disabled']).not.toBe(true);
      expect(markRoomAndThreadsAsReadMock).toHaveBeenNthCalledWith(
        1,
        state.mx,
        '!a:example.org',
        hideActivity
      );
      expect(markRoomAndThreadsAsReadMock).toHaveBeenNthCalledWith(
        2,
        state.mx,
        '!b:example.org',
        hideActivity
      );
      expect(onClose).toHaveBeenCalledOnce();
    }
  );

  it('keeps an empty room list tabbable without sending receipts or closing', async () => {
    const onClose = vi.fn();
    const { MarkRoomsReadMenuItem } = await import('./MarkRoomsReadMenuItem');
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(MarkRoomsReadMenuItem, { roomIds: [], onClose }));
    });
    const button = renderer.root.findByType('button');

    await act(() => button.props.onClick());

    expect(button.props.disabled).toBeUndefined();
    expect(button.props['aria-disabled']).toBe(true);
    expect(markRoomAndThreadsAsReadMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
