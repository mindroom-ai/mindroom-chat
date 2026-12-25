// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { createStore } from 'jotai';
import { Editable, Slate } from 'slate-react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoomInputProps } from '../../composer/RoomInput';
import { claimAttachmentBatch } from '../../composer/roomInputAttachmentAccess';
import { pendingUploadSendsAtom, type PendingUploadSend } from '../../composer/pendingUploadSend';
import { PaneCollapsedContext, PassivePeekContext } from '../../lib/hooks/usePaneCollapsed';
import { hasShortcutHandler, runShortcut } from '../../shortcuts/useShortcut';
import { cleanupDock, draftKey, makeDock } from './test-utils/allThreadsComposerDock';
import { makeFakeRoom } from './test-utils/fakeRoom';

const roomId = '!room';
const room = makeFakeRoom(roomId, 'Workshop');
const pending: PendingUploadSend = {
  room,
  batch: claimAttachmentBatch(createStore(), []),
  expectedCount: 0,
  cancellable: true,
  active: () => true,
  admit: () => true,
  cancel: vi.fn(),
  finish: vi.fn(),
};

// Keep the real Slate focus behavior and let a test open the real pending-submission pane.
vi.mock('../../composer/RoomInput', () => ({
  RoomInput: ({ editor, pendingThread, top }: RoomInputProps) => (
    <Slate editor={editor} initialValue={[{ type: 'paragraph', children: [{ text: '' }] }]}>
      {top}
      <Editable aria-label="Message" />
      <button type="button" onClick={() => pendingThread?.select(pending)}>
        Show pending submission
      </button>
    </Slate>
  ),
}));

afterEach(cleanupDock);

const messageEditor = () => screen.getByRole('textbox', { name: 'Message' });
const pressLetter = (target: Element) => fireEvent.keyDown(target, { key: 'a', code: 'KeyA' });
const pressEscape = () =>
  runShortcut('focusComposer', new KeyboardEvent('keydown', { key: 'Escape' }));

const expectComposerDisabled = (focused: HTMLElement = document.body) => {
  expect(hasShortcutHandler('focusComposer')).toBe(false);
  pressLetter(focused);
  expect(pressEscape()).toBe(false);
  expect(document.activeElement).toBe(focused);
};

it.each([
  ['letter', { key: 'a', code: 'KeyA' }],
  ['digit', { key: '2', code: 'Digit2' }],
  ['Cmd+V', { key: 'v', code: 'KeyV', metaKey: true }],
  ['Ctrl+V', { key: 'v', code: 'KeyV', ctrlKey: true }],
  ['Shift+Cmd+V', { key: 'V', code: 'KeyV', metaKey: true, shiftKey: true }],
  ['Shift+Ctrl+V', { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }],
])('focuses the composer for %s when focus is free', (_name, key) => {
  render(makeDock().dock([roomId]));
  fireEvent.keyDown(document.body, key);
  expect(document.activeElement).toBe(messageEditor());
});

it('focuses the composer on Escape', () => {
  render(makeDock().dock([roomId]));
  expect(pressEscape()).toBe(true);
  expect(document.activeElement).toBe(messageEditor());
});

it('leaves typing in the focused search input', () => {
  render(
    <>
      {makeDock().dock([roomId])}
      <input type="search" aria-label="Search threads" />
    </>
  );
  const search = screen.getByRole('searchbox');
  search.focus();
  pressLetter(search);
  expect(document.activeElement).toBe(search);
});

it.each([{ role: 'dialog' }, { role: 'menu' }, { role: 'listbox' }, { 'data-keeps-typing': '' }])(
  'leaves typing and Escape inside a region with %j',
  (region) => {
    render(
      <>
        {makeDock().dock([roomId])}
        <div {...region}>
          <button type="button">Region control</button>
        </div>
      </>
    );
    const control = screen.getByRole('button', { name: 'Region control' });
    control.focus();
    pressLetter(control);
    expect(pressEscape()).toBe(false);
    expect(document.activeElement).toBe(control);
  }
);

it('leaves a cancelled keydown alone', () => {
  render(makeDock().dock([roomId]));
  const control = screen.getByRole('button', { name: `Post to ${roomId}` });
  control.focus();
  control.addEventListener('keydown', (event) => event.preventDefault());
  pressLetter(control);
  expect(document.activeElement).toBe(control);
});

it.each(['empty', 'read-only'])('unregisters the shortcut when the scope becomes %s', (scope) => {
  const { dock } = makeDock();
  const view = render(dock([roomId]));
  expect(hasShortcutHandler('focusComposer')).toBe(true);
  view.rerender(
    scope === 'empty'
      ? dock([])
      : dock([roomId], [roomId], makeFakeRoom(roomId, 'Workshop', { canSend: false }))
  );
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  expectComposerDisabled();
});

it.each([
  ['passive', PassivePeekContext],
  ['collapsed', PaneCollapsedContext],
])('unregisters the shortcut when the pane becomes %s', (_name, PausedContext) => {
  const { dock } = makeDock();
  const view = render(<PausedContext value={false}>{dock([roomId])}</PausedContext>);
  expect(hasShortcutHandler('focusComposer')).toBe(true);
  view.rerender(<PausedContext value>{dock([roomId])}</PausedContext>);
  expectComposerDisabled();
});

it('leaves control with the pending-submission pane until it is dismissed', () => {
  const store = createStore();
  store.set(pendingUploadSendsAtom, new Map([[draftKey, pending]]));
  render(makeDock(store).dock([roomId], [roomId], room));
  expect(hasShortcutHandler('focusComposer')).toBe(true);
  expect(screen.queryByRole('button', { name: /^Post to / })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show pending submission' }));
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  const back = screen.getByRole('button', { name: 'Back' });
  back.focus();
  expectComposerDisabled(back);
  fireEvent.click(back);
  expect(pressEscape()).toBe(true);
  expect(document.activeElement).toBe(messageEditor());
});
