// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { MemberPicker } from './MemberPicker';

vi.unmock('../glass/GlassPrimitives');

it('renders caller avatars or initials and searches member detail without a domain model', () => {
  const onChange = vi.fn();
  render(
    <MemberPicker
      ariaLabel="Owner"
      members={[
        { value: 'rae', label: 'Rae Lane', detail: 'Design' },
        { value: 'sam', label: 'Sam Orchard', avatar: <span data-testid="sam-avatar">◉</span> },
      ]}
      onChange={onChange}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Owner' }));
  expect(screen.getByText('RL').getAttribute('aria-hidden')).toBe('true');
  expect(screen.getByTestId('sam-avatar')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'design' } });
  expect(screen.queryByTestId('sam-avatar')).toBeNull();
  fireEvent.click(screen.getByRole('menuitemradio', { name: /Rae Lane/ }));
  expect(onChange).toHaveBeenCalledWith('rae');
});
