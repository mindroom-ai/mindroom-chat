// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createEditor, Editor, Transforms } from 'slate';
import { Editable, ReactEditor, Slate, withReact } from 'slate-react';
import { afterEach, expect, it } from 'vitest';
import { createParagraphElement } from '../editor/utils';
import { ComposerInlineFormatting } from './ComposerFormattingToolbar';

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('dir');
});

const button = (name: string) => screen.getByRole('button', { name, exact: true });

function FormattingHarness() {
  const [expanded, setExpanded] = useState(false);
  return <ComposerInlineFormatting expanded={expanded} onToggle={() => setExpanded(!expanded)} />;
}

function renderFormatting() {
  const editor = withReact(createEditor());
  render(
    <Slate editor={editor} initialValue={[createParagraphElement('format me')]}>
      <Editable role="textbox" />
      <FormattingHarness />
    </Slate>
  );
  return { editor, text: screen.getByRole('textbox') };
}

it.each(['ltr', 'rtl'])(
  'keeps one trigger and all format buttons in keyboard order (%s)',
  (dir) => {
    document.documentElement.dir = dir;
    renderFormatting();
    const trigger = button('Formatting');
    act(() => trigger.focus());
    fireEvent.click(trigger, { detail: 0 });
    expect(button('Hide formatting')).toBe(trigger);
    const toolbar = screen.getByRole('toolbar', { name: 'Formatting' });
    const bold = within(toolbar).getByRole('button', { name: 'Bold', pressed: false });
    expect(within(toolbar).getAllByRole('button', { pressed: false })).toHaveLength(11);
    expect(document.activeElement).toBe(bold);
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    expect(fireEvent.keyDown(bold, { key: back, altKey: true })).toBe(true);
    expect(document.activeElement).toBe(bold);
    fireEvent.keyDown(bold, { key: back });
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: forward });
    expect(document.activeElement).toBe(bold);
    fireEvent.keyDown(bold, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    expect(button('Formatting')).toBe(trigger);
    expect(screen.queryByRole('toolbar')).toBeNull();
  }
);

it.each([false, true])(
  'formats without moving editor focus or selection (caret=%s)',
  async (caret) => {
    const { editor, text } = renderFormatting();
    const selection = {
      anchor: Editor.start(editor, []),
      focus: caret ? Editor.start(editor, []) : Editor.end(editor, []),
    };
    await act(async () => Transforms.select(editor, selection));
    await act(async () => ReactEditor.focus(editor));
    expect(document.activeElement).toBe(text);
    if (caret) await act(async () => Editor.addMark(editor, 'italic', true));
    const tap = (target: HTMLElement) => {
      expect(fireEvent.mouseDown(target)).toBe(false);
      fireEvent.click(target, { detail: 1 });
    };
    tap(button('Formatting'));
    await act(async () => tap(button('Bold')));
    expect(screen.getByRole('button', { name: 'Bold', pressed: true })).toBeTruthy();
    tap(button('Hide formatting'));
    expect(document.activeElement).toBe(text);
    expect(editor.selection).toEqual(selection);
    if (caret) await act(async () => Editor.insertText(editor, 'X'));
    expect(Editor.leaf(editor, [0, 0])[0]).toEqual({
      text: caret ? 'X' : 'format me',
      bold: true,
      ...(caret && { italic: true }),
    });
  }
);
