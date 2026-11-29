// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompactSectionHeader } from './CompactSectionHeader';
import type { CompactThreadSectionId } from './compactThreadSections';
import { useWorkflowBucketMotion } from './WorkflowBucketChrome';
import { pingPop } from './WorkflowBucketChrome.css';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'bn' }, t: (key: string) => key }),
}));

const scope = '!room|group|filter';
const props = (count: number, countsSettled = true, scopeKey = scope) => ({
  scopeKey,
  counts: new Map<CompactThreadSectionId, number>([['needsYou', count], ['working', count]]),
  countsSettled,
});
const silent = { gesturing: false, pinging: false, prevCount: undefined };

beforeEach(() => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible'));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const setup = (initialProps = props(0)) => {
  const { rerender, result } = renderHook(useWorkflowBucketMotion, { initialProps });
  return {
    rerender,
    result,
    needsYou: () => result.current.buckets.get('needsYou'),
    working: () => result.current.buckets.get('working'),
  };
};

describe('useWorkflowBucketMotion', () => {
  it('takes initial counts without animating', () => {
    const { needsYou } = setup(props(8));
    expect(needsYou()).toMatchObject({ ...silent, count: 8, rollTurn: 0, gestureTurn: 0, pingTurn: 0 });
  });

  it('takes pagination and the first settled counts silently, including after live changes', () => {
    const { needsYou, rerender } = setup(props(0, false));
    rerender(props(4, false));
    expect(needsYou()).toMatchObject({ ...silent, count: 4 });
    rerender(props(6));
    expect(needsYou()).toMatchObject({ ...silent, count: 6 });
    rerender(props(7));
    expect(needsYou()).toMatchObject({ prevCount: 6, gesturing: true, pinging: true });
    rerender(props(10, false));
    expect(needsYou()).toMatchObject({ ...silent, count: 10 });
  });

  it.each(['!another|group|filter', '!room|columns|filter', '!room|group|another'])(
    'resets the baseline when switching to %s',
    (nextScope) => {
      const { needsYou, rerender } = setup();
      rerender(props(1));
      expect(needsYou()?.pinging).toBe(true);
      rerender(props(13, true, nextScope));
      expect(needsYou()).toMatchObject({ ...silent, count: 13, rollTurn: 0 });
      rerender(props(14, true, nextScope));
      expect(needsYou()).toMatchObject({ count: 14, prevCount: 13, pinging: true });
    }
  );

  it('rolls and gestures from zero on growth, pinging only Needs you', () => {
    const { needsYou, working, rerender } = setup();
    rerender(props(1));
    expect(needsYou()).toMatchObject({
      count: 1, prevCount: 0, rollTurn: 1, gesturing: true, gestureTurn: 1, pinging: true, pingTurn: 1,
    });
    expect(working()).toMatchObject({ count: 1, prevCount: 0, gesturing: true, pinging: false });
  });

  it('rolls down without an icon gesture or ping and does not replay unchanged counts', () => {
    const { needsYou, result, rerender } = setup(props(3));
    rerender(props(2));
    expect(needsYou()).toMatchObject({ ...silent, prevCount: 3, rollTurn: 1, count: 2 });
    act(() => result.current.clearRoll('needsYou', 1));
    rerender(props(2));
    expect(needsYou()).toMatchObject({ ...silent, rollTurn: 1, count: 2 });
  });

  it('ignores animation completions for earlier turns', () => {
    const { needsYou, rerender, result } = setup();
    rerender(props(1));
    rerender(props(2));
    act(() => {
      result.current.clearGesture('needsYou', 1);
      result.current.clearPing('needsYou', 1);
    });
    expect(needsYou()).toMatchObject({ prevCount: 1, gesturing: true, pinging: true });
    act(() => {
      result.current.clearGesture('needsYou');
      result.current.clearPing('needsYou');
    });
    rerender(props(2));
    expect(needsYou()).toMatchObject({ gesturing: false, pinging: false, gestureTurn: 2, pingTurn: 2 });
  });

  it('updates without motion when reduced motion is preferred', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { needsYou, rerender } = setup();
    rerender(props(1));
    expect(needsYou()).toMatchObject({ ...silent, count: 1, rollTurn: 0 });
    rerender(props(0));
    expect(needsYou()).toMatchObject({ ...silent, count: 0, rollTurn: 0 });
  });
});

function Header({ count }: { count: number }) {
  const motion = useWorkflowBucketMotion(props(count));
  return <CompactSectionHeader id="needsYou" count={count} closed={false} onToggle={() => {}} motion={motion} />;
}

const animationEnd = (target: Element, name: string) => {
  const event = new Event('animationend', { bubbles: true });
  Object.defineProperty(event, 'animationName', { value: name });
  fireEvent(target, event);
};

it('renders one accessible localized count, and clears gesture, roll and ping independently', () => {
  const { container, rerender } = render(<Header count={0} />);
  rerender(<Header count={1} />);
  const button = screen.getByRole('button', { name: 'thread.workflow.needsYou · ১' });
  const count = button.querySelector('[data-roll="up"]')!;
  const departing = count.querySelector('[aria-hidden="true"]')!;
  expect(departing.textContent).toBe('০');
  expect(count.querySelector(':not([aria-hidden])')?.textContent).toBe('১');
  const glyph = button.querySelector('[data-gesture] svg')!;
  fireEvent.animationEnd(glyph);
  expect(button.querySelector('[data-gesture]')).toBeNull();
  fireEvent.animationEnd(departing);
  expect(count.getAttribute('data-roll')).toBeNull();
  const ping = container.querySelector('[data-workflow-ping]')!;
  animationEnd(ping, 'pulse');
  expect(ping.isConnected).toBe(true);
  animationEnd(ping, pingPop);
  expect(ping.isConnected).toBe(false);
});
