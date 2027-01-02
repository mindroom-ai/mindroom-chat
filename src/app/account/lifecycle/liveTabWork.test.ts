// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveTabWouldLoseWork } from './liveTabWork';

const modal = (fields: string) => `<div role="dialog" aria-modal="true">${fields}</div>`;

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('dialog work at tab handoff', () => {
  it.each([
    '<input value="Room name">',
    '<input type="search" value="room">',
    '<textarea>Denial reason</textarea>',
    '<div contenteditable="plaintext-only">Unsent text</div>',
  ])('protects text in an open modal: %s', (field) => {
    document.body.innerHTML = modal(field);
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      {},
    ] as unknown as DOMRectList);
    expect(liveTabWouldLoseWork()).toBe(true);
  });

  it('protects text in a phone modal sheet without aria-modal', () => {
    document.body.innerHTML =
      '<div role="dialog" data-modal-sheet><textarea>Reason</textarea></div>';
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      {},
    ] as unknown as DOMRectList);
    expect(liveTabWouldLoseWork()).toBe(true);
  });

  it('does not hold a tab for empty, non-modal, hidden, or non-editable controls', () => {
    document.body.innerHTML = `
      <input value="Outside a dialog">
      <div role="dialog"><input value="A non-modal panel search"></div>
      <section aria-hidden="true">${modal('<input value="An inaccessible dialog">')}</section>
      <section hidden>${modal('<textarea>A hidden dialog</textarea>')}</section>
      <section style="visibility: hidden">${modal('<input value="Invisible text">')}</section>
      ${modal(`
        <input type="search" placeholder="Find anything">
        <input type="checkbox" checked><input type="radio" checked>
        <input type="hidden" value="hidden">
        <input readonly value="Read only"><textarea disabled>Disabled</textarea>
        <fieldset disabled><input value="Disabled by its fieldset"></fieldset>
        <div contenteditable="false">Read only</div>
        <div contenteditable><span data-slate-placeholder>Empty editor</span>\ufeff</div>
        <div role="dialog"><input value="A nested non-modal popover search"></div>
      `)}
    `;
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement
    ) {
      return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList;
    });
    expect(liveTabWouldLoseWork()).toBe(false);
  });
});
