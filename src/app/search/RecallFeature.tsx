import { eraseRecallKeywords } from '../event-store/cache/recallRepository';
import { useCallback, useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useAuthoritativeClientConfig } from '../config/useClientConfig';
import { useClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { listSessions, subscribeToSessionStore } from '../matrix/session/sessions';
import { useRoomRoutingRevision } from '../computer/useRoomMindroomServer';
import { useOpenIdBinding } from '../computer/useAgentServers';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { purgeRecallVectors } from '../event-store/cache/eventRepository';
import { startRecallHistory, type RecallHistory } from './recallHistory';
import { createRecallMeaning, type RecallMeaning } from './recallMeaning';
import {
  getRecallConsentRevision,
  getRecallKeywordGeneration,
  getRecallSettings,
  recallKeywordConsent,
  recallSessionId,
  recallUnchosen,
  reserveRecallOptOut,
  setRecallSettings,
  useRecallConsentRevision,
  useRecallKeywordGeneration,
  useRecallSettings,
  type RecallApproval,
  type RecallSettingsValue,
} from './recallSettings';
import { clearRecallSettings } from './recallSettingsStorage';
import { customRecallCandidate } from './recallDirect';
import { startRecallConnection } from './recallConnection';
import { recallRoomAdmission } from './recallServer';
import { RECALL_PROBE, RecallProviderError, type RecallProvider } from './recallProvider';
import {
  mindroomRecallCandidate,
  probeMindroomRecall,
  recallRouteCurrent,
  siteRecallOrigins,
} from './recallSetup';

export type RecallRuntime = {
  history: RecallHistory;
  meaning?: RecallMeaning;
  automatic?: string;
  worked?: boolean;
  checking?: string;
  failedChoice?: RecallSettingsValue;
  purging?: Promise<void>;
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
const previousApproval = new WeakMap<
  MatrixClient,
  (RecallApproval & { automatic?: true }) | null
>();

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
  target: RecallApproval | string | undefined,
  route: boolean,
  pending: boolean
) {
  const purging = runtime?.purging;
  const roomAdmission = admit(mx, typeof target === 'string' ? undefined : target);
  const bound = useOpenIdBinding(!!roomAdmission && route);
  const admitted = !roomAdmission || (bound === true && roomAdmission.current());
  const waiting = pending || (!!roomAdmission && route && bound === undefined);
  useRoomRoutingRevision(mx, !!roomAdmission);
  useEffect(() => {
    if (!runtime || !session || !target || !hasRecallLogin(mx, session)) return;
    const automatic = typeof target === 'string';
    const origin = automatic ? target : target.destination;
    if (automatic) {
      if (runtime.checking || (route && !reserveRecallOptOut(session))) return;
      runtime.automatic = origin;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let pin = automatic ? undefined : target;
    let room = admit(mx, pin);
    const authorize = () => {
      if (signal.aborted || !hasRecallLogin(mx, session) || (room && !room.current())) return false;
      if ((automatic || target.kind === 'mindroom') && !recallRouteCurrent(mx, origin))
        return false;
      if (automatic) return recallUnchosen(session) && !!siteRecallOrigins()?.has(origin);
      const current = getRecallSettings(session);
      return current.mode === 'meaning' && current.approval === target;
    };
    const onDrift = () => {
      if (!authorize()) return;
      if (automatic) {
        // Retest once per page so repeated signature changes cannot loop.
        runtime.purging ??= purgeRecallVectors(session).catch(() => undefined);
        return;
      }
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
      if (!pin) {
        await purging;
        const checked = await probeMindroomRecall(mx, origin, signal, authorize);
        pin = checked.approval;
        room = admit(mx, pin);
        return checked.provider;
      }
      const provider =
        pin.kind === 'custom'
          ? (retainedRecallProvider(mx, pin) ??
            (await customRecallCandidate(pin.settings).resume(pin)))
          : await (
              await mindroomRecallCandidate(mx, { origin, admission: room }, signal, authorize)
            ).resume(pin);
      // Only synthetic input checks recovery after a failed POST.
      if (checkEmbed) await provider.embed('query', [RECALL_PROBE], signal, authorize);
      return provider;
    };
    if (route && admitted)
      connection = startRecallConnection(
        connect,
        authorize,
        (provider) => {
          if (automatic && pin) {
            runtime.worked = true;
            previousApproval.set(mx, { ...pin, automatic: true });
          }
          meaning.ready(provider);
        },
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
  }, [admitted, mx, purging, route, runtime, session, target, waiting]);
}

export function RecallFeature() {
  const selectedRoom = useSelectedRoom();
  const scanRoom = useEffectEvent(() => selectedRoom);
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const consentRevision = useRecallConsentRevision(session);
  const generation = useRecallKeywordGeneration(session);
  // This lifecycle owner does not render history entries or coverage.
  const { runtime } = useRecallSnapshot(mx, runtimeRevisions);
  const authority = useAuthoritativeClientConfig();
  const approval = settings.mode === 'meaning' ? settings.approval : undefined;
  const unchosen = recallUnchosen(session);
  const named = siteRecallOrigins(authority);
  const auto = unchosen && runtime?.failedChoice !== settings && named?.size;
  const sync = useClientSyncReadiness(auto && runtime?.automatic === undefined ? mx : undefined);
  const { origins, pending } = useRecallOrigins(approval?.kind === 'mindroom' || !!auto);
  useEffect(() => {
    if (!session) return;
    const currentChoice = () =>
      getRecallConsentRevision(session) === consentRevision &&
      getRecallKeywordGeneration(session) === generation &&
      hasStoredRecallLogin(mx, session);
    if (generation === null) {
      // Erasure belongs to the saved login, which can outlive this client during a switch.
      void eraseRecallKeywords(session, currentChoice).catch(() => undefined);
      return;
    }
    const current = () => !isClientDeactivated(mx) && currentChoice();
    if (!current()) return;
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
    if (runtime && runtime.failedChoice !== settings) runtime.failedChoice = undefined;
    const previous = previousApproval.get(mx);
    if (unchosen && previous === undefined) previousApproval.set(mx, null);
    if (unchosen && (!previous || previous.automatic)) return;
    const changed =
      previous &&
      (approval?.signature !== previous.signature ||
        approval.dimensions !== previous.dimensions ||
        approval.destination !== previous.destination ||
        (!previous.automatic && admissionRoom(approval) !== admissionRoom(previous)));
    if (session && (changed || (previous === null && !approval)))
      void purgeRecallVectors(session).catch(() => undefined);
    if (approved.get(mx)?.approval !== approval) approved.delete(mx);
    if (approval) previousApproval.set(mx, approval);
    else previousApproval.delete(mx);
  }, [approval, mx, runtime, session, settings, unchosen]);
  const candidate = sync === 'live' ? origins.find((url) => named?.has(url)) : undefined;
  const automatic = unchosen && !runtime?.checking ? (runtime?.automatic ?? candidate) : undefined;
  const routed =
    approval?.kind === 'custom' || origins.includes(approval?.destination ?? automatic ?? '');
  useRecallMeaning(mx, runtime, session, approval ?? automatic, routed, pending && !routed);
  return null;
}
