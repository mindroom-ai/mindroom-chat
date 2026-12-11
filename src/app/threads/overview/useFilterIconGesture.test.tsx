// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Ref } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { LONGEST_PLAY_MS } from '../../ui/listMotion';
import { useFilterIconGesture } from './useFilterIconGesture';

const ATTRIBUTE = 'data-icon-gesture';

function Target({
  anchor,
  clickVariant,
  hidden,
  onClick,
  variant,
}: {
  anchor?: Ref<HTMLButtonElement>;
  clickVariant?: 'select';
  hidden?: boolean;
  onClick?: () => void;
  variant?: 'sort-asc' | 'sort-desc';
}) {
  const { bind } = useFilterIconGesture({ clickVariant, variant });
  return (
    <button type="button" {...bind(onClick, anchor)}>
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
  vi.restoreAllMocks();
  vi.useRealTimers();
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

it('plays the click variant without changing the hover variant', () => {
  const onClick = vi.fn();
  render(<Target clickVariant="select" onClick={onClick} />);
  const trigger = button();
  fireEvent.click(trigger);
  expect(trigger.getAttribute(ATTRIBUTE)).toBe('select');
  expect(onClick).toHaveBeenCalledOnce();
  fireEvent.animationEnd(trigger.querySelector('path')!);
  fireEvent.pointerOver(trigger, { pointerType: 'mouse' });
  expect(trigger.getAttribute(ATTRIBUTE)).toBe('');
});

it('does not activate hidden glyphs or reduced motion and still delivers clicks', () => {
  const onClick = vi.fn();
  const { rerender } = render(<Target hidden clickVariant="select" onClick={onClick} />);
  fireEvent.pointerOver(button(), { pointerType: 'mouse' });
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
  rerender(<Target onClick={onClick} />);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
  }));
  fireEvent.pointerOver(button(), { pointerType: 'mouse' });
  fireEvent.click(button());
  expect(button().hasAttribute(ATTRIBUTE)).toBe(false);
  expect(onClick).toHaveBeenCalledTimes(2);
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

it('keeps a merged ref attached until its anchor changes or the button unmounts', () => {
  const detached = vi.fn();
  const first = vi.fn(() => detached);
  const second = vi.fn(() => detached);
  const { rerender, unmount } = render(<Target anchor={first} />);
  const trigger = button();
  fireEvent.click(trigger);
  rerender(<Target anchor={first} variant="sort-asc" />);
  expect(first).toHaveBeenCalledExactlyOnceWith(trigger);
  expect(detached).not.toHaveBeenCalled();

  rerender(<Target anchor={second} />);
  expect(second).toHaveBeenCalledExactlyOnceWith(trigger);
  expect(detached).toHaveBeenCalledOnce();
  cancel(trigger.querySelector('path')!);
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
  unmount();
  expect(detached).toHaveBeenCalledTimes(2);
});

it('clears an active gesture when the page is hidden', () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  render(<Target />);
  const trigger = button();
  fireEvent.click(trigger);
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(true);
  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
});

it.each(['running', 'paused'])('bounds a missing end event for %s keyframes', (playState) => {
  vi.useFakeTimers();
  render(<Target />);
  const trigger = button();
  const keyframe = { animationName: 'gesture', playState };
  // A paused transition doesn't suspend the fallback.
  Object.defineProperty(trigger, 'getAnimations', {
    value: () => [keyframe, { transitionProperty: 'transform', playState: 'paused' }],
  });
  fireEvent.click(trigger);
  act(() => {
    vi.advanceTimersByTime(LONGEST_PLAY_MS - 1);
  });
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(true);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(playState === 'paused');
  keyframe.playState = 'finished';
  fireEvent.animationEnd(trigger.querySelector('path')!);
  expect(trigger.hasAttribute(ATTRIBUTE)).toBe(false);
});
