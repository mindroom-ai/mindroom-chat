// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { LONG_TEXT_PREVIEW_ATTRIBUTE } from '../messages/content/renderableLongText';
import { hasThreadOpeningPreviewInView } from './timelineOpeningGeometry';

it('blocks a visible preview until its body commits, not previews already read or offscreen', () => {
  const scroller = document.createElement('div');
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
  const preview = (id: string, top: number) => {
    const row = document.createElement('div');
    row.dataset.messageId = id;
    const body = document.createElement('div');
    body.setAttribute(LONG_TEXT_PREVIEW_ATTRIBUTE, '');
    row.append(body);
    scroller.append(row);
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 400, 40));
    return body;
  };
  const indices = new Map([
    ['$read', 0],
    ['$unread', 1],
    ['$below', 2],
  ]);
  const previous = preview('$read', 60);
  const current = preview('$unread', 120);
  preview('$below', 320);
  const blocked = () => hasThreadOpeningPreviewInView(scroller, indices, (index) => index === 0);
  expect(blocked()).toBe(true);
  current.removeAttribute(LONG_TEXT_PREVIEW_ATTRIBUTE);
  expect(blocked()).toBe(false);
  indices.delete('$read');
  expect(blocked()).toBe(true);
  previous.remove();
  expect(blocked()).toBe(false);
});
