import { Capacitor } from '@capacitor/core';
import { claimAttachmentBatch } from '../composer/roomInputAttachmentAccess';
import { EventEmitter } from 'node:events';
import { Provider, atom, createStore } from 'jotai';
import {
  EventStatus,
  MatrixEvent,
  RoomEvent,
  type MatrixClient,
  type Room,
  type UploadResponse,
} from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { claimPendingUpload } from '../composer/pendingUploadSend';
import {
  appThreadDraftsAtom,
  composerReplyDraftAtom,
  composersHoldUnsavedWork,
  composerUploadItemsAtom,
  forgetComposerStateOfSession,
  getRoomInputDraftKey,
  roomIdToUploadItemsAtomFamily,
  type TUploadItem,
} from '../composer/roomInputDrafts';
import { composerOfferAtom } from '../composer/uploadDraftOffers';
import { roomUploadAtomFamily } from '../composer/roomInputAttachmentState';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { UploadStatus } from '../matrix/state/upload';
import { composerStateKey } from '../navigation/conversationView';
import { saveThreadReadingPlace, useAppThreadDraft, useRetainKeptThread } from './threadHandoff';

const userId = '@guest:example.org';
const roomId = '!orchard:example.org';
const otherRoomId = '!workshop:example.org';
const localId = `~${roomId}:123`;
const rootId = '$confirmed';
const exactReply = { userId, eventId: '$non-root', body: 'An exact reply' };
const makeClient = () => ({ getUserId: () => userId, cancelUpload: vi.fn() });
const makeRoom = (id: string) => Object.assign(new EventEmitter(), { roomId: id });
const makeItem = (file: File): TUploadItem => ({
  file,
  originalFile: file,
  encInfo: undefined,
  metadata: { markedAsSpoiler: false },
});

const harnesses: Array<() => void> = [];
afterEach(async () => {
  await act(async () => harnesses.splice(0).forEach((cleanup) => cleanup()));
  vi.restoreAllMocks();
});

const setup = () => {
  const mx = makeClient();
  const client = mx as unknown as MatrixClient;
  const source = makeRoom(roomId);
  const room = source as unknown as Room;
  const other = makeRoom(otherRoomId) as unknown as Room;
  const store = createStore();
  const views: Array<ReturnType<typeof useAppThreadDraft>> = [];
  const View = ({
    slot,
    root,
    inRoom,
    using,
    restore,
  }: {
    slot: number;
    root: string;
    inRoom: Room;
    using: MatrixClient;
    restore: boolean;
  }) => {
    views[slot] = useAppThreadDraft(using, inRoom, root, true, { restoreReadingPlace: restore });
    return null;
  };
  const Frame = ({
    roots,
    keep,
    inRoom,
    using,
    restore,
  }: {
    roots: string[];
    keep?: string;
    inRoom: Room;
    using: MatrixClient;
    restore: boolean;
  }) => {
    useRetainKeptThread(using, keep ? { roomId: inRoom.roomId, rootId: keep } : undefined);
    return roots.map((root, slot) => (
      <View key={slot} slot={slot} root={root} inRoom={inRoom} using={using} restore={restore} />
    ));
  };
  let renderer: ReactTestRenderer | undefined;
  const show = (roots: string[], keep?: string, inRoom = room, using = client, restore = false) =>
    act(async () => {
      const tree = (
        <Provider store={store}>
          <Frame roots={roots} keep={keep} inRoom={inRoom} using={using} restore={restore} />
        </Provider>
      );
      if (renderer) renderer.update(tree);
      else renderer = create(tree);
    });
  harnesses.push(() => {
    renderer?.unmount();
    forgetComposerStateOfSession(store);
  });
  return { store, client, mx, room, other, source, views, show };
};

it.each([
  { state: 'scrolled up', place: { eventId: '$sample-marker', offset: -8 } },
  { state: 'at Latest', place: undefined },
])('restores a reading and open turn groups only on swipe return ($state)', async ({ place }) => {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  const { client, room, other, views, show, store } = setup();
  const openTurnEventIds = new Set(['$update1', '$update2']);
  const activityDisclosureKeys = ['disclosure:thread-activity:workflows:$update2'];
  await show([rootId]);
  views[0]!.reading!.place = place;
  views[0]!.reading!.openTurnEventIds = openTurnEventIds;
  views[0]!.reading!.activityDisclosureKeys = activityDisclosureKeys;
  await show([]);
  expect(store.get(appThreadDraftsAtom).size).toBe(0);
  await show([rootId], undefined, other, client, true);
  expect(views[0]?.reading?.place).toBeUndefined();
  expect(views[0]?.reading?.recalledTurnEventIds).toBeUndefined();
  expect(views[0]?.reading?.recalledActivityDisclosureKeys).toBeUndefined();
  await show([rootId], undefined, room, client, true);
  expect(views[0]?.reading?.place).toEqual(place);
  expect(views[0]?.reading?.recalledTurnEventIds).toEqual(openTurnEventIds);
  expect(views[0]?.reading?.recalledActivityDisclosureKeys).toEqual(activityDisclosureKeys);
  views[0]!.reading!.openTurnEventIds = openTurnEventIds;
  views[0]!.reading!.activityDisclosureKeys = activityDisclosureKeys;
  await show([]);
  await show([rootId]);
  expect(views[0]?.reading?.place).toBeUndefined();
  expect(views[0]?.reading?.recalledTurnEventIds).toBeUndefined();
  expect(views[0]?.reading?.recalledActivityDisclosureKeys).toBeUndefined();
});

it('does not remount an unsent draft when a recalled reading place is consumed', async () => {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  const { store, client, room, views, show } = setup();
  await show([rootId]);
  const [draft] = store.get(appThreadDraftsAtom).values();
  const mount = vi.spyOn(draft!, 'mount');
  store.set(composerReplyDraftAtom(roomId, draft!.view), exactReply);
  const place = { eventId: exactReply.eventId, offset: -8 };
  views[0]!.reading!.place = place;
  await show([]);
  await show([rootId], undefined, room, client, true);
  expect(views[0]?.reading?.place).toEqual(place);
  await show([rootId], undefined, room, client, true);
  expect(mount).toHaveBeenCalledOnce();
});

it('hands reading and draft state across a swap and kept side, then expires only reading on exit', async () => {
  const { store, client, views, show, other } = setup();
  await show([rootId, '$side']);
  const draft = views[0]!;
  const capture = vi.fn();
  draft.reading!.capture = capture;
  const files = composerUploadItemsAtom(roomId, draft.view);
  const reply = composerReplyDraftAtom(roomId, draft.view);
  const item = makeItem(new File(['notes'], 'notes.txt'));
  store.set(files, { type: 'PUT', item });
  store.set(reply, exactReply);
  const plugin = composerReplyDraftAtom(roomId, 'plugin');
  store.set(plugin, { ...exactReply, eventId: '$plugin-reply' });

  await show(['$side', rootId]);
  expect(views[1]).toEqual(draft);
  await show(['$side'], rootId);
  saveThreadReadingPlace(client, store, { roomId, rootId });
  expect(capture).toHaveBeenCalledOnce();
  await show([rootId], rootId);
  expect(views[0]!.reading).toBe(draft.reading);

  await show([rootId], undefined, other);
  expect(store.get(composerUploadItemsAtom(otherRoomId, views[0]!.view))).toEqual([]);
  expect(store.get(composerReplyDraftAtom(otherRoomId, views[0]!.view))).toBeUndefined();
  expect(store.get(composerOfferAtom([userId, roomId, rootId], [], () => undefined))).toBe('busy');
  await show([rootId]);
  expect(views[0]!.reading).not.toBe(draft.reading);
  expect(views[0]!.view).toBe(draft.view);
  expect(store.get(files)).toEqual([item]);
  expect(store.get(reply)).toBe(exactReply);
  expect(store.get(plugin)?.eventId).toBe('$plugin-reply');
});

it.each([true, false])('follows a pending root with only a file, mounted: %s', async (mounted) => {
  const { store, source, views, show } = setup();
  await show([localId]);
  const local = views[0]!;
  const file = makeItem(new File(['notes'], 'notes.txt'));
  store.set(composerUploadItemsAtom(roomId, local.view), { type: 'PUT', item: file });
  if (!mounted) await show([]);
  source.emit(RoomEvent.LocalEchoUpdated, new MatrixEvent({ event_id: rootId }), source, localId);
  expect(store.get(appThreadDraftsAtom).has(JSON.stringify([roomId, localId]))).toBe(false);
  expect(store.get(composerOfferAtom([userId, roomId, rootId], [], () => undefined))).toBe('busy');
  await show([rootId]);
  expect(views[0]!.view).toBe(local.view);
  expect(store.get(composerUploadItemsAtom(roomId, views[0]!.view))).toEqual([file]);
});

it('disposes a cancelled local root even while its draft is offscreen', async () => {
  const { store, source, client, room, views, show } = setup();
  await show([localId]);
  const { view } = views[0]!;
  const files = composerUploadItemsAtom(roomId, view);
  const reply = composerReplyDraftAtom(roomId, view);
  store.set(files, { type: 'PUT', item: makeItem(new File(['notes'], 'notes.txt')) });
  store.set(reply, exactReply);
  await show([]);
  const cancelled = new MatrixEvent({ event_id: localId });
  cancelled.setStatus(EventStatus.CANCELLED);
  source.emit(RoomEvent.LocalEchoUpdated, cancelled, room, localId);
  expect(store.get(appThreadDraftsAtom).size).toBe(0);
  expect(store.get(files)).toEqual([]);
  expect(store.get(reply)).toBeUndefined();
  expect(source.listenerCount(RoomEvent.LocalEchoUpdated)).toBe(0);
  expect(client.cancelUpload).not.toHaveBeenCalled();
});

it('keeps only work, not the large file or a series of empty closed views after removal', async () => {
  const { store, client, room, views, show } = setup();
  await show([rootId]);
  const { view } = views[0]!;
  const files = composerUploadItemsAtom(roomId, view);
  const item = makeItem(new File([new Uint8Array(8 * 1024 * 1024)], 'map.bin'));
  store.set(files, { type: 'PUT', item });
  store.set(roomUploadAtomFamily(item.file), { mxc: 'mxc://example.org/map' });
  await show(['$empty-a', '$empty-b', '$empty-c']);
  const emptyKeys = views.map((draft) => composerStateKey(roomId, draft!.view));
  await show([]);
  expect(store.get(appThreadDraftsAtom).size).toBe(1);
  const stagedKeys = [...roomIdToUploadItemsAtomFamily.getParams()];
  emptyKeys.forEach((key) => expect(stagedKeys).not.toContain(key));
  expect(composersHoldUnsavedWork(store)).toBe(true);
  expect(store.get(files)).toEqual([item]);

  // An offscreen send can take the last file off its board before settling the claim.
  const pending = claimPendingUpload(
    store,
    getRoomInputDraftKey(userId, roomId, rootId),
    client,
    { room, batch: claimAttachmentBatch(store, [item]) },
    vi.fn()
  );
  store.set(files, { type: 'WITHDRAW', files: [item.file] });
  await Promise.resolve();
  expect(store.get(files)).toEqual([]);
  expect(store.get(appThreadDraftsAtom).size).toBe(1);
  pending?.finish();
  await Promise.resolve();
  expect(store.get(appThreadDraftsAtom).size).toBe(0);
  expect([...roomIdToUploadItemsAtomFamily.getParams()]).not.toContain(
    composerStateKey(roomId, view)
  );
  expect(composersHoldUnsavedWork(store)).toBe(false);
});

it.each([true, false])(
  'disposes files exactly once and isolates clients (forget first: %s)',
  async (forgetFirst) => {
    const { store, client, mx, room, views, show } = setup();
    await show([rootId]);
    const oldFiles = composerUploadItemsAtom(roomId, views[0]!.view);
    const item = makeItem(new File(['note'], 'old.txt'));
    const cancel = vi.fn();
    const compressing = {
      ...makeItem(new File(['movie'], 'movie.mp4')),
      compression: { status: 'compressing', progressAtom: atom(0), cancel },
    } as const;
    const promise = new Promise<UploadResponse>(() => {});
    const upload = roomUploadAtomFamily(item.file);
    store.set(upload, { promise });
    store.set(oldFiles, { type: 'PUT', item: [item, compressing] });
    const finish = vi.fn();
    claimPendingUpload(
      store,
      getRoomInputDraftKey(userId, roomId, rootId),
      client,
      { room, batch: claimAttachmentBatch(store, [item]) },
      finish
    );
    await show([]);
    expect(mx.cancelUpload).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();

    if (forgetFirst) forgetComposerStateOfSession(store);
    else markClientDeactivated(client);
    expect(finish).toHaveBeenCalledExactlyOnceWith('dispose');
    expect(mx.cancelUpload).toHaveBeenCalledExactlyOnceWith(promise);
    expect(cancel).toHaveBeenCalledOnce();
    expect(store.get(oldFiles)).toEqual([]);
    expect(store.get(upload).status).toBe(UploadStatus.Idle);

    const next = makeClient() as unknown as MatrixClient;
    if (!forgetFirst) forgetComposerStateOfSession(store);
    await show([rootId], undefined, room, next);
    const nextFiles = composerUploadItemsAtom(roomId, views[0]!.view);
    const nextItem = makeItem(new File(['new'], 'new.txt'));
    expect(store.get(nextFiles)).toEqual([]);
    store.set(nextFiles, { type: 'PUT', item: nextItem });
    markClientDeactivated(client);
    expect(store.get(nextFiles)).toEqual([nextItem]);
    expect(mx.cancelUpload).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  }
);
