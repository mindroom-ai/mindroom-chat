import { useCallback, useEffect, useEffectEvent, useRef, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { listSessions, subscribeToSessionStore } from '../matrix/session/sessions';
import { useRoomRoutingRevision } from '../computer/useRoomMindroomServer';
import { useOpenIdBinding } from '../computer/useAgentServers';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { purgeRecallVectors } from '../event-store/cache/eventRepository';
import { eraseRecallKeywords } from '../event-store/cache/recallRepository';
import { startRecallHistory, type RecallHistory } from './recallHistory';
import { createRecallMeaning, type RecallMeaning } from './recallMeaning';
import {
  getRecallConsentRevision,
  getRecallKeywordGeneration,
  getRecallSettings,
  hasLegacyRecallReservation,
  recallKeywordConsent,
  recallSessionId,
  setRecallSettings,
  shouldEraseRecallKeywords,
  useRecallConsentRevision,
  useRecallKeywordGeneration,
  useRecallSettings,
  type RecallApproval,
} from './recallSettings';
import { clearRecallSettings } from './recallSettingsStorage';
import { customRecallCandidate } from './recallDirect';
import { startRecallConnection } from './recallConnection';
import { recallRoomAdmission } from './recallServer';
import { RECALL_PROBE, RecallProviderError, type RecallProvider } from './recallProvider';
import { mindroomRecallCandidate, recallRouteCurrent } from './recallSetup';

export type RecallRuntime = {
  history: RecallHistory;
  meaning?: RecallMeaning;
};
const hasStoredRecallLogin = (mx: MatrixClient, session: string) =>
  listSessions().some(
    (login) => login.sessionId === session && login.deviceId === mx.getDeviceId()
  );
export const hasRecallLogin = (mx: MatrixClient, session: string) =>
  !isClientDeactivated(mx) && hasStoredRecallLogin(mx, session);
const runtimes = new WeakMap<MatrixClient, RecallRuntime>();
const revisions = new WeakMap<MatrixClient, number>();
const runtimeRevisions = new WeakMap<MatrixClient, number>();
const subscribers = new WeakMap<MatrixClient, Set<() => void>>();
const approved = new WeakMap<
  MatrixClient,
  { approval: RecallApproval; provider: RecallProvider }
>();
const previousApproval = new WeakMap<MatrixClient, RecallApproval>();

const publishRecall = (client: MatrixClient, kind: 'runtime' | 'history') => {
  const revision = (revisions.get(client) ?? 0) + 1;
  revisions.set(client, revision);
  if (kind === 'runtime') runtimeRevisions.set(client, revision);
  subscribers.get(client)?.forEach((fn) => fn());
};
export const notifyRecall = (client: MatrixClient) => publishRecall(client, 'runtime');
export const rememberRecallProvider = (
  mx: MatrixClient,
  approval: RecallApproval,
  provider: RecallProvider
) => {
  approved.set(mx, { approval, provider });
};
export const retainedRecallProvider = (mx: MatrixClient, approval: RecallApproval) => {
  const verified = approved.get(mx);
  return verified?.approval === approval ? verified.provider : undefined;
};
const useRecallSnapshot = (client: MatrixClient, snapshot: WeakMap<MatrixClient, number>) => {
  const revision = useSyncExternalStore(
    useCallback(
      (listener) => {
        const listeners = subscribers.get(client) ?? new Set();
        subscribers.set(client, listeners);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      [client]
    ),
    () => snapshot.get(client) ?? 0,
    () => 0
  );
  return { runtime: runtimes.get(client), revision };
};
export const useRecallRuntime = (client: MatrixClient) => useRecallSnapshot(client, revisions);

/** Route discovery is shared with account services, but a discovered origin is not consent. */
export const useRecallOrigins = (discover = true) => {
  const { urls, pending } = useComputerApiUrls(discover);
  return { origins: urls.filter((url) => url.startsWith('https:')), pending };
};

const admissionRoom = (approval?: RecallApproval) =>
  approval?.kind === 'mindroom' ? approval.admissionRoomId : undefined;

const admit = (mx: MatrixClient, pin?: RecallApproval) => {
  const roomId = admissionRoom(pin);
  return pin && roomId ? recallRoomAdmission(mx, pin.destination, roomId) : undefined;
};

function useRecallMeaning(
  mx: MatrixClient,
  runtime: RecallRuntime | undefined,
  session: string | undefined,
  approval: RecallApproval | undefined,
  route: boolean,
  pending: boolean
) {
  const roomAdmission = admit(mx, approval);
  const bound = useOpenIdBinding(!!roomAdmission && route);
  const admitted = !roomAdmission || (bound === true && roomAdmission.current());
  const waiting = pending || (!!roomAdmission && route && bound === undefined);
  useRoomRoutingRevision(mx, !!roomAdmission);
  useEffect(() => {
    if (!runtime || !session || !approval || !hasRecallLogin(mx, session)) return;
    const origin = approval.destination;
    const controller = new AbortController();
    const { signal } = controller;
    const room = admit(mx, approval);
    const authorize = () => {
      if (signal.aborted || !hasRecallLogin(mx, session) || (room && !room.current())) return false;
      if (approval.kind === 'mindroom' && !recallRouteCurrent(mx, origin)) return false;
      const current = getRecallSettings(session);
      return current.mode === 'meaning' && current.approval === approval;
    };
    const onDrift = () => {
      if (!authorize()) return;
      // Drift revokes the approval even if the provider later returns the old signature.
      try {
        setRecallSettings(session, { mode: 'keywords', review: true });
      } catch {
        clearRecallSettings(session);
      }
    };
    let connection: ReturnType<typeof startRecallConnection> | undefined;
    const notify = () => notifyRecall(mx);
    const meaning = createRecallMeaning(mx, session, runtime.history, authorize, notify, onDrift, {
      failed: (error) => connection?.failed(error),
      succeeded: () => connection?.succeeded(),
      request: () => connection?.request(),
    });
    runtime.meaning = meaning;
    runtime.history.entries.forEach(meaning.put);
    signal.addEventListener('abort', meaning.stop, { once: true });
    const stop = () => controller.abort();
    const unlisten = onClientDeactivate(mx, stop);
    const connect = async (checkEmbed: boolean) => {
      const provider =
        approval.kind === 'custom'
          ? (retainedRecallProvider(mx, approval) ??
            (await customRecallCandidate(approval.settings).resume(approval)))
          : await (
              await mindroomRecallCandidate(mx, { origin, admission: room }, signal, authorize)
            ).resume(approval);
      // Only synthetic input checks recovery after a failed POST.
      if (checkEmbed) await provider.embed('query', [RECALL_PROBE], signal, authorize);
      return provider;
    };
    if (route && admitted)
      connection = startRecallConnection(
        connect,
        authorize,
        meaning.ready,
        meaning.failure,
        signal
      );
    else if (!waiting) meaning.failure(new RecallProviderError());
    notify();
    return () => {
      stop();
      unlisten();
      if (runtime.meaning === meaning) runtime.meaning = undefined;
      notify();
    };
  }, [admitted, approval, mx, route, runtime, session, waiting]);
}

export function RecallFeature() {
  const selectedRoom = useSelectedRoom();
  const scanRoom = useEffectEvent(() => selectedRoom);
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const consentRevision = useRecallConsentRevision(session);
  const generation = useRecallKeywordGeneration(session);
  const started = useRef<MatrixClient | undefined>(undefined);
  // This lifecycle owner does not render history entries or coverage.
  const { runtime } = useRecallSnapshot(mx, runtimeRevisions);
  const approval = settings.mode === 'meaning' ? settings.approval : undefined;
  const { origins, pending } = useRecallOrigins(approval?.kind === 'mindroom');
  useEffect(() => {
    if (!session) return;
    const currentChoice = () =>
      getRecallConsentRevision(session) === consentRevision &&
      getRecallKeywordGeneration(session) === generation &&
      hasStoredRecallLogin(mx, session);
    if (generation === null) {
      // Fresh or unreadable preferences must not open the cache just to clear nothing.
      // If indexing previously ran, losing the preference is also a revocation.
      if (started.current === mx || shouldEraseRecallKeywords(session))
        // Erasure belongs to the saved login, which can outlive this client during a switch.
        void eraseRecallKeywords(session, currentChoice).catch(() => undefined);
      return;
    }
    const current = () => !isClientDeactivated(mx) && currentChoice();
    if (!current()) return;
    started.current = mx;
    const history = startRecallHistory(
      mx,
      session,
      () => {
        publishRecall(mx, 'history');
        runtimes.get(mx)?.meaning?.historyChanged();
      },
      (entry) => runtimes.get(mx)?.meaning?.put(entry),
      (key) => runtimes.get(mx)?.meaning?.remove(key),
      () => scanRoom(),
      {
        current,
        persisted: () => {
          const consent = recallKeywordConsent(session);
          return generation === undefined || generation === consent ? consent : undefined;
        },
      },
      (keys) => runtimes.get(mx)?.meaning?.promote(keys)
    );
    runtimes.set(mx, { history });
    notifyRecall(mx);
    const clear = () => {
      runtimes.delete(mx);
      approved.delete(mx);
      history.stop();
      notifyRecall(mx);
    };
    const unlisten = onClientDeactivate(mx, clear);
    const unsubscribe = subscribeToSessionStore(() => {
      if (!hasRecallLogin(mx, session)) clear();
    });
    return () => {
      unsubscribe();
      unlisten();
      clear();
    };
  }, [consentRevision, generation, mx, session]);
  useEffect(() => {
    const previous = previousApproval.get(mx);
    const changed =
      previous &&
      (approval?.signature !== previous.signature ||
        approval.dimensions !== previous.dimensions ||
        approval.destination !== previous.destination ||
        admissionRoom(approval) !== admissionRoom(previous));
    if (session && (changed || (settings.mode === 'off' && hasLegacyRecallReservation(session))))
      void purgeRecallVectors(session).catch(() => undefined);
    if (approved.get(mx)?.approval !== approval) approved.delete(mx);
    if (approval) previousApproval.set(mx, approval);
    else previousApproval.delete(mx);
  }, [approval, consentRevision, mx, session, settings]);
  const routed = approval?.kind === 'custom' || origins.includes(approval?.destination ?? '');
  useRecallMeaning(mx, runtime, session, approval, routed, pending && !routed);
  return null;
}
