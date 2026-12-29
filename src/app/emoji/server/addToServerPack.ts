import type { MatrixClient, Room } from 'matrix-js-sdk';
import { StateEvent } from '../../matrix/types/room';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { isRecord } from '../../lib/isRecord';
import { getPackSubmission, readFreshPack } from '../custom/packSubmission';
import { getRoomStatePermissions, getStateEvent } from '../../matrix/room';
import { isDeletedPack } from '../custom/ImagePack';
import { PackContent, PackImage } from '../custom/types';
import {
  addEmoticonToPackContent,
  getRoomImagePacks,
  MAX_PACK_CONTENT_BYTES,
  nextPackStateKey,
  packContentBytes,
  packsHaveShortcode,
  ShortcodeTakenError,
} from '../custom/utils';

/** Whether the user's power level allows adding to the room's emoji packs. */
export const canAddServerEmoji = (mx: MatrixClient, room: Room): boolean => {
  if (!getStateEvent(room, StateEvent.RoomCreate)) return false;
  return getRoomStatePermissions(room).stateEvent(StateEvent.PoniesRoomEmotes, mx.getSafeUserId());
};

/** Whether pack content as the server holds it has an image under the shortcode. */
const hasImage = (content: PackContent | undefined, shortcode: string): boolean =>
  isRecord(content?.images) && Object.hasOwn(content.images, shortcode);

/**
 * Adds an image to the server emoji room's first pack with room for it, or to a new pack
 * when every pack is full. Throws `ShortcodeTakenError` when a server pack has the shortcode.
 */
export const addToServerPack = async (
  mx: MatrixClient,
  room: Room,
  shortcode: string,
  image: PackImage
): Promise<void> => {
  const allowed = () => canAddServerEmoji(mx, room);
  const assertNameAvailable = () => {
    const packs = getRoomImagePacks(room);
    if (packsHaveShortcode(packs, shortcode)) throw new ShortcodeTakenError(shortcode);
    return packs;
  };
  const synced = assertNameAvailable();
  if (!allowed()) throw new Error('Cannot edit server emoji packs');
  const address = (stateKey: string) => ({ roomId: room.roomId, stateKey });
  const keys = [...new Set(['', ...synced.map((pack) => pack.address!.stateKey)])].sort();
  const serverPacks = await Promise.all(keys.map((key) => readFreshPack(mx, address(key))));
  if (serverPacks.some((content) => hasImage(content, shortcode))) {
    throw new ShortcodeTakenError(shortcode);
  }
  const firstMeta = serverPacks.find((content) => content?.pack)?.pack;
  const live = serverPacks.map((content) =>
    content && !isDeletedPack(content) ? content : undefined
  );
  const add = (pack: PackContent) => addEmoticonToPackContent(pack, shortcode, image);
  const fits = (content: PackContent) => packContentBytes(content) <= MAX_PACK_CONTENT_BYTES;
  const fit = live.findIndex((content) => content && fits(add(content)));
  const selected = fit >= 0 ? keys[fit]! : live.some(Boolean) ? undefined : '';
  for (;;) {
    const key = selected ?? nextPackStateKey(keys);
    let full = false;
    const added = await getPackSubmission(mx, address(key)).submit(allowed, (fresh) => {
      assertNameAvailable();
      const exists = !isDeletedPack(fresh);
      const content = add(exists ? fresh : { pack: firstMeta });
      // Re-read the selected key under its claim; the room-wide scan is not a write base.
      if (
        selected !== undefined &&
        !arePlainValuesEqual(serverPacks[keys.indexOf(key)] ?? {}, fresh)
      )
        return undefined;
      full = selected === undefined && exists && !fits(content);
      return full ? undefined : content;
    });
    if (added) return;
    if (!full) throw new Error('Server emoji pack changed');
    keys.push(key);
  }
};
