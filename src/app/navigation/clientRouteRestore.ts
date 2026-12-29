// Room and space routes name a room by alias (`#room:server`) or by room ID (`!id:server`). The
// signed-in layout stores room ID routes as each session's last route, and swaps a visible alias
// route for its room ID route before the page renders, so no page flashes a join prompt while an
// alias resolves.

import type { MatrixClient } from 'matrix-js-sdk';
import { generatePath, matchPath } from 'react-router-dom';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';
import { lookupRoomAlias } from '../matrix/hooks/useRoomAliasDirectory';
import { DIRECT_ROOM_PATH, HOME_ROOM_PATH, SPACE_PATH, SPACE_ROOM_PATH } from '../routes/paths';
import { ROUTE_PARAM_SEGMENT, routeSegment } from './useRoomRouteParams';

/**
 * The routes whose segments name rooms and spaces, in the order they are tried. The space room
 * pattern takes the remaining paths of two or three segments, including /room links. Fixed
 * segments like `room`, `lobby`, or `search` are not aliases and come back unchanged.
 */
const ROOM_ROUTE_PATTERNS = [HOME_ROOM_PATH, DIRECT_ROOM_PATH, SPACE_ROOM_PATH, SPACE_PATH];

/** The optional segment that focuses an event. Every other segment names a room or space. */
const EVENT_SEGMENT = 'eventId';

/** One present segment of a matched route: its parameter name and its decoded text. */
type Segment = { name: string; text: string };

type RoomRoute = { pattern: string; segments: Segment[] };

/**
 * The first room route that matches the whole pathname (case-sensitive, trailing slash
 * optional), with each segment as written decoded once, as the room page reads it (matchPath
 * reads a literal `%2F` as `/`). Malformed percent-encoding is kept as text.
 */
const matchRoomRoute = (pathname: string): RoomRoute | undefined => {
  for (const pattern of ROOM_ROUTE_PATTERNS) {
    const match = matchPath({ path: pattern, caseSensitive: true, end: true }, pathname);
    if (match) {
      const segments = Object.entries(match.params).flatMap(([name, encoded]) => {
        const text = routeSegment(
          pathname,
          ROUTE_PARAM_SEGMENT[name as keyof typeof ROUTE_PARAM_SEGMENT]
        );
        return encoded === undefined || text === undefined ? [] : [{ name, text }];
      });
      return { pattern, segments };
    }
  }
  return undefined;
};

const namesRoom = (segment: Segment): boolean => segment.name !== EVENT_SEGMENT;

/** The route's path; `generatePath` encodes each segment on its own and drops the trailing slash. */
const buildPathname = (pattern: string, segments: Segment[]): string =>
  generatePath(pattern, Object.fromEntries(segments.map(({ name, text }) => [name, text])));

type LocalAliasPolicy = (roomId: string) => boolean;
const acceptLocalAlias: LocalAliasPolicy = () => true;

const localRoomId = (mx: MatrixClient, address: string, acceptAlias: LocalAliasPolicy) => {
  if (!isRoomAlias(address)) return address;
  const roomId = getCanonicalAliasRoomId(mx, address);
  return roomId && acceptAlias(roomId) ? roomId : undefined;
};

/** Whether a room or space segment of the route is an alias. Event segments never count. */
export const pathnameContainsAliasRoute = (pathname: string): boolean =>
  matchRoomRoute(pathname)?.segments.some(
    (segment) => namesRoom(segment) && isRoomAlias(segment.text)
  ) ?? false;

/**
 * The pathname to store as the session's last route: each alias the client already knows becomes
 * its room ID, other aliases stay, without network access. Gives back the pathname unchanged when
 * it is no room or space route. Search and hash are the caller's to append.
 */
export const canonicalizeSessionPathname = (
  mx: MatrixClient,
  pathname: string,
  acceptAlias = acceptLocalAlias
): string => {
  const route = matchRoomRoute(pathname);
  if (!route) return pathname;
  const segments = route.segments.map((segment) =>
    namesRoom(segment)
      ? { ...segment, text: localRoomId(mx, segment.text, acceptAlias) ?? segment.text }
      : segment
  );
  return buildPathname(route.pattern, segments);
};

/** A resolved alias route: the room-ID pathname and the directory servers to commit if still active. */
export type ResolvedCanonicalRoute = {
  pathname: string;
  directoryVia: ReadonlyArray<{ roomId: string; servers: unknown }>;
};

/**
 * The pathname with room IDs for the visible route and any routing servers returned by the
 * homeserver's directory, without committing them yet so a cancelled navigation cannot overwrite
 * an active visit's hints. A failed lookup keeps its alias, so the promise rejects only when the
 * local room state or the supplied lookup throws.
 */
export const resolveCanonicalizedRoute = async (
  mx: MatrixClient,
  pathname: string,
  lookup = (alias: string) => lookupRoomAlias(mx, alias),
  acceptAlias = acceptLocalAlias
): Promise<ResolvedCanonicalRoute> => {
  const route = matchRoomRoute(pathname);
  if (!route) return { pathname, directoryVia: [] };
  const directoryVia: Array<{ roomId: string; servers: unknown }> = [];
  const segments = await Promise.all(
    route.segments.map(async (segment) => {
      if (!namesRoom(segment)) return segment;
      const local = localRoomId(mx, segment.text, acceptAlias);
      if (local !== undefined) return { ...segment, text: local };
      const { answer } = await lookup(segment.text);
      if (!answer) return segment;
      if (answer.servers !== undefined) {
        directoryVia.push({ roomId: answer.room_id, servers: answer.servers });
      }
      return { ...segment, text: answer.room_id };
    })
  );
  return { pathname: buildPathname(route.pattern, segments), directoryVia };
};

/**
 * The pathname with room IDs for the visible route: like `canonicalizeSessionPathname`, and the
 * aliases the client does not know are looked up in the homeserver's room directory, all at once.
 * A failed lookup keeps its alias, so the promise rejects only when the client itself throws.
 */
export const resolveCanonicalizedPathname = async (
  mx: MatrixClient,
  pathname: string
): Promise<string> => (await resolveCanonicalizedRoute(mx, pathname)).pathname;
