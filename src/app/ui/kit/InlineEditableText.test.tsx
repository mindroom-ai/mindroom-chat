// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { InlineEditableText } from './InlineEditableText';
import { FocusRing } from './InlineEditableText.css';

vi.unmock('../glass/GlassPrimitives');

it('keeps a local draft, ignores composing keys, and restores the latest value on Escape', () => {
  const commit = vi.fn();
  const view = render(<InlineEditableText label="Heading" value="Original" onCommit={commit} />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Heading' });
  act(() => field.focus());
  fireEvent.change(field, { target: { value: 'Work in progress' } });
  view.rerender(<InlineEditableText label="Heading" value="Updated elsewhere" onCommit={commit} />);
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 });
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe('Work in progress');
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(document.activeElement).toBe(field.parentElement);
  expect(field.parentElement?.classList.contains(FocusRing)).toBe(true);
  expect(field.value).toBe('Updated elsewhere');
  expect(commit).not.toHaveBeenCalled();
});

it('does not commit a stale value on blur when the focused field was not edited', () => {
  const commit = vi.fn();
  const view = render(<InlineEditableText label="Heading" value="Original" onCommit={commit} />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Heading' });
  act(() => field.focus());
  view.rerender(<InlineEditableText label="Heading" value="Updated elsewhere" onCommit={commit} />);
  act(() => field.blur());
  expect(commit).not.toHaveBeenCalled();
  expect(field.value).toBe('Updated elsewhere');
});

it('commits Enter without submitting and declines a blank title unless allowed', () => {
  const commit = vi.fn();
  const view = render(<InlineEditableText label="Heading" value="Original" onCommit={commit} />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Heading' });
  const edit = (value: string) => {
    act(() => field.focus());
    fireEvent.change(field, { target: { value } });
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
  };
  edit('New');
  expect(commit).toHaveBeenCalledWith('New');
  edit('  ');
  expect(commit).toHaveBeenCalledTimes(1);
  view.rerender(
    <InlineEditableText label="Heading" value="Original" onCommit={commit} allowEmpty />
  );
  edit('');
  expect(commit).toHaveBeenLastCalledWith('');
  view.rerender(<InlineEditableText label="Heading" value="Original" onCommit={commit} readOnly />);
  expect(field.readOnly).toBe(true);
});
