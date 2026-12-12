// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PollEditorDialog } from './PollEditorDialog';
import type { PollDraft } from '../../event-store/polls/pollTypes';

vi.mock('../../ui/Modal500', () => ({
  Modal500: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));

const initial: PollDraft = {
  question: 'Which environment?',
  answers: [
    { id: 'stable-id-a', text: 'Staging' },
    { id: 'stable-id-b', text: 'Production' },
  ],
  kind: 'disclosed',
  maxSelections: 1,
};

describe('PollEditorDialog', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('keeps answer IDs when answers are reordered and submits their new order', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    act(() =>
      root.render(
        <PollEditorDialog mode="edit" initial={initial} onSubmit={onSubmit} onClose={vi.fn()} />
      )
    );
    const moveStagingDown = container.querySelector<HTMLButtonElement>(
      '[aria-label="Move answer 1 down"]'
    );
    act(() => moveStagingDown?.click());
    const save = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Save changes'
    );
    await act(async () => save?.click());
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        answers: [
          { id: 'stable-id-b', text: 'Production' },
          { id: 'stable-id-a', text: 'Staging' },
        ],
      })
    );
  });

  it('validates unique non-empty answers before submission', async () => {
    const onSubmit = vi.fn();
    act(() =>
      root.render(
        <PollEditorDialog mode="create" initial={initial} onSubmit={onSubmit} onClose={vi.fn()} />
      )
    );
    const inputs = container.querySelectorAll<HTMLInputElement>('input[aria-label^="Answer"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(inputs[1], ' staging ');
      inputs[1]?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const create = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Create poll'
    );
    await act(async () => create?.click());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unique');
  });

  it.each([
    ['Answer selection', 'Single choice', 'Multiple choice', 'ArrowLeft', 'ArrowRight'],
    ['Results visibility', 'Disclosed', 'Undisclosed', 'ArrowDown', 'ArrowUp'],
  ])('moves focus and selection with arrow keys in %s', (name, first, second, forward, back) => {
    act(() =>
      root.render(
        <PollEditorDialog mode="create" initial={initial} onSubmit={vi.fn()} onClose={vi.fn()} />
      )
    );
    const group = within(within(container).getByRole('radiogroup', { name }));
    const selected = group.getByRole('radio', { name: first, checked: true });
    const other = group.getByRole('radio', { name: second, checked: false });
    expect(selected.tabIndex).toBe(0);
    expect(other.tabIndex).toBe(-1);
    selected.focus();
    fireEvent.keyDown(selected, { key: forward });
    expect(group.getByRole('radio', { checked: true })).toBe(other);
    expect(document.activeElement).toBe(other);
    expect(selected.tabIndex).toBe(-1);
    expect(other.tabIndex).toBe(0);
    fireEvent.keyDown(other, { key: back });
    expect(group.getByRole('radio', { checked: true })).toBe(selected);
    expect(document.activeElement).toBe(selected);
  });

  it('rejects an oversized edit before submitting', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    act(() =>
      root.render(
        <PollEditorDialog
          mode="edit"
          initial={{ ...initial, question: 'x'.repeat(5000) }}
          onSubmit={onSubmit}
          onClose={vi.fn()}
        />
      )
    );
    const view = within(container);
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save changes' })));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(view.getByRole('alert').textContent).toContain('too large');
  });

  it('keeps the scroll viewport tabbable while submission disables the form controls', async () => {
    let finishSubmission: () => void = () => undefined;
    const submission = new Promise<void>((resolve) => {
      finishSubmission = resolve;
    });
    const onSubmit = vi.fn(() => submission);
    act(() =>
      root.render(
        <PollEditorDialog mode="edit" initial={initial} onSubmit={onSubmit} onClose={vi.fn()} />
      )
    );
    const dialog = container.querySelector('[role="dialog"]');
    act(() => dialog?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(dialog?.querySelector('button:not(:disabled), input:not(:disabled)')).toBeNull();
    const scrollViewport = dialog?.querySelector<HTMLElement>('[tabindex="0"]');
    expect(scrollViewport).toBeInstanceOf(HTMLElement);
    scrollViewport?.focus();
    expect(document.activeElement).toBe(scrollViewport);
    await act(async () => finishSubmission());
  });

  it('adds options up to the ten-answer limit', () => {
    act(() =>
      root.render(
        <PollEditorDialog mode="create" initial={initial} onSubmit={vi.fn()} onClose={vi.fn()} />
      )
    );
    const addAnswer = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Add answer'
    );
    expect(addAnswer).toBeTruthy();
    for (let count = 0; count < 8; count += 1) act(() => addAnswer?.click());
    expect(container.querySelectorAll('input[aria-label^="Answer"]')).toHaveLength(10);
    expect(addAnswer?.hasAttribute('disabled')).toBe(true);
  });
});
