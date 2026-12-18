// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FocusTrap } from 'focus-trap-react';
import { createEditor, Editor, Transforms } from 'slate';
import { Editable, ReactEditor, Slate, withReact } from 'slate-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createParagraphElement, resetEditor } from '../editor/utils';
import {
  ComposerInlineFormatting,
  computeVisibleFormattingCount,
} from './ComposerFormattingToolbar';

vi.mock('focus-trap-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('focus-trap-react')>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <actual.FocusTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const metrics = { button: 32, gap: 4, divider: 1 };

describe('computeVisibleFormattingCount', () => {
  it('reserves collapse and overflow, adds the category divider, then frees the overflow space', () => {
    expect(computeVisibleFormattingCount(67, metrics)).toBe(0);
    expect(computeVisibleFormattingCount(104, metrics)).toBe(1);
    expect(computeVisibleFormattingCount(284, metrics)).toBe(6);
    expect(computeVisibleFormattingCount(324.99, metrics)).toBe(6);
    expect(computeVisibleFormattingCount(325, metrics)).toBe(7);
    // The last inline button needs exactly the space it frees by removing overflow.
    expect(computeVisibleFormattingCount(432.99, metrics)).toBe(9);
    expect(computeVisibleFormattingCount(433, metrics)).toBe(11);
    expect(computeVisibleFormattingCount(900, metrics)).toBe(11);
  });
});

const button = (name: string) => screen.getByRole('button', { name });
const toolbar = () => screen.getByRole('toolbar', { name: 'Formatting' });
const menu = (name = 'More formatting') => screen.getByRole('menu', { name });
const visibleFormatNames = () =>
  within(toolbar())
    .getAllByRole('button', { pressed: false })
    .map((entry) => entry.getAttribute('aria-label'));
const overflowFormatNames = (name?: string) =>
  within(menu(name))
    .getAllByRole('menuitemcheckbox')
    .map((entry) => entry.textContent);

function FormattingHarness() {
  const [expanded, setExpanded] = useState(false);
  return <ComposerInlineFormatting expanded={expanded} onToggle={() => setExpanded(!expanded)} />;
}

function renderFormatting(initialWidth = 500) {
  let width = initialWidth;
  const observers = new Set<ResizeObserverCallback>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.add(callback);
      }
      observe() {}
      disconnect() {
        observers.delete(this.callback);
      }
    }
  );
  const computed = window.getComputedStyle;
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = document.createElement('div').style;
    if (element.hasAttribute('data-inline-formatting')) {
      style.width = `${width}px`;
      style.columnGap = `${metrics.gap}px`;
    } else if (
      ['Formatting', 'More formatting', 'Hide formatting'].includes(
        element.getAttribute('aria-label') ?? ''
      )
    ) {
      style.width = `${metrics.button}px`;
    } else return computed(element, pseudo);
    return style;
  });
  const editor = withReact(createEditor());
  const paragraph = createParagraphElement('format me');
  render(
    <Slate editor={editor} initialValue={[paragraph]}>
      <Editable role="textbox" />
      <FormattingHarness />
    </Slate>
  );
  return {
    editor,
    text: screen.getByRole('textbox'),
    resize(next: number) {
      width = next;
      act(() => observers.forEach((notify) => notify([], {} as ResizeObserver)));
    },
  };
}

it('moves formats into and out of an open overflow menu with no duplicates', () => {
  const { resize } = renderFormatting();
  fireEvent.click(button('Formatting'));
  const all = visibleFormatNames();
  expect(all).toHaveLength(11);

  resize(284);
  expect(visibleFormatNames()).toEqual(all.slice(0, 6));
  fireEvent.click(button('More formatting'));
  expect(overflowFormatNames()).toEqual(all.slice(6));
  resize(104);
  expect(visibleFormatNames()).toEqual(all.slice(0, 1));
  expect(overflowFormatNames()).toEqual(all.slice(1));
  expect(within(menu()).getByRole('separator')).toBeTruthy();

  resize(67);
  expect(screen.queryByRole('toolbar')).toBeNull();
  expect(overflowFormatNames('Formatting')).toEqual(all);
  fireEvent.keyDown(button('Formatting'), { key: 'Escape' });
  expect(document.activeElement).toBe(button('Formatting'));

  resize(68);
  expect(button('Hide formatting')).toBeTruthy();
  expect(document.activeElement).toBe(button('More formatting'));
  fireEvent.click(button('More formatting'));
  resize(500);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(button('Hide formatting'));
  expect(visibleFormatNames()).toEqual(all);
});

it.each([
  { caret: false, width: 70 },
  { caret: true, width: 70 },
  { caret: false, width: 50 },
  { caret: true, width: 50 },
])(
  'formats Slate text and restores focus (caret=$caret, slot=$width)',
  async ({ caret, width }) => {
    const { editor, text } = renderFormatting(width);
    const selection = {
      anchor: Editor.start(editor, []),
      focus: caret ? Editor.start(editor, []) : Editor.end(editor, []),
    };
    await act(async () => {
      Transforms.select(editor, selection);
      ReactEditor.focus(editor);
    });
    if (caret) await act(async () => Editor.addMark(editor, 'italic', true));
    fireEvent.click(button('Formatting'));
    if (width === 70) fireEvent.click(button('More formatting'));
    fireEvent.click(
      within(menu(width === 50 ? 'Formatting' : undefined)).getByRole('menuitemcheckbox', {
        name: 'Bold',
        checked: false,
      })
    );
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(text));
    expect(editor.selection).toEqual(selection);
    if (caret) await act(async () => Editor.insertText(editor, 'X'));
    expect(Editor.leaf(editor, [0, 0])[0]).toEqual({
      text: caret ? 'X' : 'format me',
      bold: true,
      ...(caret && { italic: true }),
    });
  }
);

it('closes overflow without applying a saved selection to a replaced document', async () => {
  const { editor } = renderFormatting(70);
  await act(async () => Transforms.select(editor, Editor.range(editor, [])));
  fireEvent.click(button('Formatting'));
  fireEvent.click(button('More formatting'));
  await act(async () => {
    resetEditor(editor);
    Transforms.insertText(editor, 'replacement draft');
  });
  const caret = editor.selection;
  fireEvent.click(within(menu()).getByRole('menuitemcheckbox', { name: 'Bold', checked: false }));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(editor.children).toEqual([createParagraphElement('replacement draft')]);
  expect(editor.selection).toEqual(caret);
  expect(editor.marks).toBeNull();
});

it('leaves modified horizontal arrows to the app shortcuts', () => {
  renderFormatting();
  fireEvent.click(button('Formatting'), { detail: 0 });
  const bold = button('Bold');
  expect(document.activeElement).toBe(bold);
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
    expect(fireEvent.keyDown(bold, { key: 'ArrowLeft', [modifier]: true })).toBe(true);
    expect(document.activeElement).toBe(bold);
  }
});

it.each([false, true])(
  'hands keyboard focus across swaps and closes one layer per Escape (focus in menu=%s)',
  async (focusInMenu) => {
    renderFormatting(104);
    const formatting = button('Formatting');
    act(() => formatting.focus());
    fireEvent.click(formatting, { detail: 0 });
    expect(document.activeElement).toBe(button('Bold'));
    const more = button('More formatting');
    fireEvent.keyDown(button('Bold'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(more);
    fireEvent.click(more, { detail: 0 });
    const item = within(menu()).getAllByRole('menuitemcheckbox')[0]!;
    if (focusInMenu) act(() => item.focus());
    fireEvent.keyDown(focusInMenu ? item : more, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(more);
    expect(toolbar()).toBeTruthy();
    fireEvent.keyDown(more, { key: 'Escape' });
    expect(document.activeElement).toBe(button('Formatting'));
    expect(screen.queryByRole('toolbar')).toBeNull();
  }
);
