// Matrix identifiers (client-server specification, "Identifier Grammar"): a sigil, a localpart
// without colons, then the server name, which may carry a port.
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const USER_ID = /^@[^:\s]+:\S+$/;
const ROOM_ID = /^![^:\s]+(?::\S+)?$/;
const ROOM_ALIAS = /^#[^:\s]+:\S+$/;
const EVENT_ID = /^\$\S+$/;
/** The lexical form of a Matrix server name, without surrounding token boundaries. */
export const MATRIX_SERVER_NAME_PATTERN = String.raw`(\[[0-9a-fA-F:.]{1,45}\]|[a-zA-Z0-9-]{1,63}(?:\.[a-zA-Z0-9-]{1,63}){0,126})(?::(\d{1,5}))?`;
const SERVER_NAME = new RegExp(`^${MATRIX_SERVER_NAME_PATTERN}$`);

export const isUserId = (id: unknown): boolean => typeof id === 'string' && USER_ID.test(id);

const isStrictMatrixServerName = (server: string): boolean => {
  const match = SERVER_NAME.exec(server);
  if (!match) return false;
  const [, host, port] = match;
  if (!host || (port !== undefined && Number(port) > 65535)) return false;
  if (host.startsWith('[')) return URL.canParse(`http://${host}`);
  return !/^\d+(?:\.\d+){3}$/.test(host) || host.split('.').every((part) => Number(part) <= 255);
};

const encoder = new TextEncoder();

/** Checks length and any server part after the caller has checked the identifier's shape. */
export const hasValidMatrixIdLengthAndServer = (id: string): boolean => {
  const colon = id.indexOf(':');
  return (
    encoder.encode(id).length <= 255 &&
    (colon === -1 || isStrictMatrixServerName(id.slice(colon + 1)))
  );
};

/** Validates a user ID at a trust boundary, including its Matrix server name (not a URL). */
export const isStrictMatrixUserId = (id: unknown): boolean =>
  typeof id === 'string' &&
  isUserId(id) &&
  !ASCII_CONTROL_CHARS.test(id) &&
  hasValidMatrixIdLengthAndServer(id);

export const isRoomId = (id: unknown): boolean => typeof id === 'string' && ROOM_ID.test(id);
export const isRoomAlias = (id: unknown): boolean => typeof id === 'string' && ROOM_ALIAS.test(id);
export const isEventId = (id: unknown): id is string =>
  typeof id === 'string' && !ASCII_CONTROL_CHARS.test(id) && EVENT_ID.test(id);

const splitIdentifier = (id: string): [string, string] | undefined => {
  const colon = id.indexOf(':');
  if (colon < 2) return undefined;
  return [id.slice(1, colon), id.slice(colon + 1)];
};

/** `alice` for `@alice:example.org`, or undefined for something else. */
export const getMxIdLocalPart = (userId: unknown): string | undefined =>
  typeof userId === 'string' && (isUserId(userId) || isRoomAlias(userId))
    ? splitIdentifier(userId)?.[0]
    : undefined;

/** `example.org` for `@alice:example.org`, including a port when there is one. */
export const getMxIdServer = (userId: unknown): string | undefined =>
  typeof userId === 'string' && (isUserId(userId) || isRoomAlias(userId) || isRoomId(userId))
    ? splitIdentifier(userId)?.[1]
    : undefined;
