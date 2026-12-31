import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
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
  onRender: (value: string) => void;
};

function Harness({ ts, format, onRender }: HarnessProps) {
  const value = useRelativeTime(ts, format);
  onRender(value);
  return null;
}

const renderHookHarness = (
  ts: number | undefined
): {
  getSnapshot: () => string;
  renderer: ReactTestRenderer;
} => {
  let latestValue = '';
  let renderer: ReactTestRenderer | undefined;

  act(() => {
    renderer = create(
      React.createElement(Harness, {
        ts,
        onRender: (value) => {
          latestValue = value;
        },
      })
    );
  });

  return {
    getSnapshot: () => latestValue,
    renderer: renderer as ReactTestRenderer,
  };
};

describe('useRelativeTime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-23T12:00:00.000Z'));
    vi.stubGlobal('window', globalThis);
    languageState.value = 'en';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  it('re-schedules from 1 second to 10 seconds after crossing the 60 second boundary', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const ts = Date.now() - secondsToMs(59);

    const { getSnapshot, renderer } = renderHookHarness(ts);

    expect(getSnapshot()).toBe('59s ago');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), secondsToMs(1));

    act(() => {
      vi.advanceTimersByTime(secondsToMs(1));
    });

    expect(getSnapshot()).toBe('1m ago');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), secondsToMs(10));

    act(() => {
      renderer.unmount();
    });
  });

  it('re-schedules from 10 seconds to 1 minute after crossing the 1 hour boundary', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const ts = Date.now() - hoursToMs(1) + secondsToMs(1);

    const { getSnapshot, renderer } = renderHookHarness(ts);

    expect(getSnapshot()).toBe('59m ago');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), secondsToMs(10));

    act(() => {
      vi.advanceTimersByTime(secondsToMs(10));
    });

    expect(getSnapshot()).toBe('1h ago');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), minutesToMs(1));

    act(() => {
      renderer.unmount();
    });
  });

  it('re-schedules from 1 minute to 5 minutes after crossing the 1 day boundary', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const ts = Date.now() - daysToMs(1) + secondsToMs(1);

    const { getSnapshot, renderer } = renderHookHarness(ts);

    expect(getSnapshot()).toBe('23h ago');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), minutesToMs(1));

    act(() => {
      vi.advanceTimersByTime(minutesToMs(1));
    });

    expect(getSnapshot()).toBe('1d ago');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), minutesToMs(5));

    act(() => {
      renderer.unmount();
    });
  });

  it('shares one interval across hooks in the same update cadence bucket', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    let renderer: ReactTestRenderer | undefined;

    act(() => {
      renderer = create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Harness, {
            ts: Date.now() - secondsToMs(10),
            onRender: () => undefined,
          }),
          React.createElement(Harness, {
            ts: Date.now() - secondsToMs(20),
            onRender: () => undefined,
          })
        )
      );
    });

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), secondsToMs(1));

    act(() => {
      renderer?.unmount();
    });

    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it('does not rerender cards on clock ticks when their displayed time is unchanged', () => {
    const onRender = vi.fn();
    let renderer: ReactTestRenderer;
    act(() => {
      renderer = create(
        React.createElement(Harness, { ts: Date.now() - minutesToMs(10), onRender })
      );
    });
    onRender.mockClear();
    for (let tick = 0; tick < 5; tick += 1) {
      act(() => {
        vi.advanceTimersByTime(secondsToMs(10));
      });
    }
    expect(onRender).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(secondsToMs(10));
    });
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(onRender).toHaveBeenLastCalledWith('11m ago');
    act(() => renderer!.unmount());
  });

  it('keeps the first compact render when time advances without changing its label or cadence', () => {
    const now = Date.now();
    const onRender = vi.fn();
    function Card() {
      React.useLayoutEffect(() => {
        vi.setSystemTime(now + 5);
      }, []);
      return React.createElement(Harness, {
        ts: now - minutesToMs(10),
        format: 'compact',
        onRender,
      });
    }

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(React.createElement(Card));
    });

    expect(onRender.mock.calls).toEqual([['10m']]);
    act(() => renderer.unmount());
  });

  it('updates the shared cadence when an unrelated render sees a new age before the next tick', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const now = Date.now();
    const ts = now - secondsToMs(59);
    const onRender = vi.fn();
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(React.createElement(Harness, { ts, onRender }));
    });

    vi.setSystemTime(now + secondsToMs(1));
    act(() => {
      renderer.update(React.createElement(Harness, { ts, onRender }));
    });

    expect(onRender.mock.calls).toEqual([['59s ago'], ['1m ago']]);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), secondsToMs(10));
    act(() => renderer.unmount());
  });

  it('updates immediately when the timestamp changes without waiting for a clock tick', () => {
    const onRender = vi.fn();
    let renderer!: ReactTestRenderer;
    const firstTs = Date.now() - minutesToMs(10);
    const nextTs = Date.now() - hoursToMs(2);
    act(() => {
      renderer = create(React.createElement(Harness, { ts: firstTs, onRender }));
    });
    expect(onRender).toHaveBeenLastCalledWith('10m ago');

    act(() => {
      renderer.update(React.createElement(Harness, { ts: nextTs, onRender }));
    });
    expect(onRender).toHaveBeenLastCalledWith('2h ago');
    act(() => renderer.unmount());
  });

  it('updates immediately when the application language changes', () => {
    const onRender = vi.fn();
    const ts = Date.now() - minutesToMs(10);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(React.createElement(Harness, { ts, onRender }));
    });
    const english = onRender.mock.lastCall?.[0];

    languageState.value = 'de';
    act(() => {
      renderer.update(React.createElement(Harness, { ts, onRender }));
    });
    expect(onRender).toHaveBeenLastCalledWith(formatRelativeTime(ts, 'de'));
    expect(onRender.mock.lastCall?.[0]).not.toBe(english);
    act(() => renderer.unmount());
  });

  it('keeps the first compact countdown render and wakes exactly at one minute', () => {
    const onRender = vi.fn();
    const now = Date.now();
    const ts = now - secondsToMs(59);
    function Card() {
      React.useLayoutEffect(() => {
        vi.setSystemTime(now + 5);
      }, []);
      return React.createElement(Harness, { ts, format: 'compact', onRender });
    }

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(React.createElement(Card));
    });
    expect(onRender.mock.calls).toEqual([['now']]);

    act(() => {
      vi.advanceTimersByTime(994);
    });
    expect(onRender.mock.calls).toEqual([['now']]);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onRender.mock.calls).toEqual([['now'], ['1m']]);
    act(() => renderer.unmount());
  });

  it('catches the compact minute boundary between render and effect setup', () => {
    const now = Date.now();
    const onRender = vi.fn();
    const ts = now - secondsToMs(60) + 1;
    function Card() {
      React.useLayoutEffect(() => {
        vi.setSystemTime(now + 1);
      }, []);
      return React.createElement(Harness, { ts, format: 'compact', onRender });
    }

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(React.createElement(Card));
    });
    expect(onRender.mock.calls).toEqual([['now'], ['1m']]);
    act(() => renderer.unmount());
  });

  it('catches up after Activity reconnects and needs no clock past a week in compact time', () => {
    const ts = Date.now() - daysToMs(7) + 1;
    const onRender = vi.fn();
    const card = React.createElement(Harness, { ts, format: 'compact', onRender });
    const view = (mode: 'visible' | 'hidden') =>
      React.createElement(React.Activity, { mode }, card);

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(view('visible'));
    });
    expect(onRender).toHaveBeenLastCalledWith('6d');
    act(() => renderer.update(view('hidden')));
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1);
    act(() => renderer.update(view('visible')));
    expect(onRender).toHaveBeenLastCalledWith(formatCompactRelativeTime(ts, 'en'));
    expect(vi.getTimerCount()).toBe(0);
    act(() => renderer.unmount());
  });

  it('avoids 1 s intervals for compact under 60 s and schedules no timer past 7 days', () => {
    const now = Date.now();
    expect(getRelativeTimeUpdateInterval(now - secondsToMs(10), now, 'compact')).toBe(
      secondsToMs(50)
    );
    expect(getRelativeTimeUpdateInterval(now - daysToMs(7), now, 'compact')).toBe(-1);

    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          ts: now - secondsToMs(10),
          format: 'compact',
          onRender: () => undefined,
        })
      );
    });
    expect(setIntervalSpy).not.toHaveBeenCalled();
    act(() => renderer.unmount());

    act(() => {
      renderer = create(
        React.createElement(Harness, {
          ts: now - daysToMs(8),
          format: 'compact',
          onRender: () => undefined,
        })
      );
    });
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    act(() => renderer.unmount());
  });
});
