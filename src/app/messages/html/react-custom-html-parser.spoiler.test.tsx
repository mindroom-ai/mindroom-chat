// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import parse from 'html-react-parser';
import type { MatrixClient } from 'matrix-js-sdk';
import type { MouseEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LINKIFY_OPTS, getReactCustomHtmlParser } from './react-custom-html-parser';

vi.mock('../../rich-text/CustomHtml.css', () => ({
  Mention: () => 'Mention',
  Spoiler: ({ active }: { active?: boolean } = {}) => (active ? 'Spoiler revealed' : 'Spoiler'),
  Emoticon: () => 'Emoticon',
}));
vi.mock('../../rich-text/matrixMath.css', () => ({ MathInline: 'MathInline' }));
vi.mock('../../rich-text/Footnote.css', () => ({}));
vi.mock('../../rich-text/ScrollableTable.css', () => ({}));
vi.mock('./HtmlBlocks.css', () => ({}));
vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({}));

afterEach(cleanup);

const renderHtml = (html: string) => {
  const opts = getReactCustomHtmlParser({} as MatrixClient, undefined, {
    linkifyOpts: LINKIFY_OPTS,
  });
  const click = vi.fn((event: MouseEvent) => event.preventDefault());
  const keydown = vi.fn();
  const { container } = render(
    <div onClick={click} onKeyDown={keydown}>
      {parse(html, opts)}
    </div>
  );
  return { spoiler: container.querySelector<HTMLElement>('[data-mx-spoiler]')!, click, keydown };
};

describe('message spoilers', () => {
  it('reveals on the first click without following a link or bubbling', () => {
    const { spoiler, click } = renderHtml(
      '<span data-mx-spoiler><a href="https://secret.example">secret</a></span>'
    );
    const link = spoiler.querySelector('a')!;
    expect(spoiler.getAttribute('aria-pressed')).toBe('true');
    expect(fireEvent.click(link)).toBe(false);
    expect(click).not.toHaveBeenCalled();
    expect(spoiler.getAttribute('aria-pressed')).toBe('false');
    expect(spoiler.className).toBe('Spoiler revealed');
    // Once revealed, the next click reaches the surrounding message.
    fireEvent.click(link);
    expect(click).toHaveBeenCalledOnce();
  });

  it.each(['Enter', ' '])('reveals with %j and ignores other keys', (key) => {
    const { spoiler, keydown } = renderHtml('<span data-mx-spoiler="plot">twist</span>');
    expect(spoiler.getAttribute('aria-label')).toBe('plot');
    spoiler.focus();

    expect(fireEvent.keyDown(spoiler, { key: 'Tab' })).toBe(true);
    expect(keydown).toHaveBeenCalledOnce();
    expect(spoiler.getAttribute('aria-pressed')).toBe('true');

    expect(fireEvent.keyDown(spoiler, { key })).toBe(false);
    expect(keydown).toHaveBeenCalledOnce();
    expect(spoiler.getAttribute('aria-pressed')).toBe('false');
  });

  it('names a spoiler without a reason', () => {
    const { spoiler } = renderHtml('<span data-mx-spoiler>twist</span>');
    expect(spoiler.getAttribute('aria-label')).toBe('Spoiler');
  });
});
