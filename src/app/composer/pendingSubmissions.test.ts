// @vitest-environment jsdom
import { createStore } from 'jotai';
import { createClient, PendingEventOrdering, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { closeClient } from '../matrix/client/closeClient';
import {
  clearPendingSubmission,
  forgetPendingSubmissions,
  hasPendingSubmissions,
  publishPendingSubmission,
  type PendingSubmissionSnapshot,
} from './pendingSubmissions';

const userId = '@alice:example.org';
const roomId = '!room:example.org';
const failed: PendingSubmissionSnapshot = {
  submissionId: 'held',
  origin: 'room',
  roomId,
  composerContext: { roomId },
  mode: 'room',
  captionPreview: 'Caption waiting to retry',
  orderedFiles: [],
  phase: 'failed',
  firstSendStarted: false,
  canSendTextOnly: false,
};

const setup = () => {
  const store = createStore();
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId, {
    pendingEventOrdering: PendingEventOrdering.Detached,
  });
  mx.store.storeRoom(room);
  const owner = { onAccountExit: vi.fn() };
  onTestFinished(() => forgetPendingSubmissions(store));
  return { store, mx, room, owner };
};

const unloadIsPrevented = () => {
  const event = new Event('beforeunload', { cancelable: true });
  globalThis.dispatchEvent(event);
  return event.defaultPrevented;
};

afterEach(() => vi.restoreAllMocks());

it('warns for a failed submission without an upload or local echo until it is cleared', () => {
  const { store, mx, room, owner } = setup();
  const add = vi.spyOn(globalThis, 'addEventListener');
  const remove = vi.spyOn(globalThis, 'removeEventListener');
  expect(unloadIsPrevented()).toBe(false);
  publishPendingSubmission(store, mx, failed, owner);

  expect(mx.getCurrentUploads()).toHaveLength(0);
  expect(room.getPendingEvents()).toHaveLength(0);
  expect(unloadIsPrevented()).toBe(true);
  expect(add).toHaveBeenCalledExactlyOnceWith('beforeunload', expect.any(Function));

  clearPendingSubmission(mx, failed.submissionId, owner);
  clearPendingSubmission(mx, failed.submissionId, owner);
  expect(remove).toHaveBeenCalledExactlyOnceWith('beforeunload', add.mock.calls[0]?.[1]);
  expect(unloadIsPrevented()).toBe(false);
});

it('keeps one listener across clients until the last client with pending work closes', () => {
  const first = setup();
  const second = setup();
  const add = vi.spyOn(globalThis, 'addEventListener');
  const remove = vi.spyOn(globalThis, 'removeEventListener');
  const replacement = { onAccountExit: vi.fn() };
  publishPendingSubmission(first.store, first.mx, { ...failed, phase: 'uploading' }, first.owner);
  publishPendingSubmission(first.store, first.mx, failed, first.owner);
  publishPendingSubmission(first.store, first.mx, failed, replacement);
  publishPendingSubmission(second.store, second.mx, failed, second.owner);
  expect(add).toHaveBeenCalledExactlyOnceWith('beforeunload', expect.any(Function));

  closeClient(first.mx);
  expect(hasPendingSubmissions(first.mx)).toBe(false);
  expect(first.owner.onAccountExit).not.toHaveBeenCalled();
  expect(replacement.onAccountExit).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
  expect(unloadIsPrevented()).toBe(true);

  closeClient(second.mx);
  expect(hasPendingSubmissions(second.mx)).toBe(false);
  expect(second.owner.onAccountExit).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledExactlyOnceWith('beforeunload', add.mock.calls[0]?.[1]);
  expect(unloadIsPrevented()).toBe(false);

  publishPendingSubmission(second.store, second.mx, failed, second.owner);
  expect(add).toHaveBeenCalledOnce();
  expect(unloadIsPrevented()).toBe(false);
});

it('releases the guard when the account forgets its last submission', () => {
  const { store, mx, owner } = setup();
  publishPendingSubmission(store, mx, failed, owner);
  expect(unloadIsPrevented()).toBe(true);

  forgetPendingSubmissions(store);
  expect(hasPendingSubmissions(mx)).toBe(false);
  expect(owner.onAccountExit).toHaveBeenCalledOnce();
  expect(unloadIsPrevented()).toBe(false);
});
