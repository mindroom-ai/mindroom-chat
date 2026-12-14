import { createElement, type ComponentProps } from 'react';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomTriggersDialog } from './RoomTriggersDialog';
import type { RoomTrigger } from './roomTriggersApi';

export const ROOM_ID = '!design:example.org';
export const NOW = Date.now();

const mx = {
  getUserId: () => '@alice:example.org',
  on: vi.fn(),
  removeListener: vi.fn(),
  getRoom: () => ({
    roomId: ROOM_ID,
    name: 'Design',
    getMember: () => null,
    loadMembersIfNeeded: async () => true,
  }),
} as unknown as MatrixClient;

export const makeTrigger = (overrides: Partial<RoomTrigger> = {}): RoomTrigger => ({
  triggerId: 'tr_watch',
  kind: 'room_message',
  relation: 'target',
  description: 'Design triage',
  prompt: 'Summarize new issues in the `design` channel for @alice.',
  agent: null,
  silent: false,
  once: false,
  draftOnly: false,
  reopenOnFire: false,
  sourceId: null,
  scriptCheck: null,
  targetRoomId: ROOM_ID,
  targetThreadId: '$triage-thread',
  threadMode: 'thread',
  enabled: true,
  disabledReason: null,
  pausedReason: null,
  expiresAt: null,
  lastFiredAt: NOW - 5 * 60_000,
  ownerUserId: '@alice:example.org',
  canManage: true,
  ...overrides,
});

export const renderDialog = (
  initialProps: Partial<ComponentProps<typeof RoomTriggersDialog>> = {}
) => {
  const defaults: ComponentProps<typeof RoomTriggersDialog> = {
    roomId: ROOM_ID,
    triggers: [makeTrigger()],
    onClose: vi.fn(),
    onOpenThread: vi.fn(),
    onToggleTrigger: vi.fn(async () => undefined),
    onDeleteTrigger: vi.fn(async () => undefined),
    ...initialProps,
  };
  const tree = (props: ComponentProps<typeof RoomTriggersDialog>) =>
    createElement(
      MatrixClientProvider,
      { value: mx },
      createElement(MemoryRouter, null, createElement(RoomTriggersDialog, props))
    );
  const view = render(tree(defaults));
  const rerenderDialog = (next: Partial<ComponentProps<typeof RoomTriggersDialog>>) =>
    view.rerender(tree({ ...defaults, ...next }));
  return { ...view, ...defaults, rerenderDialog };
};

export const button = (name: string) => screen.getByRole('button', { name });
export const disclosure = (title: string) =>
  within(screen.getByRole('heading', { name: new RegExp(`^${title}`) })).getByRole('button');

export const stubScrollIntoView = (scrollIntoView: Element['scrollIntoView']) => {
  const prev = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    value: scrollIntoView,
    configurable: true,
  });
  return () => {
    if (prev) Object.defineProperty(Element.prototype, 'scrollIntoView', prev);
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  };
};
