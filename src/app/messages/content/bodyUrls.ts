import { find as findLinks } from 'linkifyjs';
import { isRoomAlias, isRoomId, isUserId } from '../../lib/matrixIds';

// Require a server and stop at phrase separators so neighboring links stay outside the span.
// Matrix IDs are at most 255 bytes; cap the localpart scan to avoid rescanning runs of sigils.
const MATRIX_ID_IN_BODY =
  /(?<![\p{L}\p{M}\p{N}])[@#!][^:\s,;?!()<>{}"'`]{1,255}:(?:[\p{L}\p{M}\p{N}.-]+|\[[\da-f:.]+\])(?::\d+)?/giu;

// Finding links tokenizes the whole body, which costs far more than rendering a short message.
// A message renders again on every update of its row and mounts again each time it scrolls back
// into a virtualized list, with the same body, so the answer is kept for recent bodies.
const MAX_CACHED_BODIES = 500;
const cache = new Map<string, string[]>();

/** The http(s) URLs in a message body, once each, in order: the candidates for link previews. */
export const getBodyUrls = (body: string): string[] => {
  const cached = cache.get(body);
  if (cached) return cached;
  const ids = body.matchAll(MATRIX_ID_IN_BODY);
  let id = ids.next().value;
  const urls = Array.from(
    new Set(
      findLinks(body)
        .filter((link) => {
          if (!link.isLink || link.type !== 'url' || !/^https?:/i.test(link.href)) return false;
          // Both scans are ordered. Linkify may match only part of the ID's server name.
          while (id && id.index + id[0].length <= link.start) id = ids.next().value;
          if (!id || id.index > link.start || id.index + id[0].length < link.end) return true;
          const [value] = id;
          return !isUserId(value) && !isRoomAlias(value) && !isRoomId(value);
        })
        .map((link) => link.href)
    )
  );
  if (cache.size >= MAX_CACHED_BODIES) cache.delete(cache.keys().next().value as string);
  cache.set(body, urls);
  return urls;
};
