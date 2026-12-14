// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { disclosure, makeTrigger, renderDialog, button } from './RoomTriggersDialog.test.shared';

afterEach(cleanup);

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((succeed, fail) => {
    resolve = succeed;
    reject = fail;
  });
  return { promise, resolve, reject };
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

    fireEvent.click(button('Disable'));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Could not update')
    );
    fireEvent.click(button('Disable'));
    expect(onToggleTrigger).toHaveBeenCalledTimes(2);
    expect(onToggleTrigger).toHaveBeenNthCalledWith(2, 'tr_watch', false);
    await waitFor(() => expect(button('Disable').getAttribute('aria-disabled')).toBeNull());

    const deleteIconBtn = button('Delete');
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
    expect(document.activeElement).toBe(button('Close'));
    expect(screen.getByText('Trigger tr_watch is no longer in this room.')).toBeTruthy();
  });

  it('keeps a just-disabled row expanded and focused on Active until a pill is clicked', async () => {
    const first = makeTrigger({ triggerId: 'tr_a', description: 'First active' });
    const second = makeTrigger({ triggerId: 'tr_b', description: 'Second active' });
    const off = makeTrigger({ triggerId: 'tr_off', description: 'Already off', enabled: false });
    const { onToggleTrigger, rerenderDialog } = renderDialog({ triggers: [first, second, off] });
    expect(button('Active 2').getAttribute('aria-pressed')).toBe('true');
    const toggle = disclosure('First active');
    fireEvent.click(toggle);
    const disable = button('Disable');
    disable.focus();
    await act(async () => {
      fireEvent.click(disable);
    });
    expect(onToggleTrigger).toHaveBeenCalledWith('tr_a', false);

    rerenderDialog({
      triggers: [{ ...first, enabled: false, disabledReason: 'manual' }, second, off],
    });
    expect(button('Active 1').getAttribute('aria-pressed')).toBe('true');
    expect(disclosure('First active')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const row = within(toggle.closest('article')!);
    expect(row.getByText('Off', { exact: true })).toBeTruthy();
    expect(document.activeElement).toBe(row.getByRole('button', { name: 'Enable' }));

    fireEvent.click(button('Active 1'));
    expect(toggle.isConnected).toBe(false);
    fireEvent.click(button('Off 2'));
    expect(disclosure('First active')).toBeTruthy();
  });

  it('labels a just-enabled row On in the Off list until a filter pill is clicked', async () => {
    const first = makeTrigger({ triggerId: 'tr_a', description: 'First off', enabled: false });
    const second = makeTrigger({ triggerId: 'tr_b', description: 'Second off', enabled: false });
    const active = makeTrigger({ triggerId: 'tr_on', description: 'Already active' });
    const { onToggleTrigger, rerenderDialog } = renderDialog({ triggers: [first, second, active] });
    fireEvent.click(button('Off 2'));
    const toggle = disclosure('First off');
    fireEvent.click(toggle);
    await act(async () => {
      fireEvent.click(button('Enable'));
    });
    expect(onToggleTrigger).toHaveBeenCalledWith('tr_a', true);

    rerenderDialog({ triggers: [{ ...first, enabled: true }, second, active] });
    expect(disclosure('First off')).toBe(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(within(toggle).getByText('On', { exact: true })).toBeTruthy();

    fireEvent.click(button('Off 1'));
    expect(toggle.isConnected).toBe(false);
    expect(disclosure('Second off')).toBeTruthy();
    expect(screen.queryByText('On', { exact: true })).toBeNull();
  });

  it('keeps focus on busy action buttons with aria-disabled and avoids stealing focus on row updates', async () => {
    const toggleRequest = deferred<void>();
    const deleteRequest = deferred<void>();
    const onToggleTrigger = vi.fn(() => toggleRequest.promise);
    const onDeleteTrigger = vi.fn(() => deleteRequest.promise);
    const first = makeTrigger({ triggerId: 'tr_watch', description: 'Design triage' });
    const { rerenderDialog } = renderDialog({
      triggers: [first],
      highlightTriggerId: 'tr_watch',
      onToggleTrigger,
      onDeleteTrigger,
    });

    // Open confirm bar first so we also verify Keep and Delete trigger reflect aria-disabled while toggling.
    fireEvent.click(button('Delete'));
    const toggleBtn = button('Disable');
    toggleBtn.focus();
    fireEvent.click(toggleBtn);
    expect(document.activeElement).toBe(toggleBtn);
    expect(toggleBtn.hasAttribute('disabled')).toBe(false);
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(button('Keep').getAttribute('aria-disabled')).toBe('true');
    expect(button('Delete trigger').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(toggleBtn);
    expect(onToggleTrigger).toHaveBeenCalledTimes(1);

    // Updating rows while focus is on a button inside the dialog does not steal focus back to the card.
    rerenderDialog({
      triggers: [first, makeTrigger({ triggerId: 'tr_other', description: 'Other' })],
      highlightTriggerId: 'tr_watch',
    });
    expect(document.activeElement).toBe(toggleBtn);

    toggleRequest.resolve();
    await waitFor(() => expect(toggleBtn.getAttribute('aria-disabled')).toBeNull());

    const confirmDeleteBtn = button('Delete trigger');
    confirmDeleteBtn.focus();
    fireEvent.click(confirmDeleteBtn);
    expect(document.activeElement).toBe(confirmDeleteBtn);
    expect(confirmDeleteBtn.hasAttribute('disabled')).toBe(false);
    expect(confirmDeleteBtn.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(confirmDeleteBtn);
    fireEvent.click(button('Keep'));
    expect(onDeleteTrigger).toHaveBeenCalledTimes(1);
    expect(button('Deleting...')).toBe(confirmDeleteBtn);

    deleteRequest.resolve();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull());
  });

  it('keeps Disable pending after reopening and reports its failure after a search hides the row', async () => {
    const request = deferred<void>();
    const onToggleTrigger = vi.fn(() => request.promise);
    renderDialog({ onToggleTrigger });
    const toggle = disclosure('Design triage');
    fireEvent.click(toggle);
    fireEvent.click(button('Disable'));
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: 'Updating...' })).toBeNull();
    fireEvent.click(toggle);
    const updating = button('Updating...');
    expect(updating.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(updating);
    expect(onToggleTrigger).toHaveBeenCalledTimes(1);

    const search = screen.getByRole('textbox', { name: 'Search triggers' });
    fireEvent.change(search, { target: { value: 'no match' } });
    expect(screen.queryByRole('article')).toBeNull();
    await act(async () => request.reject(new Error('offline')));
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('alert').textContent).toContain('Could not update');
    expect(button('Disable').getAttribute('aria-disabled')).toBeNull();
  });

  it('restores a pending delete confirmation on reopening and keeps the rejection available', async () => {
    const request = deferred<void>();
    const onDeleteTrigger = vi.fn(() => request.promise);
    renderDialog({ onDeleteTrigger });
    const toggle = disclosure('Design triage');
    fireEvent.click(toggle);
    fireEvent.click(button('Delete'));
    fireEvent.click(button('Delete trigger'));
    fireEvent.click(toggle);
    expect(screen.queryByRole('group', { name: 'Delete this trigger?' })).toBeNull();
    fireEvent.click(toggle);
    const confirm = within(screen.getByRole('group', { name: 'Delete this trigger?' }));
    const deleting = confirm.getByRole('button', { name: 'Deleting...' });
    expect(deleting.getAttribute('aria-disabled')).toBe('true');
    expect(button('Disable').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(deleting);
    expect(onDeleteTrigger).toHaveBeenCalledTimes(1);

    await act(async () => request.reject(new Error('offline')));
    expect(confirm.getByRole('alert').textContent).toContain('Could not delete');
    expect(
      confirm.getByRole('button', { name: 'Delete trigger' }).getAttribute('aria-disabled')
    ).toBeNull();
    fireEvent.click(confirm.getByRole('button', { name: 'Keep' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(button('Delete'));
  });
});
