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

  it('uses one time for the same minute and includes dates when a range crosses midnight', () => {
    const firstTs = new Date(2026, 11, 31, 21, 40).getTime();
    const nextDay = new Date(2027, 0, 1, 21, 40).getTime();
    const onToggle = vi.fn();
    const { rerender } = render(
      <TurnBreak
        count={6}
        scheduled={{ firstTs, lastTs: firstTs + 1000 }}
        open={false}
        onToggle={onToggle}
      />
    );
    const button = screen.getByRole('button', { name: '6 scheduled tasks' });
    expect(button.textContent?.match(/:40/g)).toHaveLength(1);
    rerender(
      <TurnBreak
        count={6}
        scheduled={{ firstTs, lastTs: nextDay }}
        open={false}
        onToggle={onToggle}
      />
    );
    expect(button.textContent).toContain('2026');
    expect(button.textContent).toContain('2027');
    expect(button.textContent?.match(/:40/g)).toHaveLength(2);
  });
});
