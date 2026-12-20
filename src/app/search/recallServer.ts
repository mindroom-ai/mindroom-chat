import { isMindroomAbort, MindroomServerError } from '../lib/mindroomRequestError';
import type { MatrixClient } from 'matrix-js-sdk';
import { roomAgentServers } from '../computer/useAgentServers';
import { isRecord } from '../lib/isRecord';
import { abortDeadline } from '../lib/combineAbortSignals';
import {
  readRetryAfterMs,
  responseTargetKeys,
  type DispatchAuthority,
  type MindroomFetch,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';
import {
  authorizeRecall,
  boundedInteger,
  checkedVector,
  MAX_RECALL_CHARS,
  MAX_RECALL_REQUEST,
  MAX_RECALL_RESPONSE,
  readRecallJson,
  recallInputs,
  RECALL_PROBE,
  RecallProviderError,
  validDimensions,
  type RecallCandidate,
  type RecallProvider,
  type RecallPurpose,
} from './recallProvider';

class RecallRequestTooLarge extends RecallProviderError {}

/** Only a room where the viewer and an agent publishing this exact origin are joined. */
export const recallRoomAdmission = (mx: MatrixClient, origin: string, roomId: string) => ({
  roomId,
  current: () => {
    const room = mx.getRoom(roomId);
    const viewer = mx.getUserId();
    return (
      !!room &&
      !!viewer &&
      room.myUserId === viewer &&
      room.getMyMembership() === 'join' &&
      roomAgentServers(room).some(
        ({ agentUserId, apiUrl }) =>
          apiUrl === origin && room.getMember(agentUserId)?.membership === 'join'
      )
    );
  },
});

export async function inspectRecallServer(
  route: MindroomFetch,
  origin: string,
  signal: AbortSignal,
  authorize: DispatchAuthority,
  admission?: ReturnType<typeof recallRoomAdmission>
): Promise<RecallCandidate> {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) throw new RecallProviderError();

  const query = admission ? `?room_id=${encodeURIComponent(admission.roomId)}` : '';
  const send = async (
    operation: 'status' | 'embed',
    init: MindroomRequestInit,
    authorize: DispatchAuthority,
    limit: number
  ) => {
    const current = admission ? () => authorize() && admission.current() : authorize;
    authorizeRecall(init.signal!, current);
    const deadline = abortDeadline(operation === 'status' ? 8_000 : 30_000, init.signal);
    try {
      const response = await route.send(
        `/api/recall/v1/${operation}${query}`,
        {
          ...init,
          signal: deadline.signal,
          carrier: 'direct',
          targetKey: origin,
          redirect: 'error',
        },
        current
      );
      authorizeRecall(deadline.signal, current);
      if (response.redirected || responseTargetKeys.get(response) !== origin) {
        void response.body?.cancel().catch(() => undefined);
        throw new RecallProviderError('changed');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 413) throw new RecallRequestTooLarge();
        if (response.status === 409) throw new RecallProviderError('changed');
        if (response.status === 429 || response.status === 503)
          throw new RecallProviderError(
            'paused',
            readRetryAfterMs(response.headers.get('Retry-After')) ?? 30_000
          );
        throw new RecallProviderError();
      }
      const body = await readRecallJson(response, limit);
      authorizeRecall(deadline.signal, current);
      return body;
    } catch (error) {
      if (
        !init.signal?.aborted &&
        current() &&
        (deadline.expired() ||
          (error instanceof MindroomServerError && error.status === 0 && !isMindroomAbort(error)))
      )
        throw new RecallProviderError('paused');
      throw error;
    } finally {
      deadline.stop();
    }
  };

  const status = await send('status', { method: 'GET', signal }, authorize, 8192);
  if (!isRecord(status) || status.enabled !== true) throw new RecallProviderError();
  const {
    model,
    provider,
    tags,
    signature,
    dimensions,
    maxTextsPerRequest,
    maxCharsPerText,
    maxRequestBytes,
    maxResponseBytes,
  } = status;
  if (
    typeof model !== 'string' ||
    !model ||
    typeof provider !== 'string' ||
    !provider ||
    !Array.isArray(tags) ||
    !tags.every((tag): tag is string => typeof tag === 'string') ||
    typeof signature !== 'string' ||
    !signature ||
    signature.length > 512 ||
    (dimensions !== null && !validDimensions(dimensions)) ||
    !boundedInteger(maxTextsPerRequest, 16) ||
    !boundedInteger(maxCharsPerText, MAX_RECALL_CHARS) ||
    !boundedInteger(maxRequestBytes, MAX_RECALL_REQUEST) ||
    !boundedInteger(maxResponseBytes, MAX_RECALL_RESPONSE)
  )
    throw new RecallProviderError();
  const info = { destination: origin, model, provider, tags };
  const embed = async (
    purpose: RecallPurpose,
    texts: string[],
    signal: AbortSignal,
    authorize: DispatchAuthority,
    width: number | null
  ): Promise<Float32Array[]> => {
    const inputs = recallInputs(purpose, texts, maxTextsPerRequest, maxCharsPerText);
    const body = JSON.stringify({ purpose, texts: inputs, expectedSignature: signature });
    const tooLarge =
      new TextEncoder().encode(body).length > maxRequestBytes ||
      (width !== null &&
        1024 + inputs.length * (4 * Math.ceil((4 * width) / 3) + 3) > maxResponseBytes);
    const split = async () => {
      if (inputs.length < 2) throw new RecallProviderError();
      const mid = Math.ceil(inputs.length / 2);
      const first = await embed(purpose, inputs.slice(0, mid), signal, authorize, width);
      const second = await embed(purpose, inputs.slice(mid), signal, authorize, width);
      return [...first, ...second];
    };
    if (tooLarge) return split();
    let payload: unknown;
    try {
      payload = await send(
        'embed',
        {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body,
        },
        authorize,
        maxResponseBytes
      );
    } catch (error) {
      if (error instanceof RecallRequestTooLarge) return split();
      throw error;
    }
    if (!isRecord(payload) || !validDimensions(payload.dimensions)) throw new RecallProviderError();
    if (payload.signature !== signature || (width !== null && payload.dimensions !== width))
      throw new RecallProviderError('changed');
    if (!Array.isArray(payload.vectors) || payload.vectors.length !== inputs.length)
      throw new RecallProviderError();
    const size = payload.dimensions;
    return payload.vectors.map((encoded: unknown) => {
      if (typeof encoded !== 'string' || encoded.length !== 4 * Math.ceil((size * 4) / 3))
        throw new RecallProviderError();
      let raw: string;
      try {
        raw = atob(encoded);
      } catch {
        throw new RecallProviderError();
      }
      if (raw.length !== size * 4 || btoa(raw) !== encoded) throw new RecallProviderError();
      const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      return checkedVector(
        Float32Array.from({ length: size }, (_, i) => view.getFloat32(i * 4, true))
      );
    });
  };
  const pinned = (width: number): RecallProvider => ({
    ...info,
    dimensions: width,
    signature,
    maxBatch: maxTextsPerRequest,
    embed: (purpose, texts, signal, authorize) => embed(purpose, texts, signal, authorize, width),
  });
  return {
    ...info,
    probe: async (signal, authorize) => {
      const vectors = await embed('query', [RECALL_PROBE], signal, authorize, dimensions);
      return pinned(vectors[0]!.length);
    },
    resume: async (pin) => {
      if (
        pin.signature !== signature ||
        !validDimensions(pin.dimensions) ||
        (dimensions !== null && dimensions !== pin.dimensions)
      )
        throw new RecallProviderError('changed');
      return pinned(pin.dimensions);
    },
  };
}
