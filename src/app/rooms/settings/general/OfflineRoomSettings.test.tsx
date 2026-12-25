// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OfflineRoomController,
  OfflineRoomSnapshot,
} from '../../../event-store/engine/roomOffline';
import type { SyncEngine } from '../../../event-store/engine/types';
import { SyncEngineProvider } from '../../../event-store/engine/engineContext';
import { OfflineRoomSettings } from './OfflineRoomSettings';

const baseSnapshot = (): OfflineRoomSnapshot => ({
  status: 'ready',
  loaded: true,
  opened: true,
  storageAvailable: true,
  historyExhausted: true,
  historyComplete: true,
  hasGap: false,
  undecryptedEvents: 0,
  unresolvedRelations: 0,
  savedEvents: 0,
  bytes: 0,
  saved: 0,
  missing: 0,
  missingEssential: 0,
  pinned: false,
  downloading: false,
});

const createOfflineFixture = (initial: OfflineRoomSnapshot) => {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const controller: OfflineRoomController = {
    readStorageStatus: vi.fn(),
    getSnapshot: vi.fn(() => snapshot),
    isHistoryDownloadActive: vi.fn(() => false),
    subscribe: vi.fn((_roomId, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    download: vi.fn(),
    verifyHistory: vi.fn(),
    cancel: vi.fn(),
    setPinned: vi.fn(() => Promise.resolve()),
    clear: vi.fn(() => Promise.resolve()),
  };
  const engine = { offline: controller } as SyncEngine;
  const { container } = render(
    <SyncEngineProvider engine={engine}>
      <OfflineRoomSettings roomId="!room:example.test" />
    </SyncEngineProvider>
  );
  return {
    controller,
    container,
    publish: (next: OfflineRoomSnapshot) => {
      snapshot = next;
      act(() => listeners.forEach((listener) => listener()));
    },
  };
};

const button = (name: string) => screen.getByRole('button', { name });

describe('OfflineRoomSettings', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(),
    ] as unknown as DOMRectList);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('reports partial history, unreadable content, and combined attachment coverage honestly', () => {
    const { container } = createOfflineFixture({
      ...baseSnapshot(),
      historyExhausted: false,
      historyComplete: false,
      hasGap: true,
      undecryptedEvents: 1,
      unresolvedRelations: 2,
      savedEvents: 37,
      bytes: 1_234_000,
      saved: 4,
      missing: 5,
      missingEssential: 2,
    });

    const text = container.textContent;
    expect(text).toContain('Some earlier history has not been saved.');
    expect(text).toContain('Some history is currently inaccessible.');
    expect(text).toContain('Encrypted events waiting for keys: 1');
    expect(text).toContain('Unresolved edits or replies: 2');
    expect(text).toContain('Missing essential message bodies: 2');
    expect(text).toContain('Attachments: 4 saved, 5 missing.');
    expect(text).toContain('Saved history entries: 37');
    expect(text).toContain('Attachment storage used: 1.2 MB');
  });

  it('sends download, include-all, cancel, and pin intents to the room controller', () => {
    const { controller, publish } = createOfflineFixture(baseSnapshot());

    fireEvent.click(screen.getByRole('switch', { name: 'Include all media' }));
    fireEvent.click(button('Download entire room'));
    expect(controller.download).toHaveBeenCalledWith('!room:example.test', {
      includeAllMedia: true,
    });

    publish({ ...baseSnapshot(), downloading: true, status: 'saving' });
    fireEvent.click(button('Cancel download'));
    expect(controller.cancel).toHaveBeenCalledWith('!room:example.test');

    fireEvent.click(screen.getByRole('switch', { name: 'Keep offline' }));
    expect(controller.setPinned).toHaveBeenCalledWith('!room:example.test', true);
  });

  it.each([
    ['space', true, 'Saving is paused because protected content fills the storage budget.'],
    ['read-only', true, 'Storage failed. Reopen the app to resume saving.'],
    ['offline', true, 'Saving is paused while the device is offline.'],
    ['limited', false, 'Automatic saving is paused on this connection.'],
  ] as const)(
    'describes the %s pause without promising complete storage',
    (status, downloading, message) => {
      const { container } = createOfflineFixture({ ...baseSnapshot(), status, downloading });

      expect(container.textContent).toContain(message);
    }
  );

  it('requires confirmation, supports cancellation, and locks dismissal while clearing', async () => {
    const { controller } = createOfflineFixture({
      ...baseSnapshot(),
      bytes: 42_000,
      saved: 2,
    });
    const open = button('Clear downloaded content');
    fireEvent.click(open);
    const opened = screen.getByRole('alertdialog', { name: 'Clear downloaded content?' });
    expect(within(opened).getAllByRole('button')).toEqual([
      button('Clear content'),
      button('Cancel'),
    ]);
    expect(controller.clear).not.toHaveBeenCalled();

    fireEvent.click(button('Cancel'));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    let finishClear: () => void = () => undefined;
    vi.mocked(controller.clear).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishClear = resolve;
        })
    );
    fireEvent.click(open);
    fireEvent.click(button('Clear content'));
    const dialog = screen.getByRole('alertdialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    for (const action of within(dialog).getAllByRole('button')) {
      expect(action).toHaveProperty('disabled', true);
    }
    expect(controller.clear).toHaveBeenCalledExactlyOnceWith('!room:example.test');

    await act(async () => finishClear());
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('keeps the confirmation open and reports a rejected clear', async () => {
    const { controller } = createOfflineFixture(baseSnapshot());
    vi.mocked(controller.clear).mockRejectedValueOnce(new Error('failed'));

    fireEvent.click(button('Clear downloaded content'));
    await act(async () => {
      fireEvent.click(button('Clear content'));
    });

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'Downloaded content could not be cleared.'
    );
  });

  it('reports pin failures without changing the controller snapshot', async () => {
    const { controller } = createOfflineFixture(baseSnapshot());
    vi.mocked(controller.setPinned).mockRejectedValueOnce(new Error('failed'));
    const keepOffline = screen.getByRole('switch', { name: 'Keep offline' });

    await act(async () => {
      fireEvent.click(keepOffline);
    });

    expect(screen.getByText('Keep offline could not be updated.')).toBeTruthy();
    expect(keepOffline.getAttribute('aria-checked')).toBe('false');
  });
});
