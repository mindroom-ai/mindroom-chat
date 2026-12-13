// @vitest-environment jsdom
import { useState } from 'react';
import { Text, toRem } from 'folds';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installOverlayFocus } from '../lib/overlayFocus';
import { hasBlockingPortalOverlay } from '../lib/portalOverlay';
import { openOverlay } from '../shortcuts/shortcutDom';
import { PopOut } from './directional';
import { BottomSheet } from './BottomSheet';

/** A filter and a menu, as the agent card has; the menu closes itself on Escape, as a trap does. */
function Content() {
  const [menu, setMenu] = useState(false);
  return (
    <>
      <input aria-label="Filter" />
      <PopOut
        anchor={menu ? { x: 0, y: 0, width: 10, height: 10 } : undefined}
        content={
          <button
            type="button"
            onClick={() => setMenu(false)}
            onKeyDown={(event) => event.key === 'Escape' && setMenu(false)}
          >
            Power
          </button>
        }
      >
        <button type="button" onClick={() => setMenu(true)}>
          Moderator
        </button>
      </PopOut>
    </>
  );
}

const open = () => {
  const close = vi.fn();
  render(
    <>
      <main>Room</main>
      <BottomSheet title="Helper" closeLabel="Close" requestClose={close}>
        <Content />
      </BottomSheet>
    </>
  );
  return close;
};

const tapAt = (target: HTMLElement, clientX: number, clientY: number) => {
  const touch = { clientX, clientY };
  fireEvent.touchStart(target, { touches: [touch], changedTouches: [touch] });
  fireEvent.touchEnd(target, { touches: [], changedTouches: [touch] });
  fireEvent.click(target, { detail: 1 });
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('BottomSheet', () => {
  it('sizes the rounded surface to its wrapper and fits content only on request', () => {
    const view = (fitContent?: boolean) => (
      <BottomSheet title="Helper" closeLabel="Close" requestClose={vi.fn()} fitContent={fitContent}>
        Body
      </BottomSheet>
    );
    const { rerender } = render(view());
    const modal = screen.getByRole('dialog').querySelector<HTMLElement>(':scope > div')!;
    expect(modal.style).toMatchObject({
      borderRadius: toRem(20),
      width: '100%',
      maxWidth: '100%',
    });
    const cap = modal.style.maxHeight;
    expect(cap).toContain('var(--app-height');
    expect(cap).toContain('env(safe-area-inset-bottom, 0px)');
    expect(modal.style.height).toBe(cap);
    rerender(view(true));
    expect(modal.style.height).toBe('auto');
    expect(modal.style.maxHeight).toBe(cap);
  });

  it.each([false, true])('handles a gutter tap retargeted to a button (busy: %s)', (busy) => {
    const close = vi.fn();
    const action = vi.fn();
    render(
      <BottomSheet title="Helper" closeLabel="Close" requestClose={close} busy={busy}>
        <button type="button" onClick={action}>
          Action
        </button>
      </BottomSheet>
    );
    const dialog = screen.getByRole('dialog');
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 100, 100));
    const button = screen.getByRole('button', { name: 'Action' });
    tapAt(button, 5, 40);
    expect(action).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(busy ? 0 : 1);
  });

  it('lets a nested menu option above the card receive a tap', () => {
    const close = open();
    const dialog = screen.getByRole('dialog');
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 100, 100));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Moderator' }));
    const option = within(dialog).getByRole('button', { name: 'Power' });
    tapAt(option, 40, 5);
    expect(option).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
  });

  it('truncates the default title without shortening the dialog name', () => {
    const title = 'long-unbroken-title-'.repeat(8);
    const { container } = render(
      <Text size="H4" truncate>
        Reference
      </Text>
    );
    render(
      <BottomSheet title={title} closeLabel="Close" requestClose={vi.fn()}>
        Body
      </BottomSheet>
    );
    const dialog = screen.getByRole('dialog', { name: title });
    expect(within(dialog).getByText(title).className).toBe(container.firstElementChild?.className);
  });

  it('reveals only focused editors in the scroll viewport on resize', () => {
    const resizeViewport: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly notify: () => void) {}
        observe(target: Element) {
          if (target.hasAttribute('data-y-scrollbar-width')) resizeViewport.push(this.notify);
        }
        disconnect() {}
      }
    );
    render(
      <BottomSheet
        title="Helper"
        closeLabel="Close"
        requestClose={vi.fn()}
        headerContent={<input aria-label="Title" />}
        footer={<input aria-label="Footer" />}
      >
        <input aria-label="Name" />
        <textarea aria-label="Notes" />
        <div role="textbox" aria-label="Draft" contentEditable tabIndex={0} />
        <input type="checkbox" aria-label="Reminder" />
        <button type="button">Action</button>
      </BottomSheet>
    );
    for (const [role, name, shouldScroll] of [
      ['textbox', 'Name', true],
      ['textbox', 'Notes', true],
      ['textbox', 'Draft', true],
      ['checkbox', 'Reminder', false],
      ['button', 'Action', false],
      ['textbox', 'Title', false],
      ['textbox', 'Footer', false],
    ] as const) {
      const target = screen.getByRole(role, { name });
      const scrollIntoView = vi.fn();
      target.scrollIntoView = scrollIntoView;
      act(() => {
        target.focus();
        expect(document.activeElement).toBe(target);
        resizeViewport.forEach((notify) => notify());
      });
      expect(scrollIntoView).toHaveBeenCalledTimes(shouldScroll ? 1 : 0);
      if (shouldScroll) expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    }
  });

  it('closes on Escape, but not while a menu of its content is open or a word is composed', () => {
    const close = open();
    fireEvent.click(screen.getByText('Moderator'));
    const menu = screen.getByText('Power');
    expect(screen.getByRole('dialog', { name: 'Helper' }).contains(menu)).toBe(true);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByText('Power')).toBeNull();
    expect(close).not.toHaveBeenCalled();

    const filter = screen.getByLabelText('Filter');
    fireEvent.keyDown(filter, { key: 'Escape', isComposing: true });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(filter, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('moves focus into a menu that Enter opened, and back to its chip when Escape closes it', async () => {
    // jsdom lays nothing out; every connected element counts as shown.
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function rects(
      this: HTMLElement
    ) {
      return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
    });
    const uninstall = installOverlayFocus(document);
    const close = open();
    const chip = screen.getByText('Moderator');
    // Past the sheet's own focus on open.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    chip.focus();
    fireEvent.keyDown(chip, { key: 'Enter' });
    fireEvent.click(chip);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Power')));

    fireEvent.keyDown(screen.getByText('Power'), { key: 'Escape' });
    expect(screen.queryByText('Power')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(chip));
    expect(close).not.toHaveBeenCalled();
    uninstall();
    vi.restoreAllMocks();
  });

  it('hides what is behind it from assistive tech', () => {
    open();
    expect(screen.getByText('Room').closest('[inert], [aria-hidden="true"]')).not.toBeNull();
    expect(screen.getByRole('dialog', { name: 'Helper' }).closest('[inert]')).toBeNull();
  });

  it('holds global shortcuts (the command palette among them) while open, and only then', () => {
    expect([hasBlockingPortalOverlay(), openOverlay()]).toEqual([false, 'none']);
    open();
    expect([hasBlockingPortalOverlay(), openOverlay()]).toEqual([true, 'other']);
    cleanup();
    expect([hasBlockingPortalOverlay(), openOverlay()]).toEqual([false, 'none']);
  });
});
