// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../../ui/__tests__/kitSetup';
import { ThreadTagPicker } from './ThreadTagPicker';

vi.unmock('../../ui/glass/GlassPrimitives');

const tags = ['bug', 'feature', 'urgent'];
const trigger = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Add tag' });
const input = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Filter or create tag' });
const open = () => {
  fireEvent.click(trigger());
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(input());
  return input();
};
const type = (value: string) => fireEvent.change(input(), { target: { value } });

it('focuses search, filters tags and moves from search to matching rows with the arrow keys', async () => {
  const onAddTag = vi.fn();
  render(<ThreadTagPicker availableTags={tags} onAddTag={onAddTag} />);
  trigger().focus();
  const search = open();
  type('g');
  expect(screen.queryByRole('menuitem', { name: 'feature' })).toBeNull();
  fireEvent.keyDown(search, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'urgent' }));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  const bug = screen.getByRole('menuitem', { name: 'bug' });
  expect(document.activeElement).toBe(bug);
  // Changing the search must not rerun the focus-on-open effect and pull focus off a row.
  type('bug');
  expect(document.activeElement).toBe(bug);
  fireEvent.click(bug);
  expect(onAddTag).toHaveBeenCalledExactlyOnceWith('bug');
  expect(screen.queryByRole('menu')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger()));
  expect(open().value).toBe('');
});

it('creates a normalized tag on Enter but ignores the Enter that confirms an IME candidate', () => {
  const onAddTag = vi.fn();
  render(<ThreadTagPicker availableTags={tags} onAddTag={onAddTag} />);
  const search = open();
  type('  Design  ');
  expect(screen.getByRole('menuitem', { name: /design/ })).toBeTruthy();
  fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 });
  expect(onAddTag).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(onAddTag).toHaveBeenCalledExactlyOnceWith('design');
  expect(screen.queryByRole('menu')).toBeNull();
});

it('resets search on Escape, outside press or disabling, without adding a tag', () => {
  const onAddTag = vi.fn();
  const picker = (disabled = false) => (
    <>
      <ThreadTagPicker availableTags={tags} onAddTag={onAddTag} disabled={disabled} />
      <button type="button">Outside</button>
    </>
  );
  const { rerender } = render(picker());
  open();
  type('feature');
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(open().value).toBe('');
  type('urgent');
  fireEvent.mouseDown(screen.getByRole('button', { name: 'Outside' }));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(open().value).toBe('');
  type('bug');
  rerender(picker(true));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(trigger().disabled).toBe(true);
  fireEvent.click(trigger());
  expect(screen.queryByRole('menu')).toBeNull();
  rerender(picker());
  expect(open().value).toBe('');
  expect(onAddTag).not.toHaveBeenCalled();
});
