// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { HomePeopleFilter } from './HomeListControls';

afterEach(cleanup);

it('clears the local agent filter without sending Escape to navigation', () => {
  function Filter() {
    const [value, setValue] = useState('');
    return (
      <nav>
        <HomePeopleFilter list="agents" value={value} count={value ? 1 : 3} onChange={setValue} />
      </nav>
    );
  }
  render(<Filter />);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Filter agents' });
  expect(field.getAttribute('dir')).toBe('auto');

  fireEvent.change(field, { target: { value: 'planner' } });
  expect(screen.getByRole('status').textContent).toBe('1');
  expect(field.getAttribute('aria-keyshortcuts')).toBe('Escape');
  const onKeyDown = vi.fn();
  document.addEventListener('keydown', onKeyDown, { once: true });
  try {
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(false);
    expect(field.value).toBe('');
    expect(onKeyDown).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener('keydown', onKeyDown);
  }

  fireEvent.change(field, { target: { value: 'planner' } });
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(field.value).toBe('');
  expect(document.activeElement).toBe(field);
  expect(screen.getByRole('status').textContent).toBe('3');
});
