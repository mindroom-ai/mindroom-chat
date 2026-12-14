// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { disclosure, makeTrigger, renderDialog, tab } from './RoomTriggersDialog.test.shared';

afterEach(cleanup);

const failingRequest = () => {
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((_, fail) => {
    reject = fail;
  });
  return { promise, reject };
};

describe('RoomTriggersDialog mutations', () => {
  it('lets the owner toggle, keep (restoring Delete focus), see inline delete errors in ConfirmBar, and delete (restoring Close focus)', async () => {
    const onToggleTrigger = vi
      .fn<(...args: [string, boolean]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(undefined);
    const onDeleteTrigger = vi
      .fn<(...args: [string]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('delete failed'))
      .mockResolvedValueOnce(undefined);

    const { rerenderDialog } = renderDialog({
      highlightTriggerId: 'tr_watch',
      onToggleTrigger,
      onDeleteTrigger,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Could not update')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(onToggleTrigger).toHaveBeenCalledWith('tr_watch', false));

    const deleteIconBtn = screen.getByRole('button', { name: 'Delete' });
    fireEvent.click(deleteIconBtn);
    const confirmBar = screen.getByRole('group', { name: 'Delete this trigger?' });
    expect(deleteIconBtn.getAttribute('aria-controls')).toBe(confirmBar.id);
    const keepButton = within(confirmBar).getByRole('button', { name: 'Keep' });
    expect(document.activeElement).toBe(keepButton);
    fireEvent.click(keepButton);
    expect(onDeleteTrigger).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(deleteIconBtn);

    // Failed delete shows the alert inside ConfirmBar; retry succeeds.
    fireEvent.click(deleteIconBtn);
    const confirmGroup = screen.getByRole('group', { name: 'Delete this trigger?' });
    const confirmDeleteBtn = within(confirmGroup).getByRole('button', {
      name: 'Delete trigger',
    });
    confirmDeleteBtn.focus();
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() =>
      expect(within(confirmGroup).getByRole('alert').textContent).toContain('Could not delete')
    );
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() => expect(onDeleteTrigger).toHaveBeenCalledTimes(2));

    // Removing the deleted highlighted row moves lost focus back to Close and reflects the settled empty list.
    rerenderDialog({ triggers: [], highlightTriggerId: 'tr_watch' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    expect(document.querySelector('[data-trigger-missing]')?.textContent).toContain('tr_watch');
  });

  it('keeps focus on busy action buttons with aria-disabled and avoids stealing focus on row updates', async () => {
    let resolveToggle!: () => void;
    let resolveDelete!: () => void;
    const onToggleTrigger = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveToggle = resolve;
        })
    );
    const onDeleteTrigger = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
    );
    const first = makeTrigger({ triggerId: 'tr_watch', description: 'Design triage' });
    const { rerenderDialog } = renderDialog({
      triggers: [first],
      highlightTriggerId: 'tr_watch',
      onToggleTrigger,
      onDeleteTrigger,
    });

    // Open confirm bar first so we also verify Keep and Delete trigger reflect aria-disabled while toggling.
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const toggleBtn = screen.getByRole('button', { name: 'Disable' });
    toggleBtn.focus();
    fireEvent.click(toggleBtn);
    expect(document.activeElement).toBe(toggleBtn);
    expect(toggleBtn.hasAttribute('disabled')).toBe(false);
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Keep' }).getAttribute('aria-disabled')).toBe('true');
    expect(
      screen.getByRole('button', { name: 'Delete trigger' }).getAttribute('aria-disabled')
    ).toBe('true');
    fireEvent.click(toggleBtn);
    expect(onToggleTrigger).toHaveBeenCalledTimes(1);

    // Updating rows while focus is on a button inside the dialog does not steal focus back to the card.
    rerenderDialog({
      triggers: [first, makeTrigger({ triggerId: 'tr_other', description: 'Other' })],
      highlightTriggerId: 'tr_watch',
    });
    expect(document.activeElement).toBe(toggleBtn);

    resolveToggle();
    await waitFor(() => expect(toggleBtn.getAttribute('aria-disabled')).toBeNull());

    const confirmDeleteBtn = screen.getByRole('button', { name: 'Delete trigger' });
    confirmDeleteBtn.focus();
    fireEvent.click(confirmDeleteBtn);
    expect(document.activeElement).toBe(confirmDeleteBtn);
    expect(confirmDeleteBtn.hasAttribute('disabled')).toBe(false);
    expect(confirmDeleteBtn.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(confirmDeleteBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(onDeleteTrigger).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Deleting...' })).toBe(confirmDeleteBtn);

    resolveDelete();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull());
  });

  it('keeps Disable pending after reopening and reports its failure after a search hides the row', async () => {
    const request = failingRequest();
    const onToggleTrigger = vi.fn(() => request.promise);
    renderDialog({ onToggleTrigger });
    const toggle = disclosure('Design triage');
    fireEvent.click(toggle);
    fireEvent.click(tab('Disable'));
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: 'Updating...' })).toBeNull();
    fireEvent.click(toggle);
    const updating = tab('Updating...');
    expect(updating.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(updating);
    expect(onToggleTrigger).toHaveBeenCalledTimes(1);

    const search = screen.getByRole('textbox', { name: 'Search triggers' });
    fireEvent.change(search, { target: { value: 'no match' } });
    expect(screen.queryByRole('article')).toBeNull();
    await act(async () => request.reject(new Error('offline')));
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('alert').textContent).toContain('Could not update');
    expect(tab('Disable').getAttribute('aria-disabled')).toBeNull();
  });

  it('restores a pending delete confirmation on reopening and keeps the rejection available', async () => {
    const request = failingRequest();
    const onDeleteTrigger = vi.fn(() => request.promise);
    renderDialog({ onDeleteTrigger });
    const toggle = disclosure('Design triage');
    fireEvent.click(toggle);
    fireEvent.click(tab('Delete'));
    fireEvent.click(tab('Delete trigger'));
    fireEvent.click(toggle);
    expect(screen.queryByRole('group', { name: 'Delete this trigger?' })).toBeNull();
    fireEvent.click(toggle);
    const confirm = within(screen.getByRole('group', { name: 'Delete this trigger?' }));
    const deleting = confirm.getByRole('button', { name: 'Deleting...' });
    expect(deleting.getAttribute('aria-disabled')).toBe('true');
    expect(tab('Disable').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(deleting);
    expect(onDeleteTrigger).toHaveBeenCalledTimes(1);

    await act(async () => request.reject(new Error('offline')));
    expect(confirm.getByRole('alert').textContent).toContain('Could not delete');
    expect(
      confirm.getByRole('button', { name: 'Delete trigger' }).getAttribute('aria-disabled')
    ).toBeNull();
    fireEvent.click(confirm.getByRole('button', { name: 'Keep' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(tab('Delete'));
  });
});
