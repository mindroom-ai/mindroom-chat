// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { hasOpenOverlay, OVERLAY_SELECTOR } from '../lib/openOverlay';
import { deferred } from './open/test-utils/deferred';
import type { ThreadActionsMenuProps } from './ThreadActionsMenu';

afterEach(() => {
  cleanup();
  vi.doUnmock('./ThreadActionsMenu');
});

it.each(['pointerdown', 'Escape', 'Tab', 'pointerup'] as const)(
  'handles %s before the menu chunk loads',
  async (action) => {
    vi.resetModules();
    const chunk = deferred<void>();
    vi.doMock('./ThreadActionsMenu', async () => {
      await chunk.promise;
      return { ThreadActionsMenu: () => <div role="menu">Thread actions</div> };
    });
    const { LazyThreadActionsMenu } = await import('./LazyThreadActionsMenu');
    const onClose = vi.fn<ThreadActionsMenuProps['onClose']>();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onPointerDown={(event) => event.stopPropagation()}>
            Outside
          </button>
          {open && (
            <LazyThreadActionsMenu
              room={{ roomId: '!room:example.org' } as Room}
              rootId="$root:example.org"
              anchor={{ x: 0, y: 0, width: 0, height: 0 }}
              onClose={(...args) => {
                onClose(...args);
                setOpen(false);
              }}
            />
          )}
        </>
      );
    }
    const { container } = render(<Harness />);
    const outside = screen.getByRole('button');
    outside.focus();
    const drawerClosed = vi.fn();
    const drawerKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || hasOpenOverlay()) return;
      event.preventDefault();
      event.stopPropagation();
      drawerClosed();
    };
    const bubbled = vi.fn();
    window.addEventListener('keydown', drawerKeyDown, true);
    window.addEventListener('keydown', bubbled);
    try {
      const pendingWasOpen = hasOpenOverlay();
      expect(document.querySelector(OVERLAY_SELECTOR)).toBeNull();
      expect(hasOpenOverlay(container)).toBe(false);
      container.setAttribute('inert', '');
      expect(hasOpenOverlay()).toBe(false);
      container.removeAttribute('inert');

      expect(screen.queryByRole('menu')).toBeNull();
      if (action === 'pointerdown') fireEvent.pointerDown(outside);
      else if (action === 'pointerup') fireEvent.pointerUp(outside);
      else fireEvent.keyDown(outside, { key: action });
      const openAfterAction = hasOpenOverlay();
      await act(async () => {
        chunk.resolve();
        await vi.dynamicImportSettled();
      });

      if (action === 'pointerup') {
        expect(screen.getByRole('menu')).toBeDefined();
        fireEvent.keyDown(outside, { key: 'Escape' });
        expect(onClose).not.toHaveBeenCalled();
      } else {
        expect(screen.queryByRole('menu')).toBeNull();
        expect(onClose.mock.calls).toEqual([[]]);
      }
      expect(drawerClosed).not.toHaveBeenCalled();
      expect(pendingWasOpen).toBe(true);
      expect(openAfterAction).toBe(action === 'pointerup');
      expect(hasOpenOverlay()).toBe(action === 'pointerup');
      expect(document.querySelector('[data-pending-overlay]')).toBeNull();
      if (action === 'Escape') expect(bubbled).not.toHaveBeenCalled();
      if (action === 'Tab') expect(bubbled).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(outside);
    } finally {
      window.removeEventListener('keydown', drawerKeyDown, true);
      window.removeEventListener('keydown', bubbled);
      chunk.resolve();
    }
  }
);
