import { generatePath, matchPath } from 'react-router-dom';
import { isRoomAlias } from '../matrix/matrix';
import {
  ACTIVITY_ROOM_PATH,
  DIRECT_ROOM_PATH,
  HOME_ROOM_PATH,
  ROOM_LINK_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  THREADS_ROOM_PATH,
} from '../routes/paths';
import { ROUTE_PARAM_SEGMENT, routeSegment } from './useRoomRouteParams';

/**
 * The routes whose segments name rooms and spaces, in the order they are tried. The space room
 * pattern takes the remaining paths of two or three segments. Fixed
 * segments like `room`, `lobby`, or `search` are not aliases and come back unchanged.
 */
const ROOM_ROUTE_PATTERNS = [
  HOME_ROOM_PATH,
  DIRECT_ROOM_PATH,
  ROOM_LINK_PATH,
  THREADS_ROOM_PATH,
  ACTIVITY_ROOM_PATH,
  SPACE_ROOM_PATH,
  SPACE_PATH,
];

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

const isAliasSegment = (segment: Segment): boolean =>
  segment.name !== EVENT_SEGMENT && isRoomAlias(segment.text);

/** Only room and space segments can name aliases, never the event segment. */
export const routeAliases = (pathname: string): string[] => [
  ...new Set(
    matchRoomRoute(pathname)
      ?.segments.filter(isAliasSegment)
      .map(({ text }) => text)
  ),
];

export const pathnameContainsAliasRoute = (pathname: string): boolean =>
  routeAliases(pathname).length > 0;

/** Replace only the aliases with answers from this visit; leave the remaining segments intact. */
export const canonicalizeSessionPathname = (
  pathname: string,
  resolveAlias: (alias: string) => string | undefined
): string => {
  const route = matchRoomRoute(pathname);
  if (!route) return pathname;
  return generatePath(
    route.pattern,
    Object.fromEntries(
      route.segments.map((segment) => [
        segment.name,
        (isAliasSegment(segment) ? resolveAlias(segment.text) : undefined) ?? segment.text,
      ])
    )
  );
};
