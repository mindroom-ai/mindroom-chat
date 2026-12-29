import type { MatrixClient, Room } from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { isRecord } from '../../lib/isRecord';
import { canEditRoomPack, getPackSubmission, readFreshPack } from '../custom/packSubmission';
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

export { canEditRoomPack as canAddServerEmoji };

/** Whether pack content as the server holds it has an image under the shortcode. */
const hasImage = (content: PackContent, shortcode: string): boolean =>
  isRecord(content.images) && Object.hasOwn(content.images, shortcode);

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
  const assertNameAvailable = () => {
    const packs = getRoomImagePacks(room);
    if (packsHaveShortcode(packs, shortcode)) throw new ShortcodeTakenError(shortcode);
    return packs;
  };
  const synced = assertNameAvailable();
  if (!canEditRoomPack(mx, room)) throw new Error('Cannot edit server emoji packs');
  const address = (stateKey: string) => ({ roomId: room.roomId, stateKey });
  const keys = [...new Set(['', ...synced.map((pack) => pack.address!.stateKey)])].sort();
  const serverPacks = await Promise.all(keys.map((key) => readFreshPack(mx, address(key))));
  if (serverPacks.some((content) => hasImage(content, shortcode))) {
    throw new ShortcodeTakenError(shortcode);
  }
  const firstMeta = serverPacks.find((content) => content.pack)?.pack;
  const live = (content: PackContent) => !isDeletedPack(content);
  const add = (pack: PackContent) => addEmoticonToPackContent(pack, shortcode, image);
  const fits = (content: PackContent) => packContentBytes(content) <= MAX_PACK_CONTENT_BYTES;
  const fit = serverPacks.findIndex((content) => live(content) && fits(add(content)));
  const selected = fit >= 0 ? keys[fit]! : serverPacks.some(live) ? undefined : '';
  for (;;) {
    const key = selected ?? nextPackStateKey(keys);
    let full = false;
    const added = await getPackSubmission(mx, address(key)).submit((fresh) => {
      assertNameAvailable();
      const exists = !isDeletedPack(fresh);
      const content = add(exists ? fresh : { pack: firstMeta });
      // Re-read the selected key under its claim; the room-wide scan is not a write base.
      if (selected !== undefined && !arePlainValuesEqual(serverPacks[keys.indexOf(key)], fresh))
        return undefined;
      full = selected === undefined && exists && !fits(content);
      return full ? undefined : content;
    });
    if (added) return;
    if (!full) {
      assertNameAvailable();
      throw new Error('Server emoji pack changed');
    }
    keys.push(key);
  }
};
