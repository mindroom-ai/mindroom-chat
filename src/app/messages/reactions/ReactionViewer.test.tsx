// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { RelationsEvent, type Relations } from 'matrix-js-sdk/lib/models/relations';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { DialogOpenerContext } from '../../ui/ModalLayer';
import { ReactionsDialog } from './ReactionViewer';

const MAYA = '@maya:example.org';
const SAMIR = '@samir:example.org';
const KEY = '🎉\u202E';
const room = {} as Room;

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => ({}) }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../../matrix/room', () => ({
  getMemberDisplayName: (_room: Room, id: string) => (id === MAYA ? 'Maya Chen' : 'Samir Patel'),
  getMemberAvatarMxc: () => undefined,
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: ComponentProps<'div'>) => children,
}));
vi.mock('../../ui/glass/GlassPrimitives', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ui/glass/GlassPrimitives')>();
  return {
    ...actual,
    Modal: (props: ComponentProps<typeof actual.Modal<'div'>>) => (
      <actual.Modal {...props} data-flex-height={props.flexHeight} />
    ),
  };
});

const reaction = (sender: string, ts: number) =>
  ({ getSender: () => sender, getTs: () => ts, isRedacted: () => false }) as MatrixEvent;

class ReactionRelations extends EventEmitter {
  groups: [string, Set<MatrixEvent>][] = [
    [KEY, new Set([reaction(SAMIR, 2), reaction(SAMIR, 3)])],
    ['👍', new Set([reaction(MAYA, 1)])],
  ];

  getSortedAnnotationsByKey() {
    return this.groups;
  }
}

const dialog = () => screen.getByRole('dialog', { name: 'Reactions' });
const panel = () => within(dialog()).getByRole('tabpanel');

afterEach(cleanup);
beforeEach(() => {
  // jsdom has no scrolling layout.
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

it('starts with the first-used reaction, switches pills, and lists each sender once', () => {
  const relations = new ReactionRelations() as unknown as Relations;
  render(<ReactionsDialog open room={room} relations={relations} onDismiss={vi.fn()} />);

  expect(dialog().closest('[data-modal-layer]')).not.toBeNull();
  expect(dialog().dataset.flexHeight).toBe('true');
  expect(within(dialog()).getByRole('heading').textContent).toBe('Reactions');
  const tabs = within(dialog()).getByRole('tablist');
  const [first, second] = within(tabs).getAllByRole('tab');
  expect(first?.textContent).toBe('👍1');
  expect(within(panel()).getByText('Maya Chen')).toBeTruthy();

  fireEvent.keyDown(within(tabs).getByRole('tab', { selected: true }), { key: 'ArrowRight' });
  expect(second?.getAttribute('aria-selected')).toBe('true');
  expect(second?.textContent).toBe('🎉<U+202E>2');
  expect(within(panel()).getAllByText('Samir Patel')).toHaveLength(1);
  expect(within(panel()).getByText(SAMIR).getAttribute('dir')).toBe('auto');
});

it('preselects the opening pill on a phone and restores the opener on close', () => {
  const relations = new ReactionRelations();
  const restore = vi.fn();
  const hideOpener = vi.fn(() => restore);
  const onDismiss = vi.fn();
  const view = (open: boolean, initialKey: string) => (
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <DialogOpenerContext value={hideOpener}>
        <ReactionsDialog
          open={open}
          initialKey={initialKey}
          room={room}
          relations={relations as unknown as Relations}
          onDismiss={onDismiss}
        />
      </DialogOpenerContext>
    </ScreenSizeProvider>
  );
  const { rerender } = render(view(true, KEY));
  expect(dialog().closest('[data-modal-layer]')).toBeNull();
  expect(dialog().querySelector('[data-flex-height="true"]')).not.toBeNull();
  expect(hideOpener).toHaveBeenCalledOnce();
  expect(within(panel()).getByText('Samir Patel')).toBeTruthy();

  fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
  expect(onDismiss).toHaveBeenCalledOnce();
  rerender(view(false, KEY));
  expect(restore).toHaveBeenCalledOnce();
  rerender(view(true, '👍'));
  expect(within(panel()).getByText('Maya Chen')).toBeTruthy();

  // Sync removes the selected reaction; the remaining tab becomes selected and shows its sender.
  relations.groups.pop();
  act(() => {
    relations.emit(RelationsEvent.Remove);
  });
  expect(within(panel()).getByText('Samir Patel')).toBeTruthy();
});
