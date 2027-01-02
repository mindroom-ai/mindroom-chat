// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { liveTabWouldLoseWork } from './liveTabWork';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('blocks handoff while a modal is visible, even without editable fields', () => {
  const modal = document.createElement('div');
  modal.setAttribute('aria-modal', 'true');
  document.body.append(modal);
  vi.spyOn(modal, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  expect(liveTabWouldLoseWork()).toBe(true);
  modal.remove();
  expect(liveTabWouldLoseWork()).toBe(false);
});

it('ignores closed or hidden modals and dialogs that are not modal', () => {
  document.body.innerHTML = `
    <dialog>Closed</dialog>
    <div role="dialog">Non-modal panel</div>
    <section hidden><div aria-modal="true">Hidden</div></section>
    <section inert><div data-modal-sheet>Parked sheet</div></section>
    <div aria-modal="true" style="visibility: hidden">Invisible</div>
    <div aria-modal="true" style="display: none">Not rendered</div>
  `;
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    return (this.style.display === 'none' ? [] : [{}]) as unknown as DOMRectList;
  });
  expect(liveTabWouldLoseWork()).toBe(false);
});
