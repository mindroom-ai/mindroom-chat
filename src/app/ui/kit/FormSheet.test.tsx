// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { Text } from 'folds';
import { expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { layerOf, OWNS_FOCUS_ATTRIBUTE } from '../../lib/overlayFocus';
import '../__tests__/kitSetup';
import { ActionDialog } from '../ActionDialog';
import { FormSheet } from './FormSheet';
import { Footer, Side } from './FormSheet.css';
import { InlineEditableText } from './InlineEditableText';
import { Select } from './Select';
import { TextAreaField } from './TextAreaField';

vi.unmock('../glass/GlassPrimitives');

it.each([ScreenSize.Mobile, ScreenSize.Desktop])(
  'truncates the default heading on %s and keeps the full dialog name',
  (size) => {
    const title = 'long-unbroken-title-'.repeat(8);
    const { container } = render(
      <Text as="h2" size="H4" truncate>
        Reference
      </Text>
    );
    render(
      <ScreenSizeProvider value={size}>
        <FormSheet title={title} closeLabel="Close" onClose={vi.fn()}>
          Body
        </FormSheet>
      </ScreenSizeProvider>
    );
    const dialog = screen.getByRole('dialog', { name: title });
    const heading = within(dialog).getByRole('heading', { name: title, level: 2 });
    expect(heading.className).toBe(container.firstElementChild?.className);
  }
);

it.each([ScreenSize.Mobile, ScreenSize.Desktop])(
  'supports header, footer and a busy lock on %s',
  async (size) => {
    const close = vi.fn();
    const view = (busy: boolean) => (
      <ScreenSizeProvider value={size}>
        <FormSheet
          title="Inspector"
          closeLabel="Close"
          onClose={close}
          busy={busy}
          headerContent={<strong>Custom heading</strong>}
          footer={<button type="button">Save</button>}
        >
          <InlineEditableText label="Title" value="Original" onCommit={vi.fn()} />
        </FormSheet>
      </ScreenSizeProvider>
    );
    const { rerender } = render(view(true));
    const dialog = screen.getByRole('dialog', { name: 'Inspector' });
    expect(dialog.contains(screen.getByText('Custom heading'))).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    if (size === ScreenSize.Mobile) {
      expect((dialog.firstElementChild as HTMLElement).style.height).toBe('auto');
    }
    const save = within(dialog).getByRole('button', { name: 'Save' });
    expect(save.parentElement?.classList.contains(Footer)).toBe(true);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Close' });
    expect(button.disabled).toBe(true);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
    rerender(view(false));
    const input = screen.getByRole('textbox', { name: 'Title' });
    act(() => input.focus());
    fireEvent.keyDown(input, { key: 'Escape' });
    // FocusScope tries to bring back focus on the next frame if it fell out of the sheet.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(input.parentElement);
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
  }
);

it.each([
  [ScreenSize.Desktop, ScreenSize.Mobile],
  [ScreenSize.Mobile, ScreenSize.Desktop],
])('keeps uncontrolled edits when resizing from %s to %s', (from, to) => {
  const close = vi.fn();
  const view = (size: ScreenSize) => (
    <ScreenSizeProvider value={size}>
      <FormSheet title="Inspector" closeLabel="Close" onClose={close}>
        <TextAreaField label="Notes" defaultValue="Original notes" />
      </FormSheet>
    </ScreenSizeProvider>
  );
  const { rerender } = render(view(from));
  const notes = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Notes' });
  fireEvent.change(notes, { target: { value: 'Unsaved draft' } });
  rerender(view(to));
  const resizedNotes = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Notes' });
  expect(resizedNotes.value).toBe('Unsaved draft');
  expect(resizedNotes).toBe(notes);
});

it('opens a non-modal side inspector with focus and closes its nested menu first', () => {
  const close = vi.fn();
  render(
    <FormSheet title="Inspector" closeLabel="Close" placement="side" onClose={close}>
      <Select ariaLabel="Stage" options={[{ value: 'ready', label: 'Ready' }]} onChange={vi.fn()} />
    </FormSheet>
  );
  const inspector = screen.getByRole('dialog');
  expect(inspector.hasAttribute('aria-modal')).toBe(false);
  expect(document.activeElement).toBe(inspector);
  const wrapper = layerOf(document, inspector);
  expect(wrapper?.classList.contains(Side)).toBe(true);
  expect(wrapper?.hasAttribute(OWNS_FOCUS_ATTRIBUTE)).toBe(true);
  expect(inspector.classList.contains(Side)).toBe(false);
  const trigger = screen.getByRole('button', { name: 'Stage' });
  fireEvent.click(trigger);
  const menu = screen.getByRole('menu');
  const popout = layerOf(document, menu);
  expect(wrapper?.contains(popout ?? null)).toBe(true);
  expect(popout?.hasAttribute(OWNS_FOCUS_ATTRIBUTE)).toBe(true);
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: 'Escape', isComposing: true });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
});

it('dismisses a portaled confirmation before its side inspector without losing the draft', async () => {
  function Inspector() {
    const [open, setOpen] = useState(true);
    const [confirming, setConfirming] = useState(false);
    return (
      open && (
        <FormSheet
          title="Inspector"
          closeLabel="Close"
          placement="side"
          onClose={() => setOpen(false)}
        >
          <TextAreaField label="Notes" defaultValue="Original notes" />
          <button type="button" onClick={() => setConfirming(true)}>
            Delete
          </button>
          {confirming && (
            <ActionDialog label="Delete notes?" busy={false} onClose={() => setConfirming(false)}>
              <button type="button" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </ActionDialog>
          )}
        </FormSheet>
      )
    );
  }

  render(
    <ScreenSizeProvider value={ScreenSize.Desktop}>
      <Inspector />
    </ScreenSizeProvider>
  );
  const inspector = screen.getByRole('dialog', { name: 'Inspector' });
  const notes = within(inspector).getByRole<HTMLTextAreaElement>('textbox', { name: 'Notes' });
  fireEvent.change(notes, { target: { value: 'Unsaved draft' } });
  fireEvent.click(within(inspector).getByRole('button', { name: 'Delete' }));
  const confirmation = screen.getByRole('dialog', { name: 'Delete notes?' });
  expect(inspector.contains(confirmation)).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(confirmation));
  fireEvent.keyDown(confirmation, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Delete notes?' })).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Inspector' })).toBe(inspector);
  expect(notes.value).toBe('Unsaved draft');

  act(() => notes.focus());
  fireEvent.keyDown(notes, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Inspector' })).toBeNull();
});

it('lets Tab advance once and wrap inside a real BottomSheet FocusScope', () => {
  render(
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <FormSheet title="Inspector" closeLabel="Close" onClose={vi.fn()}>
        <Select
          ariaLabel="Stage"
          searchable
          options={[
            { value: 'ready', label: 'Ready' },
            { value: 'done', label: 'Done' },
          ]}
          onChange={vi.fn()}
        />
      </FormSheet>
    </ScreenSizeProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Stage' }));
  const popup = screen.getByRole('menu');
  const controls = [screen.getByRole('searchbox'), ...screen.getAllByRole('menuitemradio')];
  expect(document.activeElement).toBe(popup);
  const tab = (from: HTMLElement, nativeNext: HTMLElement | undefined) => {
    const allowed = fireEvent.keyDown(from, { key: 'Tab' });
    // jsdom doesn't perform the browser's default Tab action. Only do that if neither trap did.
    if (allowed && document.activeElement === from && nativeNext) act(() => nativeNext.focus());
  };
  tab(popup, controls[0]);
  expect(document.activeElement).toBe(controls[0]);
  tab(controls[0]!, controls[1]);
  expect(document.activeElement).toBe(controls[1]);
  tab(controls[1]!, controls[2]);
  expect(document.activeElement).toBe(controls[2]);
  tab(controls[2]!, undefined);
  expect(document.activeElement).toBe(controls[0]);
});
