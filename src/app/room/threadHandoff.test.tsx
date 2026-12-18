import { atom, createStore, Provider } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { claimPendingUpload } from '../composer/pendingUploadSend';
import {
  composerReplyDraftAtom,
  composerUploadItemsAtom,
  roomUploadAtomFamily,
  type TUploadItem,
} from '../composer/roomInputDrafts';
import { UploadStatus } from '../matrix/state/upload';
import { useAppThreadDraft, useRetainKeptThread } from './threadHandoff';

const roomId = '!paper:example.org';
const rootId = '$lantern';
const reply = { userId: '@author:example.org', eventId: '$note', body: 'A note' };

const attachment = (name: string): TUploadItem => {
  const file = new File(['Notes'], name, { type: 'text/plain' });
  return { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } };
};

it('keeps a draft through a slot move and releases only unclaimed uploads at final exit', async () => {
  const store = createStore();
  const reader = { roomId, rootId };
  const room = { roomId } as Room;
  const cancelUpload = vi.fn();
  const client = { cancelUpload } as unknown as MatrixClient;
  let view = '';
  function Reader() {
    view = useAppThreadDraft(client, room, rootId, true)!.view;
    return null;
  }
  function Kept() {
    useRetainKeptThread(client, reader);
    return null;
  }

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <Provider store={store}>
        <Reader key="main" />
      </Provider>
    );
  });
  const firstView = view;
  const uploads = composerUploadItemsAtom(roomId, firstView);
  const replyDraft = composerReplyDraftAtom(roomId, firstView);
  const otherReply = composerReplyDraftAtom(roomId, 'plugin');
  const inFlight = attachment('notes.txt');
  const claimed = attachment('sending.txt');
  const cancelCompression = vi.fn();
  const compressing: TUploadItem = {
    ...attachment('photo.png'),
    compression: { status: 'compressing', cancel: cancelCompression, progressAtom: atom(0) },
  };
  const promise = new Promise<never>(() => undefined);
  const claimedUpload = roomUploadAtomFamily(claimed.file);
  const notesUpload = roomUploadAtomFamily(inFlight.file);
  const photoUpload = roomUploadAtomFamily(compressing.file);
  store.set(notesUpload, { promise });
  store.set(claimedUpload, { promise: new Promise<never>(() => undefined) });
  store.set(uploads, { type: 'PUT', item: [inFlight, claimed, compressing] });
  store.set(replyDraft, reply);
  store.set(otherReply, reply);
  const pendingSend = claimPendingUpload(
    store,
    'send',
    client,
    { room, items: [claimed] },
    vi.fn()
  );

  try {
    await act(async () => {
      renderer.update(
        <Provider store={store}>
          <Reader key="side" />
          <Kept />
        </Provider>
      );
    });
    expect(view).toBe(firstView);
    expect(store.get(composerReplyDraftAtom(roomId, view))).toEqual(reply);
    expect(store.get(composerUploadItemsAtom(roomId, view))).toHaveLength(3);
    await act(async () =>
      renderer.update(
        <Provider store={store}>
          <Kept />
        </Provider>
      )
    );
    expect(composerUploadItemsAtom(roomId, firstView)).toBe(uploads);
    expect(cancelUpload).not.toHaveBeenCalled();
    expect(cancelCompression).not.toHaveBeenCalled();

    await act(async () => renderer.update(<Provider store={store} />));
    expect(store.get(composerReplyDraftAtom(roomId, firstView))).toBeUndefined();
    expect(store.get(composerUploadItemsAtom(roomId, firstView))).toEqual([]);
    expect(store.get(otherReply)).toEqual(reply);
    expect(cancelUpload).toHaveBeenCalledExactlyOnceWith(promise);
    expect(cancelCompression).toHaveBeenCalledTimes(1);
    expect(roomUploadAtomFamily(inFlight.file)).not.toBe(notesUpload);
    expect(roomUploadAtomFamily(compressing.file)).not.toBe(photoUpload);
    expect(roomUploadAtomFamily(claimed.file)).toBe(claimedUpload);
    expect(store.get(claimedUpload).status).toBe(UploadStatus.Loading);
  } finally {
    pendingSend?.finish();
    await act(async () => renderer.unmount());
  }
});
