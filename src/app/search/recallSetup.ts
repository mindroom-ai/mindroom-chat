import type { MatrixClient } from 'matrix-js-sdk';
import { readOpenIdBinding } from '../matrix/openidAudience';
import { getAuthoritativeClientConfig, getClientConfig } from '../config/useClientConfig';
import { trustedServerOrigins, trustedServers } from '../computer/agentServer';
import {
  currentChosenServerComputers,
  loadComputerServicePreference,
  resolveComputerServiceUrl,
} from '../computer/computerServiceSettings';
import { joinedRoomServerUrls, roomAgentServers } from '../computer/useAgentServers';
import { directMindroomTransport } from '../computer/mindroomTransport';
import type { DispatchAuthority } from '../lib/mindroomHttp';
import { customRecallCandidate, type CustomRecallSettings } from './recallDirect';
import { authorizeRecall, RecallProviderError } from './recallProvider';
import { inspectRecallServer, recallRoomAdmission } from './recallServer';
import type { RecallApproval } from './recallSettingsStorage';

export const siteRecallOrigins = (config = getAuthoritativeClientConfig()) =>
  typeof config === 'object' ? trustedServerOrigins(config.mindroom?.computers) : undefined;
export const recallRouteCurrent = (mx: MatrixClient, origin: string) => {
  const preference = loadComputerServicePreference(mx.getSafeUserId());
  if (preference === '') return false;
  const computers = getClientConfig()?.mindroom?.computers;
  const configured = resolveComputerServiceUrl(preference, computers?.apiUrl);
  return configured
    ? configured === origin
    : joinedRoomServerUrls(mx, trustedServerOrigins(computers)).includes(origin);
};

export const hintedRecallOrigins = (
  mx: MatrixClient,
  { computers } = { computers: currentChosenServerComputers() },
  roomId?: string
) => {
  const rooms = roomId ? [mx.getRoom(roomId)] : mx.getRooms();
  const servers = rooms.flatMap((room) =>
    room?.getMyMembership() === 'join' ? roomAgentServers(room) : []
  );
  return trustedServers(servers, trustedServerOrigins(computers)).flatMap((server) =>
    server.recall ? [server.apiUrl] : []
  );
};

type Admission = ReturnType<typeof recallRoomAdmission>;
type MindroomTarget = { origin: string; admission?: Admission };
type CustomTarget = { settings: CustomRecallSettings; key: string };
export const mindroomRecallCandidate = (
  mx: MatrixClient,
  { origin, admission }: MindroomTarget,
  signal: AbortSignal,
  authorize: DispatchAuthority
) => inspectRecallServer(directMindroomTransport(mx, origin), origin, signal, authorize, admission);

export async function probeRecallApproval(
  mx: MatrixClient,
  input: MindroomTarget | CustomTarget,
  signal: AbortSignal,
  authorize: DispatchAuthority
) {
  const target =
    'settings' in input
      ? { ...input, settings: { ...input.settings, needsKey: !!input.key } }
      : input;
  const candidate =
    'origin' in target
      ? await mindroomRecallCandidate(mx, target, signal, authorize)
      : customRecallCandidate(target.settings, target.key);
  const provider = await candidate.probe(signal, authorize);
  authorizeRecall(signal, authorize);
  const { embed: _embed, maxBatch: _maxBatch, documentIntervalMs: _interval, ...info } = provider;
  const approval: RecallApproval =
    'origin' in target
      ? { ...info, kind: 'mindroom', admissionRoomId: target.admission?.roomId }
      : { ...info, kind: 'custom', settings: { ...target.settings, endpoint: info.destination } };
  return { approval, provider };
}

export async function probeMindroomRecall(
  mx: MatrixClient,
  origin: string,
  signal: AbortSignal,
  authorize: DispatchAuthority
) {
  let rooms: Admission[] | undefined;
  let admission: Admission | undefined;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await probeRecallApproval(mx, { origin, admission }, signal, authorize);
    } catch (error) {
      if (!(error instanceof RecallProviderError) || error.httpStatus !== 403) throw error;
      // eslint-disable-next-line no-await-in-loop
      const bound = rooms ? true : await readOpenIdBinding(mx);
      if (bound === undefined) throw new RecallProviderError('paused');
      if (!bound) throw error;
      rooms ??= mx
        .getRooms()
        .map(({ roomId }) => recallRoomAdmission(mx, origin, roomId))
        .filter((room) => room.current())
        .slice(0, 3);
      admission = rooms.shift();
      if (!admission) throw error;
    }
  }
}
