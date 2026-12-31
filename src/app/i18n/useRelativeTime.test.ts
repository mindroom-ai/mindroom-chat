import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  daysToMs,
  formatCompactRelativeTime,
  formatRelativeTime,
  hoursToMs,
  minutesToMs,
  secondsToMs,
} from '../lib/time';
import { getRelativeTimeUpdateInterval, useRelativeTime } from './useRelativeTime';

const languageState = vi.hoisted(() => ({ value: 'en' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: languageState.value, resolvedLanguage: languageState.value },
  }),
}));

type HarnessProps = {
  ts: number | undefined;
  format?: 'relative' | 'compact';
  onRender?: (value: string) => void;
};

function Harness({ ts, format, onRender }: HarnessProps) {
  const value = useRelativeTime(ts, format);
  onRender?.(value);
  return null;
}

const advanceTime = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

describe('useRelativeTime', () => {
  let renderer: ReactTestRenderer | undefined;

  function render(element: React.ReactElement) {
    act(() => {
      if (renderer) renderer.update(element);
      else renderer = create(element);
    });
  }

  function unmount() {
    const root = renderer;
    if (!root) return;
    renderer = undefined;
    act(() => root.unmount());
  }

  function renderHarness(ts: number, format?: HarnessProps['format']) {
    const onRender = vi.fn<(value: string) => void>();
    render(React.createElement(Harness, { ts, format, onRender }));
    return onRender;
  }

  function renderCompactAfterLayoutShift(ts: number, advanceMs: number) {
    const onRender = vi.fn<(value: string) => void>();
    const setupTime = Date.now() + advanceMs;
    function Card() {
      React.useLayoutEffect(() => {
        vi.setSystemTime(setupTime);
      }, []);
      return React.createElement(Harness, { ts, format: 'compact', onRender });
    }
    render(React.createElement(Card));
    return onRender;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-23T12:00:00.000Z'));
    vi.stubGlobal('window', globalThis);
    languageState.value = 'en';
  });

  afterEach(() => {
    try {
      unmount();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('uses the expected intervals at the adaptive boundaries', () => {
    const now = Date.now();

    expect(getRelativeTimeUpdateInterval(now - secondsToMs(60) + 1, now)).toBe(secondsToMs(1));
    expect(getRelativeTimeUpdateInterval(now - secondsToMs(60), now)).toBe(secondsToMs(10));
    expect(getRelativeTimeUpdateInterval(now - hoursToMs(1) + 1, now)).toBe(secondsToMs(10));
    expect(getRelativeTimeUpdateInterval(now - hoursToMs(1), now)).toBe(minutesToMs(1));
    expect(getRelativeTimeUpdateInterval(now - daysToMs(1) + 1, now)).toBe(minutesToMs(1));
    expect(getRelativeTimeUpdateInterval(now - daysToMs(1), now)).toBe(minutesToMs(5));
  });

  it.each([
    [secondsToMs(60), secondsToMs(1), secondsToMs(10), '59s ago', '1m ago'],
    [hoursToMs(1), secondsToMs(10), minutesToMs(1), '59m ago', '1h ago'],
    [daysToMs(1), minutesToMs(1), minutesToMs(5), '23h ago', '1d ago'],
  ])('re-schedules at the %i ms age boundary', (boundary, before, after, oldLabel, newLabel) => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const onRender = renderHarness(Date.now() - boundary + secondsToMs(1));

    expect(onRender).toHaveBeenLastCalledWith(oldLabel);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), before);

    advanceTime(before);

    expect(onRender).toHaveBeenLastCalledWith(newLabel);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), after);
  });

  it('shares one interval across hooks in the same update cadence bucket', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    const now = Date.now();
    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Harness, { ts: now - secondsToMs(10) }),
        React.createElement(Harness, { ts: now - secondsToMs(20) })
      )
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), secondsToMs(1));

    unmount();

    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it('does not rerender cards on clock ticks when their displayed time is unchanged', () => {
    const onRender = renderHarness(Date.now() - minutesToMs(10));
    onRender.mockClear();
    for (let tick = 0; tick < 5; tick += 1) {
      advanceTime(secondsToMs(10));
    }
    expect(onRender).not.toHaveBeenCalled();
    advanceTime(secondsToMs(10));
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(onRender).toHaveBeenLastCalledWith('11m ago');
  });

  it('keeps the first compact render when time advances without changing its label or cadence', () => {
    const onRender = renderCompactAfterLayoutShift(Date.now() - minutesToMs(10), 5);

    expect(onRender.mock.calls).toEqual([['10m']]);
  });

  it('updates the shared cadence when an unrelated render sees a new age before the next tick', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const now = Date.now();
    const ts = now - secondsToMs(59);
    const onRender = renderHarness(ts);

    vi.setSystemTime(now + secondsToMs(1));
    render(React.createElement(Harness, { ts, onRender }));

    expect(onRender.mock.calls).toEqual([['59s ago'], ['1m ago']]);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), secondsToMs(10));
  });

  it('updates immediately when the timestamp changes without waiting for a clock tick', () => {
    const firstTs = Date.now() - minutesToMs(10);
    const nextTs = Date.now() - hoursToMs(2);
    const onRender = renderHarness(firstTs);
    expect(onRender).toHaveBeenLastCalledWith('10m ago');

    render(React.createElement(Harness, { ts: nextTs, onRender }));

    expect(onRender).toHaveBeenLastCalledWith('2h ago');
  });

  it('updates immediately when the application language changes', () => {
    const ts = Date.now() - minutesToMs(10);
    const onRender = renderHarness(ts);
    const english = onRender.mock.lastCall?.[0];

    languageState.value = 'de';
    render(React.createElement(Harness, { ts, onRender }));
    expect(onRender).toHaveBeenLastCalledWith(formatRelativeTime(ts, 'de'));
    expect(onRender.mock.lastCall?.[0]).not.toBe(english);
  });

  it('keeps the first compact countdown render and wakes exactly at one minute', () => {
    const onRender = renderCompactAfterLayoutShift(Date.now() - secondsToMs(59), 5);
    expect(onRender.mock.calls).toEqual([['now']]);

    advanceTime(994);
    expect(onRender.mock.calls).toEqual([['now']]);

    advanceTime(1);
    expect(onRender.mock.calls).toEqual([['now'], ['1m']]);
  });

  it('catches the compact minute boundary between render and effect setup', () => {
    const onRender = renderCompactAfterLayoutShift(Date.now() - secondsToMs(60) + 1, 1);

    expect(onRender.mock.calls).toEqual([['now'], ['1m']]);
  });

  it('catches up after Activity reconnects and needs no clock past a week in compact time', () => {
    const ts = Date.now() - daysToMs(7) + 1;
    const onRender = vi.fn<(value: string) => void>();
    const card = React.createElement(Harness, { ts, format: 'compact', onRender });
    const view = (mode: 'visible' | 'hidden') => {
      const props: React.ComponentProps<typeof React.Activity> = { mode, children: card };
      return React.createElement(React.Activity, props);
    };

    render(view('visible'));
    expect(onRender).toHaveBeenLastCalledWith('6d');
    render(view('hidden'));
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1);
    render(view('visible'));
    expect(onRender).toHaveBeenLastCalledWith(formatCompactRelativeTime(ts, 'en'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('avoids 1 s intervals for compact under 60 s and schedules no timer past 7 days', () => {
    const now = Date.now();
    expect(getRelativeTimeUpdateInterval(now - secondsToMs(10), now, 'compact')).toBe(
      secondsToMs(50)
    );
    expect(getRelativeTimeUpdateInterval(now - daysToMs(7), now, 'compact')).toBe(-1);

    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    renderHarness(now - secondsToMs(10), 'compact');
    expect(setIntervalSpy).not.toHaveBeenCalled();
    unmount();

    renderHarness(now - daysToMs(8), 'compact');
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
