// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { ClientEvent, MatrixEvent, Method } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { SAVED_MESSAGES_EVENT } from './savedMessages';
import { getSavedMessagesStore, useIsMessageSaved } from './useSavedMessages';

const a = { room_id: '!a:example.org', event_id: '$a' };
const b = { room_id: '!b:example.org', event_id: '$b' };
const fromOtherDevice = { ...a, event_id: '$remote', saved_at: 1 };
const wire = (items: unknown[], version = 1) => ({ version, items });

function setup() {
  const { mx } = makeUiRoom();
  const read = vi.spyOn(mx.http, 'authedRequest');
  const put = vi.spyOn(mx, 'setAccountDataRaw').mockResolvedValue({});
  const store = getSavedMessagesStore(mx);
  const sync = (content: ReturnType<typeof wire>) => {
    const event = new MatrixEvent({ type: SAVED_MESSAGES_EVENT, content });
    mx.store.storeAccountDataEvents([event]);
    mx.emit(ClientEvent.AccountData, event);
  };
  return { mx, read, put, store, sync };
}

afterEach(cleanup);

describe('saved message client store', () => {
  it('queues fresh GET/PUT deltas and merges another device’s saves between operations', async () => {
    const { store, read, put } = setup();
    let finish!: (result: Record<string, never>) => void;
    put.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    read.mockRejectedValueOnce({ errcode: 'M_NOT_FOUND' });
    const first = store.mutate(a);
    const second = store.mutate(b);
    expect(store.has('$a')).toBe(true);
    expect(store.has('$b')).toBe(true);
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(read).toHaveBeenCalledExactlyOnceWith(
      Method.Get,
      '/user/%40alice%3Aexample.org/account_data/io.mindroom.saved_messages'
    );
    expect(put).toHaveBeenCalledWith(
      SAVED_MESSAGES_EVENT,
      wire([{ ...a, saved_at: expect.any(Number) }])
    );
    read.mockResolvedValueOnce(
      wire([...store.getSnapshot().items.filter((item) => item.event_id === '$a'), fromOtherDevice])
    );
    finish({});
    await Promise.all([first, second]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenLastCalledWith(SAVED_MESSAGES_EVENT, {
      version: 1,
      items: expect.arrayContaining([
        { ...a, saved_at: expect.any(Number) },
        { ...b, saved_at: expect.any(Number) },
        fromOtherDevice,
      ]),
    });
    expect(store.has('$remote')).toBe(true);
  });

  it('does not overwrite account data synced from another device while a PUT is pending', async () => {
    const { store, read, put, sync } = setup();
    let finish!: (result: Record<string, never>) => void;
    put.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    read.mockResolvedValueOnce(wire([]));
    const unsubscribe = store.subscribe(() => {});
    try {
      const saving = store.mutate(a);
      await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
      const synced = [...store.getSnapshot().items, fromOtherDevice];
      sync(wire(synced));
      expect(store.has('$remote')).toBe(true);
      finish({});
      await saving;
      expect(store.getSnapshot().items).toEqual(synced);
      expect(store.isPending('$a')).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('retries a GET superseded by another device’s sync before building the PUT', async () => {
    const { store, read, put, sync } = setup();
    let finish!: (result: unknown) => void;
    read
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        })
      )
      .mockResolvedValueOnce(wire([fromOtherDevice]));
    const unsubscribe = store.subscribe(() => {});
    try {
      const saving = store.mutate(a);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      sync(wire([fromOtherDevice]));
      finish(wire([]));
      await saving;
      expect(read).toHaveBeenCalledTimes(2);
      expect(put).toHaveBeenCalledExactlyOnceWith(
        SAVED_MESSAGES_EVENT,
        wire([{ ...a, saved_at: expect.any(Number) }, fromOtherDevice])
      );
      expect(store.has('$remote')).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('rolls back a failed PUT, preserves the fresh snapshot, and refuses an unknown version', async () => {
    const { store, read, put } = setup();
    read
      .mockResolvedValueOnce(wire([fromOtherDevice]))
      .mockResolvedValueOnce(wire([fromOtherDevice], 2));
    put.mockRejectedValueOnce(new Error('offline'));
    const first = store.mutate(a);
    expect(store.has('$a')).toBe(true);
    await expect(first).rejects.toThrow('offline');
    expect(store.has('$a')).toBe(false);
    expect(store.has('$remote')).toBe(true);
    await expect(store.mutate(b)).rejects.toMatchObject({ code: 'unsupportedVersion' });
    expect(store.getSnapshot()).toEqual({ items: [fromOtherDevice], unsupportedVersion: true });
    await expect(store.mutate(fromOtherDevice)).rejects.toMatchObject({
      code: 'unsupportedVersion',
    });
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('listens only while subscribed and changes only the subscribed event selector', () => {
    const { mx, sync } = setup();
    const other = setup();
    const renderRow = vi.fn();
    const initialCount = mx.listenerCount(ClientEvent.AccountData);
    function Row({ id }: { id: string }) {
      const saved = useIsMessageSaved(id);
      renderRow(id);
      return <span>{`${id}:${saved}`}</span>;
    }
    const { unmount } = render(
      <MatrixClientProvider value={mx}>
        <Row id="$a" />
        <Row id="$b" />
      </MatrixClientProvider>
    );
    expect(mx.listenerCount(ClientEvent.AccountData)).toBe(initialCount + 1);
    renderRow.mockClear();
    act(() => sync(wire([{ ...a, saved_at: 1 }])));
    expect(screen.getByText('$a:true')).toBeTruthy();
    expect(renderRow.mock.calls).toEqual([['$a']]);
    expect(other.store.has('$a')).toBe(false);
    unmount();
    expect(mx.listenerCount(ClientEvent.AccountData)).toBe(initialCount);
  });
});
