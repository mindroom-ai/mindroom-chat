import type { MatrixClient } from 'matrix-js-sdk';
import { getAuthoritativeClientConfig } from '../config/useClientConfig';
import { trustedServerOrigins } from '../computer/agentServer';
import { roomAgentServers } from '../computer/useAgentServers';
import { directMindroomTransport } from '../computer/mindroomTransport';
import type { DispatchAuthority } from '../lib/mindroomHttp';
import { customRecallCandidate, type CustomRecallSettings } from './recallDirect';
import { authorizeRecall, RecallProviderError } from './recallProvider';
import { inspectRecallServer, recallRoomAdmission } from './recallServer';
import type { RecallApproval } from './recallSettingsStorage';

export const siteRecallOrigins = () => {
  const config = getAuthoritativeClientConfig();
  return typeof config === 'object' ? trustedServerOrigins(config.mindroom?.computers) : undefined;
};
export const firstSiteRecallOrigin = () =>
  [...(siteRecallOrigins() ?? [])].find((origin) => origin.startsWith('https:'));

export const hintedRecallOrigins = (mx: MatrixClient, roomId?: string) =>
  (roomId ? [mx.getRoom(roomId)] : mx.getRooms()).flatMap((room) =>
    room?.getMyMembership() === 'join'
      ? roomAgentServers(room).flatMap(({ recall, apiUrl, agentUserId }) =>
          recall &&
          apiUrl?.startsWith('https:') &&
          room.getMember(agentUserId)?.membership === 'join'
            ? [apiUrl]
            : []
        )
      : []
  );

type Admission = ReturnType<typeof recallRoomAdmission>;
type Target =
  { settings: CustomRecallSettings; key: string } | { origin: string; admission?: Admission };

export async function probeRecallApproval(
  mx: MatrixClient,
  target: Target,
  signal: AbortSignal,
  authorize: DispatchAuthority
) {
  const settings =
    'settings' in target ? { ...target.settings, needsKey: !!target.key } : undefined;
  const origin = 'origin' in target ? target.origin : undefined;
  const route = origin && directMindroomTransport(mx, origin);
  const admission = 'admission' in target ? target.admission : undefined;
  const candidate =
    settings && 'key' in target
      ? customRecallCandidate(settings, target.key)
      : route && origin
        ? await inspectRecallServer(route, origin, signal, authorize, admission)
        : undefined;
  if (!candidate) throw new RecallProviderError();
  const provider = await candidate.probe(signal, authorize);
  authorizeRecall(signal, authorize);
  const { destination, model, tags, signature, dimensions, provider: name } = provider;
  const info = { destination, model, tags, signature, dimensions, provider: name };
  const approval: RecallApproval = settings
    ? { ...info, kind: 'custom', settings: { ...settings, endpoint: destination } }
    : { ...info, kind: 'mindroom', admissionRoomId: admission?.roomId };
  return { approval, provider };
}

export async function probeMindroomRecall(
  mx: MatrixClient,
  origin: string,
  signal: AbortSignal,
  authorize: DispatchAuthority
) {
  const check = (admission?: Admission) =>
    probeRecallApproval(mx, { origin, admission }, signal, authorize);
  const forbidden = (error: unknown) =>
    error instanceof RecallProviderError && error.httpStatus === 403;
  try {
    return await check();
  } catch (error) {
    if (!forbidden(error)) throw error;
  }
  const rooms = mx.getRooms().map(({ roomId }) => recallRoomAdmission(mx, origin, roomId));
  for (const room of rooms.filter((admission) => admission.current()).slice(0, 3)) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await check(room);
    } catch (error) {
      if (!forbidden(error)) throw error;
    }
  }
  throw new RecallProviderError('unavailable', undefined, 403);
}
