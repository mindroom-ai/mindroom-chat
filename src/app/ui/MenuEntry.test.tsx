// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { Icons } from 'folds';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu } from './glass/GlassPrimitives';
import { MenuEntry, MenuGroup, MenuSwitchEntry } from './MenuEntry';
import { CollapsibleMenuChoices } from './CollapsibleMenuChoices';

vi.unmock('./glass/GlassPrimitives');

afterEach(cleanup);

describe('MenuEntry', () => {
  it('leads with the action icon in reading order and leaves the shortcut and selection at the end', () => {
    render(
      <Menu dir="rtl">
        <MenuEntry
          label="Open thread"
          icon={Icons.ArrowRight}
          directional
          shortcut="resolveThread"
          trailing={<span aria-hidden="true" data-selection />}
          onSelect={() => undefined}
        />
      </Menu>
    );
    const row = screen.getByRole('menuitem', { name: 'Open thread' });
    expect(row.firstElementChild?.hasAttribute('data-directional')).toBe(true);
    const label = screen.getByText('Open thread');
    expect(label.previousElementSibling).toBe(row.firstElementChild);
    expect(label.nextElementSibling?.querySelector('kbd[data-keys]')).not.toBeNull();
    expect(row.lastElementChild?.querySelector('[data-selection]')).not.toBeNull();
  });

  it('lets a non-nullish after replace the ordinary action icon even with a shortcut', () => {
    render(
      <Menu>
        <MenuEntry
          label="Count"
          icon={Icons.Clock}
          shortcut="resolveThread"
          after={0}
          onSelect={vi.fn()}
        />
      </Menu>
    );
    const row = screen.getByRole('menuitem');
    expect(row.querySelector('svg')).toBeNull();
    expect(row.lastElementChild?.textContent).toMatch(/0$/);
  });

  it.each([
    ['icon', 'svg'],
    ['trailing', '[data-trailing]'],
    ['after', '[data-after]'],
  ])('keeps custom leading content when the end uses %s', (end, selector) => {
    render(
      <Menu>
        <MenuEntry
          label="Take action"
          before={<span aria-hidden="true" data-leading />}
          icon={Icons.Clock}
          trailing={end === 'icon' ? undefined : <span aria-hidden="true" data-trailing />}
          after={end === 'after' ? <span aria-hidden="true" data-after /> : undefined}
          onSelect={vi.fn()}
        />
      </Menu>
    );
    const row = screen.getByRole('menuitem', { name: 'Take action' });
    expect(row.firstElementChild?.hasAttribute('data-leading')).toBe(true);
    expect(row.lastElementChild?.matches(selector)).toBe(true);
    expect(row.querySelectorAll('svg')).toHaveLength(end === 'icon' ? 1 : 0);
  });

  it('keeps the legacy radio check trailing and lets after replace it', () => {
    render(
      <Menu>
        <MenuEntry
          role="menuitemradio"
          aria-checked={true}
          label="Merge commit"
          icon={Icons.Check}
          onSelect={vi.fn()}
        />
        <MenuEntry
          role="menuitemradio"
          aria-checked={false}
          label="Squash and merge"
          icon={Icons.Check}
          after={<span aria-hidden="true" data-check-placeholder />}
          onSelect={vi.fn()}
        />
      </Menu>
    );
    const unselected = screen.getByRole('menuitemradio', {
      name: 'Squash and merge',
      checked: false,
    });
    expect(unselected.querySelector('svg')).toBeNull();
    expect(unselected.lastElementChild?.hasAttribute('data-check-placeholder')).toBe(true);
    const selected = screen.getByRole('menuitemradio', { name: 'Merge commit', checked: true });
    expect(selected.querySelectorAll('svg')).toHaveLength(1);
    expect(selected.lastElementChild).toBe(selected.querySelector('svg'));
  });
});

describe('MenuGroup', () => {
  it('omits group role and heading when label is unset', () => {
    render(
      <Menu>
        <MenuGroup>
          <MenuEntry label="Action" icon={Icons.Check} onSelect={vi.fn()} />
        </MenuGroup>
      </Menu>
    );
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('renders an overline heading linked by aria-labelledby when label is set', () => {
    render(
      <Menu>
        <MenuGroup label="Preferences">
          <MenuEntry label="Notifications" icon={Icons.Bell} onSelect={vi.fn()} />
        </MenuGroup>
      </Menu>
    );
    const group = screen.getByRole('group', { name: 'Preferences' });
    const headingId = group.getAttribute('aria-labelledby');
    expect(headingId).toBeTruthy();
    expect(document.getElementById(headingId!)?.textContent).toBe('Preferences');
  });
});

describe('MenuSwitchEntry', () => {
  it('keeps the leading directional icon separate from the trailing switch and label', () => {
    render(
      <Menu dir="rtl">
        <MenuSwitchEntry
          label="Show times"
          icon={Icons.Clock}
          directional
          checked
          onToggle={vi.fn()}
        />
      </Menu>
    );
    const row = screen.getByRole('menuitemcheckbox', { name: 'Show times' });
    expect(row.firstElementChild?.matches('svg[data-directional][aria-hidden="true"]')).toBe(true);
    expect(screen.getByText('Show times').previousElementSibling).toBe(row.firstElementChild);
    expect(row.lastElementChild?.hasAttribute('data-checked')).toBe(true);
  });

  it('renders a menuitemcheckbox with a disabled aria-hidden switch and toggles on click, Enter and Space', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <Menu>
        <MenuGroup>
          <MenuSwitchEntry
            label="Show Tool Calls"
            checked={false}
            onToggle={onToggle}
            data-tool-calls-toggle=""
          />
        </MenuGroup>
      </Menu>
    );

    const item = screen.getByRole('menuitemcheckbox', { name: 'Show Tool Calls' });
    expect(item.tagName).toBe('DIV');
    expect(item.getAttribute('aria-checked')).toBe('false');
    expect(item.getAttribute('tabindex')).toBe('0');
    expect(item.hasAttribute('data-tool-calls-toggle')).toBe(true);

    const mark = item.querySelector('[data-checked]');
    expect(mark?.getAttribute('aria-hidden')).toBe('true');
    expect(mark?.tagName).toBe('SPAN');
    expect(item.querySelector('button')).toBeNull();

    fireEvent.click(item);
    expect(onToggle).toHaveBeenCalledTimes(1);

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    item.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onToggle).toHaveBeenCalledTimes(2);

    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    item.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(true);
    expect(onToggle).toHaveBeenCalledTimes(3);

    const repeat = new KeyboardEvent('keydown', {
      key: ' ',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    item.dispatchEvent(repeat);
    expect(repeat.defaultPrevented).toBe(true);
    expect(onToggle).toHaveBeenCalledTimes(3);

    const other = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    item.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(3);

    rerender(
      <Menu>
        <MenuGroup>
          <MenuSwitchEntry label="Show Tool Calls" checked onToggle={onToggle} />
        </MenuGroup>
      </Menu>
    );
    expect(
      screen.getByRole('menuitemcheckbox', { name: 'Show Tool Calls' }).getAttribute('aria-checked')
    ).toBe('true');
  });

  it('has zero axe nested-interactive violations when rendered inside a Menu', async () => {
    const { container } = render(
      <Menu>
        <MenuGroup>
          <MenuSwitchEntry label="Show Tool Calls" checked={false} onToggle={vi.fn()} />
          <MenuSwitchEntry label="Compact Mode" checked onToggle={vi.fn()} />
        </MenuGroup>
      </Menu>
    );

    const results = await axe.run(container, { runOnly: ['nested-interactive'] });
    expect(results.violations).toEqual([]);
  });
});

describe('CollapsibleMenuChoices', () => {
  it('names a valueless disclosure only by its label and delegates changes when controlled', () => {
    const onExpandedChange = vi.fn();
    const view = (expanded: boolean) => (
      <Menu>
        <CollapsibleMenuChoices
          label="Add to space"
          expanded={expanded}
          onExpandedChange={onExpandedChange}
        >
          <MenuEntry label="New Room" onSelect={vi.fn()} />
        </CollapsibleMenuChoices>
      </Menu>
    );
    const { rerender } = render(view(false));
    const row = screen.getByRole('menuitem', { name: 'Add to space' });
    expect(row.getAttribute('aria-labelledby')).toBe(screen.getByText('Add to space').id);
    expect(row.querySelectorAll('span')).toHaveLength(1);
    fireEvent.click(row);
    expect(onExpandedChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole('menuitem', { name: 'New Room' })).toBeNull();
    rerender(view(true));
    expect(screen.getByRole('group', { name: 'Add to space' }).id).toBe(
      row.getAttribute('aria-controls')
    );
    fireEvent.click(row);
    expect(onExpandedChange).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole('menuitem', { name: 'New Room' })).toBeTruthy();
  });
});
