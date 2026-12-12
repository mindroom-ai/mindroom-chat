// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PollEditorDialog } from './PollEditorDialog';
import type { PollDraft } from '../../event-store/polls/pollTypes';

vi.mock('../../ui/Modal500', () => ({
  Modal500: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock('../../ui/DialogChrome', () => ({
  DialogCloseButton: ({ label, onClick }: { label: string; onClick: () => void }) => (
    <button type="button" aria-label={label} onClick={onClick}>
      Close
    </button>
  ),
  SheetScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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
