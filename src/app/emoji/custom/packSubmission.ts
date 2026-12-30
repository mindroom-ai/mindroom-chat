import {
  ClientEvent,
  MatrixError,
  Method,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { arePlainValuesEqual as equal } from '../../lib/arePlainValuesEqual';
import { isClientDeactivated, onClientDeactivate } from '../../matrix/client/closeClient';
import { getAccountData, getRoomStatePermissions, getStateEvent } from '../../matrix/room';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { isDeletedPack } from './ImagePack';
import type { PackAddress, PackContent } from './types';

const ROOM = StateEvent.PoniesRoomEmotes;
const USER = AccountDataEvent.PoniesUserEmotes;
const EMPTY: PackContent = {};
const contentOf = (event?: MatrixEvent) => event?.getContent<PackContent>() ?? EMPTY;

export const canEditRoomPack = (client: MatrixClient, room?: Room | null) =>
  !isClientDeactivated(client) &&
  room?.getMyMembership() === 'join' &&
  !!getStateEvent(room, StateEvent.RoomCreate) &&
  getRoomStatePermissions(room).stateEvent(ROOM, client.getSafeUserId());

export async function readFreshPack(
  client: MatrixClient,
  address?: PackAddress
): Promise<PackContent> {
  try {
    if (address) return await client.getStateEvent(address.roomId, ROOM, address.stateKey);
    // The SDK's getAccountDataFromServer can return cached sync data.
    return await client.http.authedRequest<PackContent>(
      Method.Get,
      `/user/${encodeURIComponent(client.getSafeUserId())}/account_data/${USER}`
    );
  } catch (error) {
    if (!(error instanceof MatrixError) || error.errcode !== 'M_NOT_FOUND') throw error;
    return EMPTY;
  }
}

function packSubmission(client: MatrixClient, watch: () => void, address?: PackAddress) {
  const room = () => address && client.getRoom(address.roomId);
  const event = () => {
    if (!address) return getAccountData(client, USER);
    const live = room();
    return live ? getStateEvent(live, ROOM, address.stateKey) : undefined;
  };
  const mayEdit = () => (address ? canEditRoomPack(client, room()) : !isClientDeactivated(client));
  let busy = false;
  let preview:
    | {
        content: PackContent;
        since?: MatrixEvent;
        checked?: MatrixEvent;
        id?: string;
        tombstone?: MatrixEvent;
      }
    | undefined;
  let tombstone: MatrixEvent | undefined;
  const content = () => preview?.content ?? contentOf(event());
  let version = 0;
  const listeners = new Set<() => void>();
  const publish = () => {
    version += 1;
    listeners.forEach((notify) => notify());
  };

  async function read() {
    const shown = preview;
    const before = event();
    const syncedBefore = contentOf(before);
    if (shown) shown.checked = before;
    const fresh = await readFreshPack(client, address);
    const after = event();
    const synced = contentOf(after);
    const matchesSync = equal(fresh, synced);
    // Only the current, post-write sync snapshot can confirm a different echo.
    if (shown && preview === shown && before === after && after !== shown.since && matchesSync) {
      preview = undefined;
      publish();
    }
    return { fresh, after, matchesSync, stale: !matchesSync && !equal(syncedBefore, synced) };
  }
  async function confirm() {
    // A failed check does not undo an acknowledged write.
    if (preview) await read().catch(() => undefined);
  }
  function refresh() {
    if (!busy && !listeners.size && !preview) return;
    const synced = event();
    if (address && synced && isDeletedPack(contentOf(synced))) tombstone = synced;
    if (preview) {
      const exact = preview.id
        ? preview.id === synced?.getId()
        : equal(preview.content, contentOf(synced));
      if (exact) preview = undefined;
      else if (!busy && preview.checked !== synced) void confirm();
    }
    publish();
  }
  async function submit(build: (fresh: PackContent) => PackContent | boolean | undefined) {
    if (busy || !mayEdit()) return false;
    const base = content();
    busy = true;
    watch();
    refresh();
    try {
      const { fresh, after, matchesSync, stale } = await read();
      if (!mayEdit() || stale) return false;
      // A GET must not replace a newer confirmed base or fall behind our own ACK.
      const visible = content();
      if (
        (!equal(base, visible) || (matchesSync && preview?.since === after)) &&
        !equal(fresh, visible)
      )
        return false;
      const next = build(fresh);
      if (next === true) return true; // The requested state is already satisfied.
      const snapshot = { since: after, checked: after, tombstone };
      if (next === false && !matchesSync) preview = { ...snapshot, content: fresh };
      if (!next) return false;
      const id = address
        ? await client
            .sendStateEvent(address.roomId, ROOM as never, next as never, address.stateKey)
            .then(({ event_id }) => event_id)
        : await client.setAccountDataRaw(USER as never, next as never).then(() => undefined);
      if (busy) preview = { ...snapshot, content: next, id };
      return busy;
    } finally {
      busy = false;
      refresh();
    }
  }
  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      watch();
      refresh();
      return () => {
        listeners.delete(notify);
      };
    },
    version: () => version,
    event,
    tombstone: () => tombstone,
    content,
    busy: () => busy,
    waiting: () => !!preview,
    mayEdit,
    // Keep a contradicted preview for confirmation, but never start editing it.
    mayEditPreview: () => mayEdit() && (!preview || preview.tombstone === tombstone),
    confirm,
    submit,
    refresh,
    close() {
      busy = false;
      preview = undefined;
      publish();
    },
  };
}

function clientPacks(client: MatrixClient) {
  type Packs = Map<string, ReturnType<typeof packSubmission>>;
  const rooms = new Map<string | undefined, Packs>();
  const refresh = (id?: string) => rooms.get(id)?.forEach((pack) => pack.refresh());
  let watching = false;
  const watch = () => {
    if (watching || isClientDeactivated(client)) return;
    watching = true;
    const state = (event: MatrixEvent) => {
      const id = event.getRoomId();
      if (id) refresh(id);
    };
    const account = (event: MatrixEvent) => {
      if (event.getType() === String(USER)) refresh();
    };
    const reset = (room: Room | undefined, timeline: { thread?: unknown }) => {
      if (room && !timeline.thread) refresh(room.roomId);
    };
    const membership = (room: Room) => refresh(room.roomId);
    client.on(RoomStateEvent.Events, state);
    client.on(ClientEvent.AccountData, account);
    client.on(RoomEvent.TimelineReset, reset);
    client.on(RoomEvent.MyMembership, membership);
    onClientDeactivate(client, () => {
      client.off(RoomStateEvent.Events, state);
      client.off(ClientEvent.AccountData, account);
      client.off(RoomEvent.TimelineReset, reset);
      client.off(RoomEvent.MyMembership, membership);
      rooms.forEach((room) => room.forEach((pack) => pack.close()));
    });
  };
  return (address?: PackAddress) => {
    const id = address?.roomId;
    const packs: Packs = rooms.get(id) ?? new Map();
    const key = address?.stateKey ?? '';
    const pack = packs.get(key) ?? packSubmission(client, watch, address);
    packs.set(key, pack);
    rooms.set(id, packs);
    return pack;
  };
}

const submissions = new WeakMap<MatrixClient, ReturnType<typeof clientPacks>>();
/** The write claim belongs to the client and pack, not to an open editor. */
export function getPackSubmission(client: MatrixClient, address?: PackAddress) {
  const packs = submissions.get(client) ?? clientPacks(client);
  submissions.set(client, packs);
  return packs(address);
}
