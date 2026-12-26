import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useAuthoritativeClientConfig } from '../config/useClientConfig';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { listSessions, subscribeToSessionStore } from '../matrix/session/sessions';
import { useRoomRoutingRevision } from '../computer/useRoomMindroomServer';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { directMindroomTransport } from '../computer/mindroomTransport';
import { purgeRecallVectors } from '../event-store/cache/eventRepository';
import { startRecallHistory, type RecallHistory } from './recallHistory';
import { createRecallMeaning, type RecallMeaning } from './recallMeaning';
import {
  getRecallSettings,
  recallSessionId,
  recallUnchosen,
  setRecallSettings,
  useRecallSettings,
  type RecallApproval,
} from './recallSettings';
import { clearRecallSettings } from './recallSettingsStorage';
import { customRecallCandidate } from './recallDirect';
import { startRecallConnection } from './recallConnection';
import { inspectRecallServer, recallRoomAdmission } from './recallServer';
import { RECALL_PROBE, RecallProviderError, type RecallProvider } from './recallProvider';
import {
  firstSiteRecallOrigin,
  hintedRecallOrigins,
  probeMindroomRecall,
  siteRecallOrigins,
} from './recallSetup';

export type RecallRuntime = {
  history: RecallHistory;
  meaning?: RecallMeaning;
  automatic?: string | false;
  worked?: boolean;
};
export const hasRecallLogin = (mx: MatrixClient, session: string) =>
  !isClientDeactivated(mx) &&
  listSessions().some(
    (login) => login.sessionId === session && login.deviceId === mx.getDeviceId()
  );
const runtimes = new WeakMap<MatrixClient, RecallRuntime>();
const revisions = new WeakMap<MatrixClient, number>();
const subscribers = new WeakMap<MatrixClient, Set<() => void>>();
const approved = new WeakMap<
  MatrixClient,
  { approval: RecallApproval; provider: RecallProvider }
>();
const previousApproval = new WeakMap<MatrixClient, RecallApproval & { automatic?: true }>();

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
export const useRecallOrigins = (discover = true) => {
  const { urls, pending } = useComputerApiUrls(discover);
  return { origins: urls.filter((url) => url.startsWith('https:')), pending };
};

type MeaningProps = {
  mx: MatrixClient;
  runtime: RecallRuntime;
  session: string;
  target: RecallApproval | string;
};
function RecallMeaningFeature({ mx, runtime, session, target }: MeaningProps) {
  const automatic = typeof target === 'string' ? target : undefined;
  const approval = typeof target === 'string' ? undefined : target;
  const [purging, setPurging] = useState<Promise<void>>();
  const { origins, pending } = useRecallOrigins(approval?.kind === 'mindroom');
  const roomId = approval?.kind === 'mindroom' ? approval.admissionRoomId : undefined;
  useRoomRoutingRevision(mx, approval?.kind === 'mindroom');
  const routeAvailable =
    !!automatic ||
    approval?.kind === 'custom' ||
    (!!approval &&
      (origins.includes(approval.destination) ||
        hintedRecallOrigins(mx).includes(approval.destination)) &&
      (!roomId || recallRoomAdmission(mx, approval.destination, roomId).current()));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const admission =
      roomId && approval ? recallRoomAdmission(mx, approval.destination, roomId) : undefined;
    let pin = approval;
    let autoAdmission: ReturnType<typeof recallRoomAdmission> | undefined;
    const authorize = () => {
      if (signal.aborted || !hasRecallLogin(mx, session)) return false;
      if (automatic)
        return (
          recallUnchosen(session) &&
          siteRecallOrigins()?.has(automatic) === true &&
          (!autoAdmission || autoAdmission.current())
        );
      const current = getRecallSettings(session);
      return current.mode === 'meaning' && current.approval === approval;
    };
    const onDrift = () => {
      if (!authorize()) return;
      if (automatic) {
        if (!purging) setPurging(purgeRecallVectors(session).catch(() => undefined));
        return;
      }
      // Drift revokes the approval even if the provider later returns the old signature.
      try {
        setRecallSettings(session, { mode: 'keywords', review: true });
      } catch {
        // Revoking an explicit pin must not hand this client a new provider.
        runtime.automatic = false;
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
    runtime.history.entries.forEach(meaning.put);
    notify(mx);
    const stop = meaning.stop;
    meaning.stop = () => {
      controller.abort();
      stop();
      notify(mx);
    };
    const unlisten = onClientDeactivate(mx, meaning.stop);
    const connect = async (checkEmbed: boolean) => {
      if (automatic && !pin) {
        await purging;
        const checked = await probeMindroomRecall(mx, automatic, signal, authorize);
        pin = checked.approval;
        if (pin.kind === 'mindroom' && pin.admissionRoomId)
          autoAdmission = recallRoomAdmission(mx, automatic, pin.admissionRoomId);
        return checked.provider;
      }
      if (!pin) throw new RecallProviderError();
      const origin = pin.destination;
      const room = autoAdmission ?? admission;
      const candidate = () =>
        inspectRecallServer(directMindroomTransport(mx, origin), origin, signal, authorize, room);
      const provider =
        pin.kind === 'custom'
          ? (retainedRecallProvider(mx, pin) ??
            (await customRecallCandidate(pin.settings).resume(pin)))
          : await (await candidate()).resume(pin);
      // Only synthetic input checks recovery after a failed POST.
      if (checkEmbed) await provider.embed('query', [RECALL_PROBE], signal, authorize);
      return provider;
    };
    const routeCurrent = () => authorize() && (!admission || admission.current());
    if (routeAvailable)
      connection = startRecallConnection(
        connect,
        routeCurrent,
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
    else if (!pending) meaning.failure(new RecallProviderError());
    return () => {
      meaning.stop();
      unlisten();
      if (runtime.meaning === meaning) runtime.meaning = undefined;
      notify(mx);
    };
  }, [approval, automatic, mx, purging, roomId, routeAvailable, runtime, session, pending]);
  return null;
}

export function RecallFeature() {
  const mx = useMatrixClient();
  const session = recallSessionId(mx);
  const settings = useRecallSettings(session);
  const { runtime } = useRecallRuntime(mx);
  const enabled = settings.mode !== 'off';
  const authority = useAuthoritativeClientConfig();
  useEffect(() => {
    if (!runtime || !session || !hasRecallLogin(mx, session) || !recallUnchosen(session)) return;
    runtime.automatic ??= firstSiteRecallOrigin();
    if (runtime.automatic) notify(mx);
  }, [authority, mx, runtime, session, settings]);
  useEffect(() => {
    if (!session || !enabled || !hasRecallLogin(mx, session)) return;
    const history = startRecallHistory(
      mx,
      session,
      () => notify(mx),
      (entry) => runtimes.get(mx)?.meaning?.put(entry),
      (key) => runtimes.get(mx)?.meaning?.remove(key)
    );
    runtimes.set(mx, { history });
    notify(mx);
    const clear = () => {
      runtimes.delete(mx);
      approved.delete(mx);
      history.stop();
      notify(mx);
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
  }, [enabled, mx, session]);
  const approval = settings.mode === 'meaning' ? settings.approval : undefined;
  const unchosen = recallUnchosen(session);
  useEffect(() => {
    const previous = previousApproval.get(mx);
    if (previous?.automatic && unchosen) return;
    if (
      session &&
      previous &&
      (!approval ||
        approval.signature !== previous.signature ||
        approval.dimensions !== previous.dimensions ||
        approval.destination !== previous.destination ||
        (!previous.automatic &&
          (approval.kind === 'mindroom' ? approval.admissionRoomId : undefined) !==
            (previous.kind === 'mindroom' ? previous.admissionRoomId : undefined)))
    )
      void purgeRecallVectors(session).catch(() => undefined);
    if (!approval || approved.get(mx)?.approval !== approval) approved.delete(mx);
    if (approval) previousApproval.set(mx, approval);
    else previousApproval.delete(mx);
  }, [approval, mx, session, unchosen]);
  const target = approval ?? (unchosen && runtime?.automatic ? runtime.automatic : undefined);
  return runtime && target && session ? (
    <RecallMeaningFeature
      key={typeof target === 'string' ? target : 'approved'}
      mx={mx}
      runtime={runtime}
      session={session}
      target={target}
    />
  ) : null;
}
