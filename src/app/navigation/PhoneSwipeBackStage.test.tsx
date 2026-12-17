// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneSwipeBackStage } from './PhoneSwipeBackStage';
import { dragBack, finishBack, liftFinger, mockSwipeWidth } from './__tests__/swipeTouch';

const menu = (
  <nav>
    <div role="listbox" aria-label="Search results" />
  </nav>
);
const stage = (onBack: () => void, key?: string, enabled = true) => (
  <div role="dialog" aria-label="Settings">
    <PhoneSwipeBackStage
      enabled={enabled}
      activeKey={key}
      under={menu}
      detail={key === undefined ? undefined : <button>{key}</button>}
      onBack={onBack}
    />
  </div>
);
const preview = () => document.querySelector<HTMLElement>('[aria-hidden=true][data-swiping]');
const expectCleared = (layer: HTMLElement) => {
  expect(layer.style.translate).toBe('');
  expect(layer.hasAttribute('data-swiping')).toBe(false);
  expect(layer.hasAttribute('data-swipe-shadow')).toBe(false);
};

describe('PhoneSwipeBackStage', () => {
  beforeEach(() => {
    mockSwipeWidth();
  });
  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute('dir');
    vi.restoreAllMocks();
  });

  it.each(['ltr', 'rtl'])('tracks a %s drag, reveals an inert menu, and commits', async (dir) => {
    document.documentElement.dir = dir;
    const back = vi.fn();
    const { rerender } = render(stage(back, 'Detail'));
    back.mockImplementation(() => rerender(stage(back)));
    const target = screen.getByRole('button', { name: 'Detail' });
    const layer = target.parentElement!;
    const sign = dir === 'ltr' ? 1 : -1;
    const start = sign === 1 ? 10 : window.innerWidth - 10;

    dragBack(target, start, start + sign * 190);
    const under = preview()!;
    expect(under.inert).toBe(true);
    expect(under.querySelector('[role=listbox]')).not.toBeNull();
    expect(layer.hasAttribute('data-swiping')).toBe(true);
    expect(layer.hasAttribute('data-swipe-shadow')).toBe(true);
    expect(parseFloat(layer.style.translate)).toBe(180 * sign);
    expect(parseFloat(under.style.translate)).toBeCloseTo(-54 * sign);

    liftFinger(target);
    await finishBack();
    expect(back).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('navigation')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Detail' })).toBeNull();
    expect(preview()).toBeNull();
    expectCleared(layer);
    expectCleared(under);
  });

  it.each([false, true])(
    'cleans up without committing a short or cancelled drag (cancel=%s)',
    async (cancelled) => {
      const back = vi.fn();
      render(stage(back, 'Detail'));
      const target = screen.getByRole('button');
      dragBack(target, 10, cancelled ? 200 : 80);
      expect(preview()).not.toBeNull();
      liftFinger(target, cancelled);
      await finishBack();
      expect(back).not.toHaveBeenCalled();
      expect(preview()).toBeNull();
      expectCleared(target.parentElement!);
    }
  );

  it('does not commit again if the active page changes during settle', async () => {
    const back = vi.fn();
    const { rerender } = render(stage(back, 'Detail'));
    const target = screen.getByRole('button');
    dragBack(target);
    liftFinger(target);
    expect(target.parentElement!.style.transition).toContain('translate');
    rerender(stage(back, 'Different page'));
    await finishBack();
    expect(back).not.toHaveBeenCalled();
    expect(preview()).toBeNull();
    expectCleared(screen.getByRole('button', { name: 'Different page' }).parentElement!);
  });

  it('clears the preview and styles when disabled or closed during a drag', () => {
    const back = vi.fn();
    const { rerender } = render(stage(back, 'Detail'));
    const target = screen.getByRole('button');
    dragBack(target);
    const under = preview()!;
    rerender(stage(back, 'Detail', false));
    expect(preview()).toBeNull();
    expectCleared(under);
    expectCleared(target.parentElement!);
    rerender(stage(back, 'Detail'));
    expect(preview()).toBeNull();
    dragBack(target);
    rerender(stage(back));
    expect(screen.getByRole('navigation')).toBeTruthy();
    expect(preview()).toBeNull();
    expect(back).not.toHaveBeenCalled();
  });

  it.each(['menu', 'dialog'])('does not swipe beneath an open %s', async (role) => {
    const back = vi.fn();
    render(
      <>
        {stage(back, 'Detail')}
        <div role={role} />
      </>
    );
    const target = screen.getByRole('button');
    dragBack(target);
    expect(preview()).toBeNull();
    liftFinger(target);
    await finishBack();
    expect(back).not.toHaveBeenCalled();
  });
});
