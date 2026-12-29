import {
  ClientEvent,
  MatrixError,
  Method,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { arePlainValuesEqual as equal } from '../../lib/arePlainValuesEqual';
import { isClientDeactivated, onClientDeactivate } from '../../matrix/client/closeClient';
import { getAccountData, getStateEvent } from '../../matrix/room';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import type { PackAddress, PackContent } from './types';

const ROOM_PACK = StateEvent.PoniesRoomEmotes;
const USER_PACK = AccountDataEvent.PoniesUserEmotes;
const EMPTY: PackContent = {};
const contentOf = (event?: MatrixEvent) => event?.getContent<PackContent>() ?? EMPTY;
export const packKey = (address?: PackAddress) =>
  address ? JSON.stringify([address.roomId, address.stateKey]) : '';

export async function readFreshPack(
  client: MatrixClient,
  address?: PackAddress
): Promise<PackContent | undefined> {
  try {
    if (address) return await client.getStateEvent(address.roomId, ROOM_PACK, address.stateKey);
    // The SDK's getAccountDataFromServer can return cached sync data.
    return await client.http.authedRequest<PackContent>(
      Method.Get,
      `/user/${encodeURIComponent(client.getSafeUserId())}/account_data/${USER_PACK}`
    );
  } catch (error) {
    if (!(error instanceof MatrixError) || error.errcode !== 'M_NOT_FOUND') throw error;
    return undefined;
  }
}

function packSubmission(client: MatrixClient, address?: PackAddress) {
  const room = () => address && client.getRoom(address.roomId);
  const read = () => {
    if (!address) return getAccountData(client, USER_PACK);
    const current = room();
    return current ? getStateEvent(current, ROOM_PACK, address.stateKey) : undefined;
  };
  let busy = false;
  let preview: { content: PackContent; checked?: MatrixEvent; eventId?: string } | undefined;
  let version = 0;
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;

  // The server must confirm the same sync snapshot; a different event ID isn't ordering evidence.
  const confirm = async () => {
    const shown = preview;
    const event = read();
    if (!shown) return;
    shown.checked = event;
    const latest = (await readFreshPack(client, address)) ?? EMPTY;
    if (preview === shown && read() === event && equal(latest, contentOf(event))) {
      preview = undefined;
      refresh();
    }
  };
  const idle = () => !busy && !preview && !listeners.size;
  const refresh = () => {
    const event = read();
    if (preview) {
      const exact = preview.eventId
        ? preview.eventId === event?.getId()
        : equal(preview.content, contentOf(event));
      if (exact) preview = undefined;
      else if (!busy && preview.checked !== event) void confirm().catch(() => undefined);
    }
    version += 1;
    listeners.forEach((notify) => notify());
    if (idle()) stop?.();
  };
  const observe = () => {
    if (stop || isClientDeactivated(client)) return;
    const source = address ? RoomStateEvent.Events : ClientEvent.AccountData;
    const changed = (event: MatrixEvent) => {
      if (address ? event.getRoomId() === address.roomId : event.getType() === String(USER_PACK))
        refresh();
    };
    const reset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (resetRoom, timeline) => {
      if (resetRoom?.roomId === address?.roomId && !timeline.thread) refresh();
    };
    const detach = onClientDeactivate(client, () => {
      stop?.();
      busy = false;
      preview = undefined;
      refresh();
    });
    client.on(source, changed);
    if (address) client.on(RoomEvent.TimelineReset, reset);
    stop = () => {
      detach();
      client.off(source, changed);
      if (address) client.off(RoomEvent.TimelineReset, reset);
      stop = undefined;
    };
  };

  async function submit(
    current: () => boolean,
    next: (base: PackContent) => PackContent | false | undefined
  ) {
    if (busy || isClientDeactivated(client) || !current()) return false;
    busy = true;
    observe();
    refresh();
    try {
      const before = read();
      const base = (await readFreshPack(client, address)) ?? EMPTY;
      if (!busy || !current()) return false;
      const checked = read();
      const synced = contentOf(checked);
      const content = next(base);
      // A GET that disagrees with a sync change in flight is not safe to write.
      if (!equal(contentOf(before), synced) && !equal(base, synced)) return false;
      if (content === false) {
        // Show a changed server base without discarding our ACK for known older content.
        if (!preview || !equal(base, contentOf(before))) preview = { content: base, checked };
        return false;
      }
      if (!content) return false;
      const eventId = address
        ? await client
            .sendStateEvent(address.roomId, ROOM_PACK as never, content as never, address.stateKey)
            .then(({ event_id }) => event_id)
        : await client
            .setAccountDataRaw(USER_PACK as never, content as never)
            .then(() => undefined);
      if (busy) preview = { content, checked: before, eventId };
      return busy;
    } finally {
      busy = false;
      refresh();
    }
  }
  return {
    event: read,
    version: () => version,
    subscribe(notify: () => void) {
      listeners.add(notify);
      observe();
      refresh();
      return () => {
        listeners.delete(notify);
        if (idle()) stop?.();
      };
    },
    read: () => preview?.content ?? contentOf(read()),
    busy: () => busy,
    waiting: () => !!preview,
    mayEdit: () =>
      !address || !!room()?.currentState.maySendStateEvent(ROOM_PACK, client.getSafeUserId()),
    confirm,
    submit,
  };
}

const submissions = new WeakMap<MatrixClient, Map<string, ReturnType<typeof packSubmission>>>();
/** One writer and sync observer per client/pack, independent of editor mounts. */
export function getPackSubmission(client: MatrixClient, address?: PackAddress) {
  const packs = submissions.get(client) ?? new Map<string, ReturnType<typeof packSubmission>>();
  const key = packKey(address);
  const submission = packs.get(key) ?? packSubmission(client, address);
  packs.set(key, submission);
  submissions.set(client, packs);
  return submission;
}
