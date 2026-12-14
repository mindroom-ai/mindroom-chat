// @vitest-environment jsdom
import { mockAdapter, removeAdapter, setAdapter } from '@vanilla-extract/css/adapter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { headerInset } from './RoomOverlay.css';
import {
  HEADER_OUT_OF_PADDING,
  readTopInset,
  readVisibleTopInset,
  THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE,
  THREAD_HEADER_ATTRIBUTE,
  THREAD_HEADER_SCROLLER_ATTRIBUTE,
  THREAD_HEADER_SELECTION_DRAG_ATTRIBUTE,
} from './threadHeaderInset';

vi.unmock('./RoomOverlay.css');

const focusRule = `[${THREAD_HEADER_SCROLLER_ATTRIBUTE}]:has([${THREAD_HEADER_ATTRIBUTE}]:focus-within)`;

/**
 * A thread's scroller as ThreadTimelineHeader leaves it: padding for a 54 px room header and an
 * 88 px banner, and the banner's height on the scroller's parent. `applyRule` supplies the
 * computed styles a browser sees while focus inside the banner overrides the padding.
 */
const mountThread = () => {
  const column = document.createElement('div');
  column.style.setProperty('--room-thread-header-height', '88px');
  const scroller = document.createElement('div');
  scroller.setAttribute(THREAD_HEADER_SCROLLER_ATTRIBUTE, '');
  scroller.style.scrollPaddingTop = '142px';
  const header = document.createElement('div');
  header.setAttribute(THREAD_HEADER_ATTRIBUTE, '');
  const title = document.createElement('input');
  const options = document.createElement('button');
  header.append(title, options);
  scroller.append(header);
  column.append(scroller);
  document.body.append(column);
  const applyRule = () => {
    scroller.style.scrollPaddingTop = '54px';
    scroller.style.setProperty(HEADER_OUT_OF_PADDING, '1');
  };
  return { scroller, title, options, applyRule };
};

describe('readTopInset', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('is the scroll padding while the rule does not apply', () => {
    const { scroller } = mountThread();
    expect(readTopInset(scroller)).toBe(142);
  });

  it('retains both reader insets while native selection trims the scroll padding', () => {
    const { scroller, applyRule } = mountThread();
    scroller.setAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE, '32');
    scroller.setAttribute(THREAD_HEADER_SELECTION_DRAG_ATTRIBUTE, '');
    scroller.style.scrollPaddingTop = '110px';
    expect(readTopInset(scroller)).toBe(142);
    expect(readVisibleTopInset(scroller)).toBe(110);

    // The focus rule takes precedence; its adjustment already includes the gap.
    applyRule();
    expect(readTopInset(scroller)).toBe(142);
    expect(readVisibleTopInset(scroller)).toBe(110);
  });

  it('overrides the inline padding and sets the reader flag in the same focus rule', async () => {
    const appendCss = vi.fn<typeof mockAdapter.appendCss>();
    setAdapter({ ...mockAdapter, appendCss });
    try {
      await import('../../threads/ThreadTimelineHeader.css');
    } finally {
      removeAdapter();
    }
    expect(appendCss.mock.calls.map(([css]) => css)).toContainEqual({
      type: 'global',
      selector: focusRule,
      rule: {
        scrollPaddingTop: `${headerInset} !important`,
        vars: { [HEADER_OUT_OF_PADDING]: '1' },
      },
    });
  });

  it.each(['title', 'options'] as const)(
    'preserves both reader insets while the %s control is focused',
    (control) => {
      const { scroller, applyRule, [control]: target } = mountThread();
      scroller.setAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE, '32');
      expect(scroller.matches(focusRule)).toBe(false);
      expect(readVisibleTopInset(scroller)).toBe(110);
      target.focus();
      expect(scroller.matches(focusRule)).toBe(true);
      applyRule();
      expect(readTopInset(scroller)).toBe(142);
      expect(readVisibleTopInset(scroller)).toBe(110);
    }
  );

  it('adds nothing for a focused title where the browser cannot apply the rule', () => {
    // Without :has(), the padding keeps the banner and the flag stays unset.
    const { scroller, title } = mountThread();
    title.focus();
    expect(document.activeElement).toBe(title);
    expect(readTopInset(scroller)).toBe(142);
  });

  it('reads any other scroller by its padding alone', () => {
    const scroller = document.createElement('div');
    scroller.style.scrollPaddingTop = '30px';
    document.body.append(scroller);
    expect(readTopInset(scroller)).toBe(30);
    scroller.style.scrollPaddingTop = '';
    expect(readTopInset(scroller)).toBe(0);
  });
});
