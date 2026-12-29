import { useSyncExternalStore } from 'react';
import {
  ClientEvent,
  MatrixError,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { isClientDeactivated, onClientDeactivate } from '../../matrix/client/closeClient';
import { getAccountData, getStateEvent } from '../../matrix/room';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { readFreshPersonalPack } from '../custom/readFreshPersonalPack';
import type { PackAddress, PackContent } from '../custom/types';

const EMPTY_PACK: PackContent = {};
const packKey = (address?: PackAddress) =>
  address ? JSON.stringify([address.roomId, address.stateKey]) : '';
const readEvent = (client: MatrixClient, address?: PackAddress) => {
  if (!address) return getAccountData(client, AccountDataEvent.PoniesUserEmotes);
  const room = client.getRoom(address.roomId);
  return room ? getStateEvent(room, StateEvent.PoniesRoomEmotes, address.stateKey) : undefined;
};
const readSynced = (client: MatrixClient, address?: PackAddress) =>
  readEvent(client, address)?.getContent<PackContent>() ?? EMPTY_PACK;

const readFresh = async (client: MatrixClient, address?: PackAddress): Promise<PackContent> => {
  if (!address) return (await readFreshPersonalPack(client)) ?? EMPTY_PACK;
  try {
    return await client.getStateEvent(
      address.roomId,
      StateEvent.PoniesRoomEmotes,
      address.stateKey
    );
  } catch (error) {
    if (error instanceof MatrixError && error.errcode === 'M_NOT_FOUND') return EMPTY_PACK;
    throw error;
  }
};

type Preview = { content: PackContent; stop: () => void };
type Write = { claim?: object; preview?: Preview };

function writeStore() {
  const writes = new Map<string, Write>();
  const listeners = new Set<() => void>();
  return {
    read: (key: string) => writes.get(key),
    set(key: string, write?: Write) {
      if (write) writes.set(key, write);
      else writes.delete(key);
      listeners.forEach((notify) => notify());
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
  };
}
const clientWrites = new WeakMap<MatrixClient, ReturnType<typeof writeStore>>();
const getWrites = (client: MatrixClient) => {
  const writes = clientWrites.get(client) ?? writeStore();
  clientWrites.set(client, writes);
  return writes;
};

/** One validation/PUT at a time, independent of the editor's lifetime. */
export async function submitPack(
  client: MatrixClient,
  address: PackAddress | undefined,
  current: () => boolean,
  next?: (fresh: PackContent) => PackContent | undefined
): Promise<boolean> {
  const store = getWrites(client);
  const key = packKey(address);
  if (store.read(key)?.claim || isClientDeactivated(client)) return false;
  const claim = {};
  store.set(key, { claim, preview: store.read(key)?.preview });
  const unbind = onClientDeactivate(client, () => {
    store.read(key)?.preview?.stop();
    store.set(key);
  });
  const ownsWrite = () => store.read(key)?.claim === claim;
  const show = (content: PackContent, eventId?: string) => {
    store.read(key)?.preview?.stop();
    const matches = () => {
      const event = readEvent(client, address);
      return eventId
        ? event?.getId() === eventId
        : arePlainValuesEqual(content, event?.getContent<PackContent>() ?? EMPTY_PACK);
    };
    if (matches()) {
      store.set(key, { claim });
      return;
    }
    const room = address && client.getRoom(address.roomId);
    const clear = () => {
      const state = store.read(key);
      if (state?.preview !== preview) return;
      stop();
      store.set(
        key,
        state.claim && !isClientDeactivated(client) ? { claim: state.claim } : undefined
      );
    };
    const checkEcho = () => {
      if (matches()) clear();
    };
    const stop = () => {
      offDeactivate();
      if (room) {
        room.off(RoomStateEvent.Events, checkEcho);
        room.off(RoomEvent.TimelineReset, checkEcho);
      } else client.off(ClientEvent.AccountData, checkEcho);
    };
    const preview = { content, stop };
    const offDeactivate = onClientDeactivate(client, clear);
    if (room) {
      room.on(RoomStateEvent.Events, checkEcho);
      room.on(RoomEvent.TimelineReset, checkEcho);
    } else client.on(ClientEvent.AccountData, checkEcho);
    store.set(key, { claim, preview });
  };
  try {
    const before = readSynced(client, address);
    const fresh = await readFresh(client, address);
    if (!ownsWrite() || !current()) return false;
    const synced = readSynced(client, address);
    // Do not use a GET that disagrees with a change we observed while it was in flight.
    if (!arePlainValuesEqual(before, synced) && !arePlainValuesEqual(fresh, synced)) return false;
    const content = next?.(fresh);
    if (!content) {
      show(fresh);
      return false;
    }
    if (address) {
      const { event_id } = await client.sendStateEvent(
        address.roomId,
        StateEvent.PoniesRoomEmotes as never,
        content as never,
        address.stateKey
      );
      if (ownsWrite()) show(content, event_id);
    } else {
      await client.setAccountDataRaw(AccountDataEvent.PoniesUserEmotes as never, content as never);
      if (ownsWrite()) show(content);
    }
    return ownsWrite();
  } finally {
    unbind();
    if (ownsWrite()) {
      const preview = store.read(key)?.preview;
      store.set(key, preview ? { preview } : undefined);
    }
  }
}

export function usePackSubmission(client: MatrixClient, address: PackAddress | undefined) {
  const store = getWrites(client);
  const key = packKey(address);
  const state = useSyncExternalStore(store.subscribe, () => store.read(key));
  const readLatest = () => store.read(key)?.preview?.content ?? readSynced(client, address);
  return { base: readLatest(), readLatest, busy: !!state?.claim, waiting: !!state?.preview };
}
