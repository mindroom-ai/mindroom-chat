import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { getActiveSession, subscribeToSessionStore } from '../matrix/session/sessions';
import { useOpenIdBinding } from '../computer/useAgentServers';
import { useRoomRoutingRevision } from '../computer/useRoomMindroomServer';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { directMindroomTransport } from '../computer/mindroomTransport';
import { purgeRecallVectors } from '../event-store/cache/eventRepository';
import { startRecallHistory, type RecallHistory } from './recallHistory';
import { createRecallMeaning, type RecallMeaning } from './recallMeaning';
import {
  getRecallSettings,
  recallSessionId,
  setRecallSettings,
  useRecallSettings,
  type RecallApproval,
} from './recallSettings';
import { clearRecallSettings } from './recallSettingsStorage';
import { customRecallCandidate } from './recallDirect';
import { startRecallConnection } from './recallConnection';
import { inspectRecallServer, recallRoomAdmission } from './recallServer';
import { RECALL_PROBE, RecallProviderError, type RecallProvider } from './recallProvider';

export type RecallRuntime = { history: RecallHistory; meaning?: RecallMeaning };
const runtimes = new WeakMap<MatrixClient, RecallRuntime>();
const revisions = new WeakMap<MatrixClient, number>();
const subscribers = new WeakMap<MatrixClient, Set<() => void>>();
const approved = new WeakMap<
  MatrixClient,
  { approval: RecallApproval; provider: RecallProvider }
>();
const previousApproval = new WeakMap<MatrixClient, RecallApproval>();

const notify = (client: MatrixClient) => {
  revisions.set(client, (revisions.get(client) ?? 0) + 1);
  subscribers.get(client)?.forEach((fn) => fn());
};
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
export const useRecallRuntime = (client: MatrixClient) => {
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
    () => revisions.get(client) ?? 0,
    () => 0
  );
  return { runtime: runtimes.get(client), revision };
};

/** Route discovery is shared with account services, but a discovered origin is not consent. */
export const useRecallOrigins = () => {
  const { urls, pending } = useComputerApiUrls();
  return { origins: urls.filter((url) => url.startsWith('https:')), pending };
};

function RecallMeaningFeature({
  mx,
  runtime,
  session,
  approval,
}: {
  mx: MatrixClient;
  runtime: RecallRuntime;
  session: string;
  approval: RecallApproval;
}) {
  const { origins, pending } = useRecallOrigins();
  const roomId = approval.kind === 'mindroom' ? approval.admissionRoomId : undefined;
  const bound = useOpenIdBinding(!!roomId);
  useRoomRoutingRevision(mx, !!roomId);
  const routeAvailable =
    approval.kind === 'custom' ||
    (origins.includes(approval.destination) &&
      (!roomId ||
        (bound === true && recallRoomAdmission(mx, approval.destination, roomId).current())));
  const waiting = pending || (!!roomId && bound === undefined);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const admission = roomId ? recallRoomAdmission(mx, approval.destination, roomId) : undefined;
    const authorize = () => {
      const current = getRecallSettings(session);
      return (
        !signal.aborted &&
        !isClientDeactivated(mx) &&
        runtimes.get(mx) === runtime &&
        current.mode === 'meaning' &&
        current.approval === approval
      );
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
    const meaning = createRecallMeaning(
      mx,
      session,
      runtime.history,
      authorize,
      () => notify(mx),
      onDrift,
      {
        failed: (error) => connection?.failed(error),
        succeeded: () => connection?.succeeded(),
        request: () => connection?.request(),
      }
    );
    runtime.meaning = meaning;
    runtime.history.entries.forEach((entry) => {
      if (!entry.encrypted) meaning.put(entry);
    });
    notify(mx);
    const stop = () => {
      controller.abort();
      meaning.stop();
    };
    const unlisten = onClientDeactivate(mx, stop);
    const resume = async () => {
      if (approval.kind === 'custom')
        return (
          retainedRecallProvider(mx, approval) ??
          customRecallCandidate(approval.settings).resume(approval)
        );
      const route = directMindroomTransport(mx, approval.destination);
      if (!route) throw new RecallProviderError();
      return (
        await inspectRecallServer(route, approval.destination, signal, authorize, admission)
      ).resume(approval);
    };
    const connect = async (checkEmbed: boolean) => {
      const provider = await resume();
      // A failed POST might be a permanent CORS or endpoint error. Check with synthetic input,
      // not repeated disclosure of the user's query or history.
      if (checkEmbed) await provider.embed('query', [RECALL_PROBE], signal, authorize);
      return provider;
    };
    const routeCurrent = () => authorize() && (!admission || admission.current());
    if (routeAvailable)
      connection = startRecallConnection(
        connect,
        routeCurrent,
        meaning.ready,
        meaning.failure,
        signal
      );
    else if (!waiting) meaning.failure(new RecallProviderError());
    return () => {
      stop();
      unlisten();
      if (runtime.meaning === meaning) runtime.meaning = undefined;
      notify(mx);
    };
  }, [approval, mx, roomId, routeAvailable, runtime, session, waiting]);
  return null;
}

export function RecallFeature() {
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const { runtime } = useRecallRuntime(mx);
  const enabled = settings.mode !== 'off';
  useEffect(() => {
    const isActive = () => {
      const active = getActiveSession();
      return active?.sessionId === session && active?.deviceId === mx.getDeviceId();
    };
    if (!session || !enabled || isClientDeactivated(mx) || !isActive()) return;
    const history = startRecallHistory(
      mx,
      session,
      () => notify(mx),
      (entry) => runtimes.get(mx)?.meaning?.put(entry),
      (key) => runtimes.get(mx)?.meaning?.remove(key)
    );
    const running = { history };
    runtimes.set(mx, running);
    notify(mx);
    const clear = () => {
      if (runtimes.get(mx) !== running) return;
      runtimes.delete(mx);
      approved.delete(mx);
      history.stop();
      notify(mx);
    };
    const unlisten = onClientDeactivate(mx, clear);
    const unsubscribe = subscribeToSessionStore(() => {
      if (!isActive()) clear();
    });
    return () => {
      unsubscribe();
      unlisten();
      clear();
    };
  }, [enabled, mx, session]);
  const approval = settings.mode === 'meaning' ? settings.approval : undefined;
  useEffect(() => {
    const previous = previousApproval.get(mx);
    if (
      session &&
      previous &&
      (!approval ||
        approval.signature !== previous.signature ||
        approval.dimensions !== previous.dimensions ||
        approval.destination !== previous.destination ||
        (approval.kind === 'mindroom' ? approval.admissionRoomId : undefined) !==
          (previous.kind === 'mindroom' ? previous.admissionRoomId : undefined))
    )
      void purgeRecallVectors(session).catch(() => undefined);
    if (!approval || approved.get(mx)?.approval !== approval) approved.delete(mx);
    if (approval) previousApproval.set(mx, approval);
    else previousApproval.delete(mx);
  }, [approval, mx, session]);
  return runtime && approval && session ? (
    <RecallMeaningFeature mx={mx} runtime={runtime} session={session} approval={approval} />
  ) : null;
}
