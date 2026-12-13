// @vitest-environment jsdom
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { MultiSelect } from './MultiSelect';

vi.unmock('../glass/GlassPrimitives');

function Topics() {
  const [value, setValue] = useState(['build']);
  return (
    <MultiSelect
      ariaLabel="Topics"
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
