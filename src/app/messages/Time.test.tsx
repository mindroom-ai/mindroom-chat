// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pt from '../i18n/locales/pt.json';
import { STREAM_IDLE_LIMIT_MS } from './replyTiming';
import { Time } from './Time';

const locale = vi.hoisted(() => ({ language: 'en' }));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return {
    useTranslation: () => ({
      t: (key: string, vars?: Record<string, unknown>) => {
        if (locale.language === 'pt' && key.startsWith('sharedUi.time.')) {
          const translations: Record<string, string> = pt.sharedUi.time;
          const value = translations[key.slice('sharedUi.time.'.length)];
          if (value) return value.replace('{{value1}}', String(vars?.value1));
        }
        return translateFromEn(key, vars);
      },
      i18n: locale,
    }),
  };
});
vi.mock('./Time.css', () => ({
  ReplyTime: 'ReplyTime',
  ReadingPlainTime: 'ReadingPlainTime',
  ReadingStamp: 'ReadingStamp',
  ReadingDate: 'ReadingDate',
  ReadingClock: 'ReadingClock',
  ReadingReplyTime: 'ReadingReplyTime',
  ReadingTimePart: 'ReadingTimePart',
  Fold: 'Fold',
  FoldText: 'FoldText',
  Live: 'Live',
  Dot: 'Dot',
}));

const at = (hour: number, minute: number, second = 0) =>
  new Date(2026, 2, 5, hour, minute, second).getTime();
const START = at(10, 4, 12);

const timeOf = (container: HTMLElement) => container.querySelector('time') as HTMLElement;
const folded = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-reply-time-fold]')].map((fold) => fold.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(12, 0));
});

afterEach(() => {
  cleanup();
  locale.language = 'en';
  vi.useRealTimers();
});

describe('Time', () => {
  it('shows only the start of a message without a known finish', () => {
    const { container } = render(<Time ts={START} hour24Clock />);
    const time = timeOf(container);
    expect(time.textContent).toBe('10:04');
    expect(time.title).toBe('5 Mar 2026 10:04:12');
    expect(time.tabIndex).toBe(-1);
    expect(folded(container)).toEqual([]);
  });

  it.each([
    [4, 'Yesterday'],
    [2, 'Monday, 2 March 2026'],
  ])('keeps the date and clock separate in a phone header (March %i)', (day, date) => {
    const ts = new Date(2026, 2, day, 10, 4).getTime();
    const { container } = render(
      <Time ts={ts} stacked hour24Clock dateFormatString="dddd, D MMMM YYYY" />
    );
    expect(timeOf(container).querySelector('.ReadingDate')?.textContent).toBe(`${date} `);
    expect(timeOf(container).querySelector('.ReadingClock')?.textContent).toBe('10:04');
  });

  it('uses the same localized punctuation for today and yesterday', () => {
    locale.language = 'pt';
    const { container, rerender } = render(<Time ts={START} showToday hour24Clock />);
    expect(timeOf(container).textContent).toBe('Hoje, 10:04');
    rerender(<Time ts={new Date(2026, 2, 4, 23, 40).getTime()} showToday hour24Clock />);
    expect(timeOf(container).textContent).toBe('Ontem, 23:40');
  });

  it('shows the duration after the start of a finished reply, with the rest folded', () => {
    const timing = { startTs: START, endTs: at(10, 11, 24), streaming: false };
    const { container } = render(<Time ts={START} timing={timing} hour24Clock />);
    const time = timeOf(container);
    expect(folded(container)).toEqual(['\u00a0–\u00a010:11', '\u00a012s']);
    expect(time.textContent).toBe('10:04\u00a0–\u00a010:11\u00a0·\u00a07m\u00a012s');
    expect(time.title).toBe(
      ['Started 5 Mar 2026 10:04:12', 'Finished 5 Mar 2026 10:11:24', 'Duration 7m\u00a012s'].join(
        '\n'
      )
    );
  });

  it('unfolds on a tap and folds again on the next tap or a press elsewhere', () => {
    const timing = { startTs: START, endTs: at(10, 11, 24), streaming: false };
    const { container } = render(<Time ts={START} timing={timing} hour24Clock />);
    const time = timeOf(container);
    // No Tab stop of its own: the keyboard unfolds it through the message row's focus.
    expect(time.hasAttribute('tabindex')).toBe(false);
    expect(time.hasAttribute('data-open')).toBe(false);
    fireEvent.click(time);
    expect(time.hasAttribute('data-open')).toBe(true);
    fireEvent.pointerDown(time);
    fireEvent.click(time);
    expect(time.hasAttribute('data-open')).toBe(false);
    fireEvent.click(time);
    fireEvent.pointerDown(document.body);
    expect(time.hasAttribute('data-open')).toBe(false);
  });

  it('keeps the focus where it was on a press, so a tap leaves the row as it was', () => {
    const timing = { startTs: START, endTs: at(10, 11, 24), streaming: false };
    const { container } = render(<Time ts={START} timing={timing} hour24Clock />);
    expect(fireEvent.mouseDown(timeOf(container))).toBe(false);
  });

  it("keeps its tap toggle beside a caller's click and press handlers", () => {
    const timing = { startTs: START, endTs: at(10, 11, 24), streaming: false };
    const onClick = vi.fn();
    const onMouseDown = vi.fn();
    const { container } = render(
      <Time ts={START} timing={timing} hour24Clock onClick={onClick} onMouseDown={onMouseDown} />
    );
    const time = timeOf(container);
    expect(fireEvent.mouseDown(time)).toBe(false);
    fireEvent.click(time);
    expect(onMouseDown).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(time.hasAttribute('data-open')).toBe(true);
  });

  it('leaves out the finish of a reply that ends in the minute it started', () => {
    const timing = { startTs: at(10, 2, 1), endTs: at(10, 2, 5), streaming: false };
    const { container } = render(<Time ts={at(10, 2, 1)} timing={timing} hour24Clock />);
    expect(timeOf(container).textContent).toBe('10:02\u00a0·\u00a04s');
    expect(folded(container)).toEqual([]);
  });

  it.each([false, true])('counts a streaming reply up every second (stacked=%s)', (stacked) => {
    vi.setSystemTime(START + 134_000);
    const timing = { startTs: START, streaming: true, revisionTs: START + 60_000 };
    const { container } = render(<Time ts={START} timing={timing} stacked={stacked} hour24Clock />);
    const time = timeOf(container);
    expect(container.querySelector('[data-reply-time-live]')).not.toBeNull();
    const separator = stacked ? ' ' : '\u00a0·\u00a0';
    expect(time.textContent).toBe(`10:04\u00a0–\u00a0now${separator}2m\u00a014s`);
    expect(time.title).toContain('Still streaming');
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(time.textContent).toBe(`10:04\u00a0–\u00a0now${separator}2m\u00a015s`);
    expect(time.title).toContain('Duration 2m\u00a015s');
  });

  it('turns a streaming reply back to its plain time once its newest revision goes stale', () => {
    vi.setSystemTime(START + STREAM_IDLE_LIMIT_MS);
    const timing = { startTs: START, streaming: true, revisionTs: START };
    const { container } = render(<Time ts={START} timing={timing} hour24Clock />);
    const time = timeOf(container);
    expect(container.querySelector('[data-reply-time-live]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(container.querySelector('[data-reply-time-live]')).toBeNull();
    expect(time.textContent).toBe('10:04');
    expect(time.title).toBe('5 Mar 2026 10:04:12');
  });

  it('shows only the rest form in compact rows, which never unfold', () => {
    const timing = { startTs: START, endTs: at(10, 11, 24), streaming: false };
    const { container } = render(<Time ts={START} timing={timing} compact hour24Clock />);
    const time = timeOf(container);
    expect(time.textContent).toBe('10:04\u00a0·\u00a07m');
    expect(folded(container)).toEqual([]);
    expect(time.title).toContain('Finished 5 Mar 2026 10:11:24');
    fireEvent.click(time);
    expect(time.hasAttribute('data-open')).toBe(false);
  });

  it('keeps the dot and the live short duration of a streaming compact row', () => {
    vi.setSystemTime(START + 134_000);
    const timing = { startTs: START, streaming: true, revisionTs: START };
    const { container } = render(<Time ts={START} timing={timing} compact hour24Clock />);
    expect(container.querySelector('[data-reply-time-live]')).not.toBeNull();
    expect(timeOf(container).textContent).toBe('10:04\u00a0·\u00a02m');
  });
});
