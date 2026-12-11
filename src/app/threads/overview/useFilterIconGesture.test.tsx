// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useFilterIconGesture } from './useFilterIconGesture';

const ATTRIBUTE = 'data-icon-gesture';

function Target({
  click,
  hidden,
  onClick,
  variant,
}: {
  click?: boolean;
  hidden?: boolean;
  onClick?: () => void;
  variant?: 'sort-asc' | 'sort-desc';
}) {
  const gesture = useFilterIconGesture({ click: click ?? true, variant: variant ?? '' });
  return (
    <button type="button" {...gesture(onClick)}>
      Filter
      <svg data-icon-motion="test" style={{ opacity: hidden ? 0 : 1 }}>
        <path />
        <path />
      </svg>
    </button>
  );
}

const button = () => screen.getByRole('button', { name: 'Filter' });
const cancel = (target: Element) =>
  fireEvent(target, new Event('animationcancel', { bubbles: true }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(['mouse', 'pen'])(
  'lets %s hover finish after exit and click without restarting',
  (pointerType) => {
    const onClick = vi.fn();
    render(<Target onClick={onClick} />);
    const trigger = button();
    fireEvent.pointerOver(trigger, { pointerType });
    expect(trigger.getAttribute(ATTRIBUTE)).toBe('');
    const mutations = new MutationObserver(() => {});
    mutations.observe(trigger, { attributes: true, attributeFilter: [ATTRIBUTE] });
    fireEvent.pointerOut(trigger, { pointerType });
    fireEvent.click(trigger);
    expect(trigger.getAttribute(ATTRIBUTE)).toBe('');
    expect(mutations.takeRecords()).toHaveLength(0);
    mutations.disconnect();
    expect(onClick).toHaveBeenCalledOnce();
    fireEvent.animationEnd(trigger.querySelector('path')!);
    expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
    fireEvent.click(trigger, { detail: 0 }); // Enter and Space activate native buttons through click.
    expect(trigger.hasAttribute(ATTRIBUTE)).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(2);
  }
);

it('captures the initial variant until the gesture finishes', () => {
  const onClick = vi.fn();
  const { rerender } = render(<Target variant="sort-desc" onClick={onClick} />);
  const trigger = button();
  fireEvent.pointerOver(trigger, { pointerType: 'mouse' });
  rerender(<Target variant="sort-asc" onClick={onClick} />);
  fireEvent.click(trigger);
  expect(onClick).toHaveBeenCalledOnce();
  expect(trigger.getAttribute(ATTRIBUTE)).toBe('sort-desc');
  fireEvent.animationEnd(trigger.querySelector('path')!);
  fireEvent.click(trigger);
  expect(trigger.getAttribute(ATTRIBUTE)).toBe('sort-asc');
});

it('ignores touch enter and focus but animates a tap until cancellation', () => {
  render(<Target />);
  const trigger = button();
  fireEvent.pointerOver(trigger, { pointerType: 'touch' });
  trigger.focus();
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
  fireEvent.click(trigger);
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(true);
  cancel(trigger.querySelector('path')!);
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
});

it.each([fireEvent.animationEnd, cancel])(
  'waits for all keyframes, ignoring transitions and finished keyframes',
  (finish) => {
    render(<Target />);
    const trigger = button();
    const paths = [...trigger.querySelectorAll('path')];
    const finished = { animationName: 'first', playState: 'finished' };
    const transition = { transitionProperty: 'transform', playState: 'running' };
    const getAnimations = vi
      .fn()
      .mockReturnValue([finished, transition, { animationName: 'last', playState: 'running' }]);
    Object.defineProperty(trigger, 'getAnimations', { value: getAnimations });
    fireEvent.click(trigger);
    finish(paths[0]!);
    expect(getAnimations).toHaveBeenCalledWith({ subtree: true });
    expect(trigger.hasAttribute(ATTRIBUTE)).toBe(true);
    getAnimations.mockReturnValue([finished, transition]);
    finish(paths[1]!);
    expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
  }
);

it('runs hover only when click motion is turned off', () => {
  const onClick = vi.fn();
  render(<Target click={false} onClick={onClick} />);
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
  expect(onClick).toHaveBeenCalledOnce();
  fireEvent.pointerOver(button(), { pointerType: 'mouse' });
  expect(button().hasAttribute(ATTRIBUTE)).toBe(true);
});

it('does not activate hidden glyphs or reduced motion and still delivers clicks', () => {
  const onClick = vi.fn();
  const { rerender } = render(<Target hidden onClick={onClick} />);
  fireEvent.pointerOver(button(), { pointerType: 'mouse' });
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
  rerender(<Target onClick={onClick} />);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
  }));
  fireEvent.pointerOver(button(), { pointerType: 'mouse' });
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
  expect(onClick).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(true);
});

it('clears a pending gesture if reduced motion suppresses its keyframes before they start', () => {
  const preference = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => preference);
  render(<Target />);
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(true);
  act(() => {
    preference.matches = true;
    preference.dispatchEvent(new Event('change'));
  });
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
});

it('clears a gesture whose action hides its icon before any keyframe is created', () => {
  let onFrame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    onFrame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  render(<Target />);
  Object.defineProperty(button(), 'getAnimations', { value: () => [] });
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(true);
  act(() => onFrame?.(0));
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
});
