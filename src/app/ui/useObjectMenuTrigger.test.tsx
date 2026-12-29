// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useObjectMenuTrigger } from './useObjectMenuTrigger';

function Surface({ open }: { open: () => void }) {
  const trigger = useObjectMenuTrigger(open);
  return (
    <div {...trigger}>
      <span>Selectable title</span>
      <span>Another target</span>
    </div>
  );
}

const selectTitle = (title: HTMLElement) => {
  const range = document.createRange();
  range.selectNodeContents(title);
  document.getSelection()?.addRange(range);
};

const menuPress = (title: HTMLElement, press: MouseEventInit) =>
  fireEvent(title, new MouseEvent('pointerdown', { ...press, bubbles: true }));

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
});

it.each([
  { button: 2, ctrlKey: false },
  { button: 0, ctrlKey: true },
])('clears a word selected by the context press itself (%o)', (press) => {
  const open = vi.fn();
  render(<Surface open={open} />);
  const title = screen.getByText('Selectable title');
  menuPress(title, press);
  selectTitle(title);
  expect(fireEvent.contextMenu(title, press)).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(document.getSelection()?.isCollapsed).toBe(true);
});

it('leaves a selection made before the context press to the browser', () => {
  const open = vi.fn();
  render(<Surface open={open} />);
  const title = screen.getByText('Selectable title');
  selectTitle(title);
  const press = { button: 2 };
  menuPress(title, press);
  expect(fireEvent.contextMenu(title, press)).toBe(true);
  expect(open).not.toHaveBeenCalled();
  expect(document.getSelection()?.toString()).toBe('Selectable title');
});

it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])(
  'only lets a selection on the keyboard target keep its context key (%o)',
  (key) => {
    const open = vi.fn();
    render(<Surface open={open} />);
    const title = screen.getByText('Selectable title');
    selectTitle(title);
    expect(fireEvent.keyDown(title, key)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(document.getSelection()?.toString()).toBe('Selectable title');
    expect(fireEvent.keyDown(screen.getByText('Another target'), key)).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  }
);
