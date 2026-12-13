// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import '../../ui/__tests__/kitSetup';
import { PollEditorDialog } from './PollEditorDialog';

vi.unmock('../../ui/glass/GlassPrimitives');

const initial: PollDraft = {
  question: 'Which environment?',
  answers: [
    { id: 'stable-id-a', text: 'Staging' },
    { id: 'stable-id-b', text: 'Production' },
  ],
  kind: 'disclosed',
  maxSelections: 1,
};

const answer = (number: number) =>
  screen.getByLabelText<HTMLInputElement>(`Answer ${number}`, { exact: true });
const action = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('PollEditorDialog', () => {
  it.each([ScreenSize.Desktop, ScreenSize.Mobile])('opens a named form sheet on %s', (size) => {
    const close = vi.fn();
    render(
      <ScreenSizeProvider value={size}>
        <PollEditorDialog mode="create" onSubmit={vi.fn()} onClose={close} />
      </ScreenSizeProvider>
    );
    const dialog = screen.getByRole('dialog', { name: 'Create poll' });
    const form = within(dialog).getByRole<HTMLFormElement>('form', { name: 'Create poll' });
    const question = within(form).getByLabelText('Question', { exact: true });
    expect(dialog.closest('[data-modal-layer]') !== null).toBe(size === ScreenSize.Desktop);
    expect(document.activeElement === question).toBe(size === ScreenSize.Desktop);
    expect(action('Create poll').form).toBe(form);
    expect(form.contains(action('Create poll'))).toBe(false);
    fireEvent.keyDown(action('Close poll editor'), { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps answer IDs when answers are reordered and a new answer is removed', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <PollEditorDialog mode="edit" initial={initial} onSubmit={onSubmit} onClose={vi.fn()} />
    );
    expect(action('Remove answer 1').disabled).toBe(true);
    fireEvent.click(action('Add answer'));
    expect(answer(3).value).toBe('');
    fireEvent.click(action('Move answer 1 down'));
    expect(answer(1).value).toBe('Production');
    fireEvent.click(action('Remove answer 3'));
    expect(screen.queryByLabelText('Answer 3', { exact: true })).toBeNull();
    await act(async () => fireEvent.click(action('Save changes')));
    expect(onSubmit).toHaveBeenCalledWith({ ...initial, answers: [...initial.answers].reverse() });
  });

  it('requires a question and unique answers before submission', () => {
    const onSubmit = vi.fn();
    render(<PollEditorDialog mode="create" onSubmit={onSubmit} onClose={vi.fn()} />);
    fireEvent.click(action('Create poll'));
    expect(screen.getByRole('alert').textContent).toBe('Enter a question.');
    fireEvent.change(screen.getByLabelText('Question', { exact: true }), {
      target: { value: 'Where?' },
    });
    fireEvent.change(answer(1), { target: { value: 'Staging' } });
    fireEvent.change(answer(2), { target: { value: ' staging ' } });
    fireEvent.click(action('Create poll'));
    expect(screen.getByRole('alert').textContent).toBe('Answers must be unique.');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ['Answer selection', 'Single choice', 'Multiple choice', 'ArrowLeft', 'ArrowRight'],
    ['Results visibility', 'Disclosed', 'Undisclosed', 'ArrowDown', 'ArrowUp'],
  ])('moves focus and selection with arrow keys in %s', (name, first, second, forward, back) => {
    render(
      <PollEditorDialog mode="create" initial={initial} onSubmit={vi.fn()} onClose={vi.fn()} />
    );
    const group = within(screen.getByRole('radiogroup', { name }));
    const selected = group.getByRole('radio', { name: first, checked: true });
    const other = group.getByRole('radio', { name: second, checked: false });
    fireEvent.keyDown(selected, { key: forward });
    expect(group.getByRole('radio', { checked: true })).toBe(other);
    expect(document.activeElement).toBe(other);
    expect(selected.tabIndex).toBe(-1);
    expect(other.tabIndex).toBe(0);
    if (second === 'Multiple choice') {
      expect(
        screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Maximum selections' }).value
      ).toBe('2');
    }
    fireEvent.keyDown(other, { key: back });
    expect(group.getByRole('radio', { checked: true })).toBe(selected);
    expect(document.activeElement).toBe(selected);
  });

  it('rejects an oversized edit before submitting', () => {
    const onSubmit = vi.fn();
    render(
      <PollEditorDialog
        mode="edit"
        initial={{ ...initial, question: 'x'.repeat(5000) }}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(action('Save changes'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('too large');
  });

  it('locks dismissal and editing during submission, while keeping the form tabbable', async () => {
    let resolve!: () => void;
    const promise = new Promise<void>((finish) => {
      resolve = finish;
    });
    const onSubmit = vi.fn(() => promise);
    const onClose = vi.fn();
    render(
      <PollEditorDialog mode="edit" initial={initial} onSubmit={onSubmit} onClose={onClose} />
    );
    const form = screen.getByRole('form', { name: 'Edit poll' });
    fireEvent.click(action('Save changes'));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(screen.getByRole('dialog').querySelector('button:enabled, input:enabled')).toBeNull();
    expect(form.tabIndex).toBe(0);
    form.focus();
    fireEvent.keyDown(form, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => resolve());
    expect(action('Save changes').disabled).toBe(false);
  });

  it('adds options up to the ten-answer limit', () => {
    render(
      <PollEditorDialog mode="create" initial={initial} onSubmit={vi.fn()} onClose={vi.fn()} />
    );
    const addAnswer = action('Add answer');
    for (let count = 0; count < 8; count += 1) fireEvent.click(addAnswer);
    expect(screen.getAllByLabelText(/^Answer \d+$/)).toHaveLength(10);
    expect(addAnswer.disabled).toBe(true);
  });
});
