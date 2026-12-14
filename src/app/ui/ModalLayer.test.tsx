// @vitest-environment jsdom
import { useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopPropagation } from '../lib/keyboard';
import { DialogOpenerContext, ModalLayer } from './ModalLayer';
import { ViewportCenter } from './ModalLayer.css';

import { ActionDialog } from './ActionDialog';
import { BottomSheet } from './BottomSheet';
import { PopOut } from './directional';

vi.unmock('./glass/GlassPrimitives');

beforeEach(() => {
  // The real focus trap checks layout, which jsdom otherwise reports as empty.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ModalLayer in a pop-out that opened it', () => {
  it('hides the opener while the dialog is open', () => {
    const show = vi.fn();
    const hide = vi.fn(() => show);
    const layer = (open: boolean) => (
      <DialogOpenerContext value={hide}>
        <ModalLayer aria-label="Details" open={open} onClose={vi.fn()}>
          <button type="button">Details</button>
        </ModalLayer>
      </DialogOpenerContext>
    );

    const { rerender, unmount } = render(layer(false));
    expect(hide).not.toHaveBeenCalled();

    rerender(layer(true));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();

    rerender(layer(false));
    expect(show).toHaveBeenCalledTimes(1);

    // An entry that closes the pop-out with its dialog unmounts the layer while it is open.
    rerender(layer(true));
    unmount();
    expect(hide).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(2);
  });
});

it('can fill a custom overlay center instead of sizing to its children', () => {
  render(
    <ModalLayer aria-label="Details" onClose={vi.fn()} centerClassName="phone-center" fillFrame>
      <div>Details</div>
    </ModalLayer>
  );

  const dialog = screen.getByRole('dialog', { name: 'Details' });
  expect(dialog.parentElement?.classList.contains(ViewportCenter)).toBe(true);
  expect(dialog.parentElement?.classList.contains('phone-center')).toBe(true);
  expect(dialog.parentElement?.hasAttribute('data-fill-frame')).toBe(true);
  expect(dialog.style).toMatchObject({ display: 'flex', width: '100%', height: '100%' });
});

it.each([
  { target: 'the named dialog', focus: undefined },
  { target: 'the supplied target', focus: { initialFocus: '#save-status' } },
])('focuses $target when no controls are tabbable', async ({ focus }) => {
  render(
    <ModalLayer aria-label="Details" onClose={vi.fn()} busy focus={focus}>
      <div id="save-status" tabIndex={-1}>
        Saving
      </div>
      <button type="button" disabled>
        Done
      </button>
    </ModalLayer>
  );
  const fallback = focus
    ? screen.getByText('Saving')
    : screen.getByRole('dialog', { name: 'Details' });
  await waitFor(() => expect(document.activeElement).toBe(fallback));
});

it('starts on the named dialog and moves to the first control on Tab', async () => {
  const close = vi.fn();
  render(
    <ActionDialog label="Archive notes?" busy={false} onClose={close}>
      <button type="button">Archive</button>
      <button type="button">Cancel</button>
    </ActionDialog>
  );
  const dialog = screen.getByRole('dialog', { name: 'Archive notes?' });
  await waitFor(() => expect(document.activeElement).toBe(dialog));
  fireEvent.keyDown(dialog, { key: 'Tab' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Archive' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

it('respects explicit input autofocus even with another button first', async () => {
  render(
    <ActionDialog label="Rename notes" busy={false} onClose={vi.fn()} initialFocus="#name">
      <button type="button">Cancel</button>
      <input id="name" aria-label="Name" />
    </ActionDialog>
  );
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')));
});

function NestedMenu({ dismissOnDisabledPress = false }: { dismissOnDisabledPress?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <PopOut
      anchor={open ? { x: 0, y: 0, width: 10, height: 10 } : undefined}
      content={
        <FocusTrap
          focusTrapOptions={{
            onDeactivate: () => setOpen(false),
            clickOutsideDeactivates: true,
            initialFocus: false,
            escapeDeactivates: stopPropagation,
          }}
        >
          <div role="menu">
            <button type="button" role="menuitem">
              Choice
            </button>
            {dismissOnDisabledPress && (
              <button type="button" role="menuitem" disabled onPointerDown={() => setOpen(false)}>
                Unavailable
              </button>
            )}
          </div>
        </FocusTrap>
      }
    >
      <button type="button" onClick={() => setOpen(true)}>
        Options
      </button>
    </PopOut>
  );
}

it("includes an ActionDialog's portaled menu in its named modal without nesting modal roles", () => {
  render(
    <ActionDialog label="Regenerate summary" busy={false} onClose={vi.fn()}>
      <NestedMenu />
    </ActionDialog>
  );
  const dialog = screen.getByRole('dialog', { name: 'Regenerate summary' });
  fireEvent.click(screen.getByRole('button', { name: 'Options' }));
  const choice = screen.getByRole('menuitem', { name: 'Choice' });
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(choice.closest('[data-layer-host]')?.parentElement).toBe(dialog);
  expect(screen.getAllByRole('dialog')).toEqual([dialog]);
});

describe.each(['ModalLayer', 'BottomSheet'] as const)('%s dismissal', (layer) => {
  const show = (dismissOnDisabledPress = false) => {
    const close = vi.fn();
    const content = <NestedMenu dismissOnDisabledPress={dismissOnDisabledPress} />;
    render(
      layer === 'ModalLayer' ? (
        <ModalLayer aria-label="Details" onClose={close}>
          {content}
        </ModalLayer>
      ) : (
        <BottomSheet title="Details" closeLabel="Close" requestClose={close}>
          {content}
        </BottomSheet>
      )
    );
    return close;
  };
  const backdropElement = () => {
    const dialog = screen.getByRole('dialog');
    const backdrop =
      dialog.closest('[data-modal-layer]')?.firstElementChild ??
      dialog.parentElement?.firstElementChild;
    if (!backdrop) throw new Error('Missing backdrop');
    return backdrop;
  };
  const pressBackdrop = () => {
    const backdrop = backdropElement();
    fireEvent.pointerDown(backdrop, { pointerType: 'mouse' });
    fireEvent.mouseDown(backdrop);
    fireEvent.pointerUp(backdrop, { pointerType: 'mouse' });
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
  };

  it('leaves Escape to a composing input method and then to the nested menu', () => {
    const close = show();
    const trigger = screen.getByRole('button', { name: 'Options' });
    const prevented = createEvent.keyDown(trigger, { key: 'Escape' });
    prevented.preventDefault();
    fireEvent(trigger, prevented);
    fireEvent.keyDown(trigger, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(trigger, { key: 'Escape', keyCode: 229 });
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const option = screen.getByRole('menuitem');
    expect(option.closest('[data-layer-host]')).not.toBeNull();
    fireEvent.keyDown(option, { key: 'Escape', isComposing: true });
    expect(option.isConnected).toBe(true);
    fireEvent.keyDown(option, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('dismisses only the menu on the first backdrop press', () => {
    const close = show();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    pressBackdrop();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    pressBackdrop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['Escape', 'a separate backdrop press'])(
    'dismisses on %s after a disabled menu item receives no click',
    (dismissal) => {
      const close = show(true);
      const trigger = screen.getByRole('button', { name: 'Options' });
      fireEvent.click(trigger);
      const item = screen.getByRole('menuitem', { name: 'Unavailable' });
      fireEvent.pointerDown(item, { pointerType: 'mouse' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(close).not.toHaveBeenCalled();
      // The press ended without clicking the disabled item. Don't wait for the release timer:
      // Escape is independent of the press, and a new press must replace the old snapshot.
      fireEvent.pointerUp(backdropElement(), { pointerType: 'mouse' });
      if (dismissal === 'Escape') fireEvent.keyDown(trigger, { key: 'Escape' });
      else pressBackdrop();
      expect(close).toHaveBeenCalledTimes(1);
    }
  );
});
