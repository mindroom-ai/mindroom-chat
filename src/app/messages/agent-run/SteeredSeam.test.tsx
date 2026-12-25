// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { createStore, Provider } from 'jotai';
import type { ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { settingsAtom } from '../../preferences/settings';
import { SteeredSeam } from './SteeredSeam';

vi.unmock('../../ui/glass/GlassPrimitives');

vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('edits the default from the seam without handling the click or Escape in the message row', async () => {
  const store = createStore();
  const rowClick = vi.fn();
  const escape = vi.fn();
  window.addEventListener('keydown', escape);
  try {
    render(
      <Provider store={store}>
        <div onClick={rowClick} onKeyDown={escape}>
          <SteeredSeam readOnly={false} />
        </div>
      </Provider>
    );
    const pencil = screen.getByRole('button', { name: 'When an agent is replying, Send' });
    // jsdom does not give the rendered trigger a layout box.
    vi.spyOn(pencil, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
    fireEvent.click(pencil);
    let menu = screen.getByRole('menu', { name: 'When an agent is replying, Send' });
    const steer = within(menu).getByRole('menuitemradio', { name: 'Steer', checked: true });
    await waitFor(() => expect(document.activeElement).toBe(steer));
    fireEvent.keyDown(steer, { key: 'ArrowDown' });
    const queue = within(menu).getByRole('menuitemradio', { name: 'Queue' });
    expect(document.activeElement).toBe(queue);
    fireEvent.keyDown(queue, { key: 'Escape' });
    expect(escape).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(pencil));

    fireEvent.click(pencil);
    menu = screen.getByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Queue' }));
    expect(store.get(settingsAtom).midTurnSend).toBe('queue');
    expect(pencil.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(rowClick).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', escape);
  }
});
