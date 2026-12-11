import { KnownMembership, type RoomMember } from 'matrix-js-sdk';
import { getMxIdLocalPart, getMxIdServer, isUserId } from '../../lib/matrixIds';
import { AI_RUN_METADATA_KEY } from './aiRun';
import { isRecord } from '../../lib/isRecord';

/**
 * Matrix username localpart prefix the MindRoom platform assigns to
 * agent-like entities (see mindroom `matrix_identifiers.agent_username_localpart`).
 */
export const AGENT_USERNAME_PREFIX = 'mindroom_';

export const isMindroomAgentName = (name: unknown): name is string =>
  typeof name === 'string' && name.length <= 128 && /^[a-zA-Z0-9_]+$/.test(name);

const STREAM_STATUS_KEY = 'io.mindroom.stream_status';
const TOOL_TRACE_KEY = 'io.mindroom.tool_trace';

const AGENT_CONTENT_KEYS = [AI_RUN_METADATA_KEY, STREAM_STATUS_KEY, TOOL_TRACE_KEY];

export const isMindroomAgentUserId = (userId: unknown): boolean => {
  if (typeof userId !== 'string') return false;
  const localpart = getMxIdLocalPart(userId) ?? userId;
  return localpart.toLowerCase().startsWith(AGENT_USERNAME_PREFIX);
};

/** Only the bare owner ID is unambiguous; `router_<suffix>` can be an agent's name. */
export const isMindroomOwnerUserId = (userId: unknown): boolean =>
  typeof userId === 'string' &&
  getMxIdLocalPart(userId)?.toLowerCase() === `${AGENT_USERNAME_PREFIX}router`;

export const hasActiveMindroomAgent = (
  members: readonly Pick<RoomMember, 'membership' | 'userId'>[]
): boolean =>
  members.some(
    ({ membership, userId }) =>
      (membership === KnownMembership.Join || membership === KnownMembership.Invite) &&
      isMindroomAgentUserId(userId)
  );

/**
 * T1: same-homeserver prefix only, for server discovery, device/transport access and S1 anchors.
 * Operators must reserve the `mindroom_` localpart namespace. Room rosters and discovery never
 * give an account this authority; room-aware consumers use `isTrustedMindroomAgent` instead.
 */
export const isMindroomAgentUserIdForViewer = (userId: unknown, viewerUserId: unknown): boolean => {
  if (typeof userId !== 'string' || typeof viewerUserId !== 'string') return false;
  if (!isUserId(userId) || !isUserId(viewerUserId) || !isMindroomAgentUserId(userId)) return false;
  const targetServer = getMxIdServer(userId);
  const viewerServer = getMxIdServer(viewerUserId);
  return !!targetServer && targetServer === viewerServer;
};

const hasAgentContentKey = (content: Record<string, unknown>): boolean =>
  AGENT_CONTENT_KEYS.some((key) => content[key] !== undefined);

export const hasMindroomAgentMessageMetadata = (content: unknown): boolean => {
  if (!isRecord(content)) return false;
  if (hasAgentContentKey(content)) return true;

  const newContent = content['m.new_content'];
  return isRecord(newContent) && hasAgentContentKey(newContent);
};
