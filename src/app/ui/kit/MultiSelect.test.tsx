// @vitest-environment jsdom
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { MultiSelect } from './MultiSelect';

vi.unmock('../glass/GlassPrimitives');

function Topics({ disabled }: { disabled?: boolean }) {
  const [value, setValue] = useState(['build']);
  return (
    <MultiSelect
      ariaLabel="Topics"
      disabled={disabled}
      options={[
        { value: 'build', label: 'Build' },
        { value: 'design', label: 'Design' },
      ]}
      value={value}
      onChange={setValue}
    />
  );
}

it('toggles checkable choices and removes a token without nesting a button', () => {
  const { container } = render(<Topics />);
  const add = screen.getByRole('button', { name: '+ Add' });
  fireEvent.click(add);
  const design = screen.getByRole('menuitemcheckbox', { name: 'Design', checked: false });
  fireEvent.click(design);
  expect(screen.getByRole('menuitemcheckbox', { name: 'Design', checked: true })).toBe(design);
  fireEvent.keyDown(design, { key: 'Escape' });
  const remove = screen.getByRole('button', { name: 'Remove Design' });
  expect(remove.previousElementSibling?.textContent).toBe('Design');
  expect(container.querySelector('button button')).toBeNull();
  fireEvent.click(remove);
  expect(remove.isConnected).toBe(false);
  expect(document.activeElement).toBe(add);
  expect(screen.getByRole('button', { name: 'Remove Build' })).toBeTruthy();
});

it('does not reopen after being disabled with a selected option and the menu still open', () => {
  const { rerender } = render(<Topics />);
  const add = screen.getByRole('button', { name: '+ Add' });
  fireEvent.click(add);
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Design' }));
  expect(screen.getByRole('menuitemcheckbox', { name: 'Design', checked: true })).toBeTruthy();

  rerender(<Topics disabled />);
  expect(screen.queryByRole('menu')).toBeNull();
  rerender(<Topics />);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.getByRole('button', { name: '+ Add', expanded: false })).toBe(add);

  fireEvent.click(add);
  expect(screen.getByRole('menuitemcheckbox', { name: 'Design', checked: true })).toBeTruthy();
});

it('does not offer removal for a selected disabled option', () => {
  const onChange = vi.fn();
  render(
    <MultiSelect
      ariaLabel="Topics"
      options={[{ value: 'build', label: 'Build', disabled: true }]}
      value={['build']}
      onChange={onChange}
    />
  );
  expect(screen.getByText('Build')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Remove Build' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '+ Add' }));
  const choice = screen.getByRole<HTMLButtonElement>('menuitemcheckbox', {
    name: 'Build',
    checked: true,
  });
  expect(choice.disabled).toBe(true);
  choice.click();
  expect(onChange).not.toHaveBeenCalled();
});
