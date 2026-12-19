// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TurnBreak } from './TurnBreak';

describe('TurnBreak', () => {
  it('shows a plain count and offers to hide the messages once open', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<TurnBreak count={5} open={false} onToggle={onToggle} />);
    const button = screen.getByRole('button', { name: '5 earlier messages' });
    expect(button.textContent).toBe('5 earlier messages');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
    rerender(<TurnBreak count={5} open onToggle={onToggle} />);
    expect(screen.getByRole('button', { name: 'Hide 5 messages' })).toBe(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });
});
