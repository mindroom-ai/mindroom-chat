import type { MatrixClient } from 'matrix-js-sdk';
import { getAuthoritativeClientConfig, getClientConfig } from '../config/useClientConfig';
import { distinctServerUrls, trustedServerOrigins, trustedServers } from '../computer/agentServer';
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

export function hintedRecallOrigins(mx: MatrixClient, roomId?: string, config = getClientConfig()) {
  const rooms = roomId ? [mx.getRoom(roomId)] : mx.getRooms();
  const hinted = rooms.flatMap((room) =>
    room?.getMyMembership() === 'join'
      ? roomAgentServers(room).filter((server) => server.recall)
      : []
  );
  const trusted = trustedServerOrigins(config?.mindroom?.computers);
  return distinctServerUrls(trustedServers(hinted, trusted)).filter((url) =>
    url.startsWith('https:')
  );
}

type Admission = ReturnType<typeof recallRoomAdmission>;
type Target =
  { settings: CustomRecallSettings; key: string } | { origin: string; admission?: Admission };

export async function probeRecallApproval(
  mx: MatrixClient,
  target: Target,
  signal: AbortSignal,
  authorize: DispatchAuthority
) {
  const custom = 'settings' in target ? { ...target.settings, needsKey: !!target.key } : undefined;
  const origin = 'origin' in target ? target.origin : undefined;
  const room = 'admission' in target ? target.admission : undefined;
  const candidate = origin
    ? await inspectRecallServer(
        directMindroomTransport(mx, origin),
        origin,
        signal,
        authorize,
        room
      )
    : custom && 'key' in target
      ? customRecallCandidate(custom, target.key)
      : undefined;
  if (!candidate) throw new RecallProviderError();
  const provider = await candidate.probe(signal, authorize);
  authorizeRecall(signal, authorize);
  const { destination, model, tags, signature, dimensions, provider: name } = provider;
  const info = { destination, model, tags, signature, dimensions, provider: name };
  const approval: RecallApproval = custom
    ? { ...info, kind: 'custom', settings: { ...custom, endpoint: destination } }
    : { ...info, kind: 'mindroom', admissionRoomId: room?.roomId };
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
  let rooms: Admission[] = [];
  for (let attempt = 0; ; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await check(rooms[attempt - 1]);
    } catch (error) {
      if (!(error instanceof RecallProviderError) || error.httpStatus !== 403) throw error;
      if (!attempt)
        rooms = mx
          .getRooms()
          .map(({ roomId }) => recallRoomAdmission(mx, origin, roomId))
          .filter((room) => room.current())
          .slice(0, 3);
      if (attempt >= rooms.length) throw error;
    }
  }
}
