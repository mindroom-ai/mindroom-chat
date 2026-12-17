import { recordDeepTraceEvent } from '../../diagnostics/deepTrace';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { randomUuid } from '../../lib/randomUuid';
import { isRecord } from '../../lib/isRecord';
import type {
  ActiveMeetingSession,
  MeetingCaptureHost,
  MeetingCaptureStatus,
  MeetingWatcherConfig,
} from '../../lib/meetingCaptureTypes';
import { MEETING_VERIFICATION_TIMEOUT_MS, type MeetingDispatch } from './meetingCaptureRoute';
import type {
  CaptureView,
  Destination,
  LocalMeetingWatcherPref,
  LocalWatcherStatus,
  MeetingWatcherOptions,
} from './meetingCaptureState';

type CheckedRoom = { destination: Destination; dispatch: MeetingDispatch };
export type VerifiedChoice = CheckedRoom &
  (
    | { source?: undefined } // Explicit manual capture, not an automatic choice.
    | { source: 'local' }
    | { source: 'plugin'; hints: MeetingWatcherOptions }
  );

const OFF = { enabled: false, destinations: [], defaultDestinationId: null } as const;
const WATCHER_RETRY_MS = 60_000;
const roomIdValid = (id: string) => /^![^\s\p{Cc}\p{Cf}]{1,254}$/u.test(id);

// Changing observation neither changes a pending manual choice nor grants consent.
const sameManualIntent = (before?: MeetingWatcherOptions, after?: MeetingWatcherOptions) =>
  before === after ||
  (before !== undefined &&
    after !== undefined &&
    before.preferred === after.preferred &&
    arePlainValuesEqual(before.roomIds, after.roomIds) &&
    arePlainValuesEqual(before.ignored, after.ignored));

export type MeetingOfferInputs = {
  host: MeetingCaptureHost;
  resolveDispatch: (
    roomId: string,
    signal: AbortSignal,
    explicit: boolean
  ) => Promise<MeetingDispatch | undefined>;
  eligible: (roomId: string) => boolean;
  roomName?: (roomId: string) => string | undefined;
  roomProblem?: (roomId: string) => LocalWatcherStatus['reason'];
};

type Scope = {
  signal: AbortSignal;
  occupied: () => boolean;
  get: () => CaptureView;
  update: (patch: Partial<CaptureView>) => void;
};

type ManualCheck = {
  stage: { phase: 'route' | 'request' | 'configure_or_prompt'; outerDeadline?: AbortSignal };
};

/** One account's verified offers. Discovery supplies hints, not routing or audience authority. */
export function createMeetingOffers(
  { host, resolveDispatch, eligible, roomName, roomProblem }: MeetingOfferInputs,
  { signal, occupied, get, update }: Scope
) {
  let hints: MeetingWatcherOptions | undefined;
  let localPref: LocalMeetingWatcherPref = { enabled: false, roomId: null };
  let localStatus: LocalWatcherStatus = { phase: 'off', roomId: null };
  let installed:
    | { config: MeetingWatcherConfig; choices: readonly VerifiedChoice[]; applied?: boolean }
    | undefined;
  // A stale personal choice may never be represented as shared on this account.
  const privateIds = new Set<string>();
  let dirty = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const localRoomId = () => (localPref.enabled ? localPref.roomId : null);
  const anyEnabled = () => Boolean(localRoomId() || hints?.enabled);
  const localChoice = () =>
    installed?.config.enabled &&
    installed.choices.find(
      (choice) => choice.source === 'local' && choice.destination.id === localRoomId()
    );
  const busy = () => get().pending || occupied() || get().prompting || signal.aborted;
  const cancelRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };
  const status = (snapshot: MeetingCaptureStatus) => {
    if (signal.aborted) return;
    const { supported, unsupportedReason, watcherEnabled, permissions } = snapshot;
    const { issue } = get();
    const permissionRestored =
      (issue === 'MICROPHONE_DENIED' && permissions.microphone === 'granted') ||
      (issue === 'SYSTEM_AUDIO_DENIED' && permissions.systemAudio === 'granted');
    update({
      status: { supported, unsupportedReason, watcherEnabled, permissions },
      ...(permissionRestored && { issue: undefined }),
    });
    const missingLocal = localRoomId() !== null && !localChoice();
    if (!supported || (watcherEnabled && !missingLocal)) cancelRetry();
    else if (anyEnabled() && !occupied()) {
      if (!get().pending && !retry && (!installed?.config.enabled || missingLocal)) dirty = true;
      scheduleRetry();
    }
    if (supported && dirty && !occupied()) void refresh();
  };
  const check = async (
    id: string,
    caller: AbortSignal,
    dispatch?: MeetingDispatch,
    manual?: ManualCheck,
    explicit = manual !== undefined
  ): Promise<CheckedRoom> => {
    if (!roomIdValid(id) || !eligible(id)) throw new Error('Ineligible conversation');
    const initialDeadline = AbortSignal.timeout(MEETING_VERIFICATION_TIMEOUT_MS);
    const bounded = AbortSignal.any([signal, caller, initialDeadline]);
    if (manual) manual.stage = { phase: 'route', outerDeadline: initialDeadline };
    const route = dispatch ?? (await resolveDispatch(id, bounded, explicit));
    bounded.throwIfAborted();
    if (!route?.authorize()) throw new Error('No trusted destination route');
    // Matrix discovery and the read are already bounded by the transport, even after consent.
    const outerDeadline = route.usesMatrixVerification ? undefined : initialDeadline;
    if (manual) manual.stage = { phase: 'request', outerDeadline };
    const requestSignal = outerDeadline ? bounded : AbortSignal.any([signal, caller]);
    const result = await route.http.request(
      `/api/call-transcripts/v1/destination?${new URLSearchParams({ roomId: id })}`,
      { method: 'GET', signal: requestSignal, cache: 'no-store', redirect: 'error' }
    );
    requestSignal.throwIfAborted();
    if (
      !route.authorize() ||
      !eligible(id) ||
      !isRecord(result) ||
      result.id !== id ||
      typeof result.label !== 'string' ||
      typeof result.isPersonalAssistant !== 'boolean'
    ) {
      throw new Error('Unverified destination');
    }
    const name = result.label === id ? (roomName?.(id) ?? id) : result.label;
    const label = Array.from(name.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim())
      .slice(0, 80)
      .join('');
    return {
      destination: { id, label: label || id.slice(0, 80), personal: result.isPersonalAssistant },
      dispatch: route,
    };
  };
  const candidateIds = (source?: MeetingWatcherOptions) =>
    [...new Set(source?.roomIds)].slice(0, 20);
  const pluginChoices = async (source?: MeetingWatcherOptions): Promise<VerifiedChoice[]> => {
    if (!source) return [];
    const checks = await Promise.allSettled(candidateIds(source).map((id) => check(id, signal)));
    return checks.flatMap((result) =>
      result.status === 'fulfilled' ? [{ ...result.value, source: 'plugin', hints: source }] : []
    );
  };
  const reset = () => {
    installed = undefined;
    return host.setWatcherConfig(OFF);
  };
  const apply = async (config: MeetingWatcherConfig) => {
    try {
      const snapshot = await host.setWatcherConfig(config);
      if (installed?.config === config) {
        installed.applied = true;
        status(snapshot);
      }
    } catch (error) {
      if (!signal.aborted && installed?.config === config) await reset().catch(() => undefined);
      throw error;
    }
  };
  const configure = async (
    rooms: readonly VerifiedChoice[],
    enabled: boolean,
    preferred: string | null
  ) => {
    const usable = ({ destination: { id, personal }, dispatch }: VerifiedChoice) =>
      eligible(id) && dispatch.authorize() && (personal || !privateIds.has(id));
    const verified = rooms.filter(usable);
    if (signal.aborted || occupied()) return false;
    if (!verified.length) {
      if (installed) {
        const snapshot = await reset();
        if (!installed) status(snapshot);
      }
      return false;
    }
    const ignored = hints?.enabled ? hints.ignored : [];
    const observeOnly =
      !enabled &&
      [localRoomId(), ...(hints?.enabled ? candidateIds(hints) : [])].some(
        (id) => id !== null && roomIdValid(id) && eligible(id)
      );
    const destinations = verified.map(({ destination }) => destination);
    // The offer ID fences consent, not the native process or its opted-in episode history.
    const draft: MeetingWatcherConfig = {
      offerId: randomUuid(),
      enabled,
      ...(observeOnly && { observeOnly: true }),
      destinations,
      defaultDestinationId:
        destinations.find(
          ({ id, personal }) => personal && (preferred === null || id === preferred)
        )?.id ?? null,
      ...(ignored.length > 0 && { ignoredBundleIds: ignored }),
    };
    installed = { config: draft, choices: verified };
    for (const { id, personal } of destinations) if (personal) privateIds.add(id);
    await apply(draft);
    return true;
  };
  const scheduleRetry = () => {
    if (retry || signal.aborted || get().status?.supported !== true) return;
    retry = setTimeout(() => {
      retry = undefined;
      dirty = true;
      void refresh();
    }, WATCHER_RETRY_MS);
  };
  const stopObserving = () => {
    const config = installed?.config;
    if (!installed || !(config?.enabled || config?.observeOnly) || anyEnabled()) return false;
    // Keep native consent and the pins of any already admitted session.
    const disabled = {
      ...config,
      enabled: false,
      ...(config.observeOnly && { observeOnly: false }),
    };
    installed.config = disabled;
    dirty = false;
    void apply(disabled).catch(() => undefined);
    return true;
  };
  const discardStaleLocal = () => {
    if (!installed?.config.enabled || get().prompting) return;
    const local = installed.choices.find(({ source }) => source === 'local');
    if (!local) return;
    const { id } = local.destination;
    if (id === localRoomId() && eligible(id) && local.dispatch.authorize()) return;
    // Fence consent for the old room before awaiting a new verification.
    const remaining = hints?.enabled
      ? installed.choices.filter(({ source }) => source === 'plugin')
      : [];
    void configure(remaining, true, hints?.preferred ?? null).catch(() => undefined);
  };
  const refresh = async (afterSession = false) => {
    if (signal.aborted) return;
    if (!occupied()) {
      discardStaleLocal();
      if (stopObserving()) return;
    }
    if (
      (!dirty && !(afterSession && installed?.config.enabled)) ||
      busy() ||
      get().status?.supported !== true
    )
      return;
    dirty = false;
    if (!installed && !anyEnabled()) return;
    update({ pending: true });
    try {
      const current = hints;
      const id = localRoomId();
      const [local, plugins] = await Promise.all([
        id ? check(id, signal, undefined, undefined, true).catch(() => undefined) : undefined,
        current?.enabled ? pluginChoices(current) : [],
      ]);
      if (signal.aborted || current !== hints || id !== localRoomId()) return;
      if (occupied() || get().status?.supported !== true) {
        dirty = true;
        return;
      }
      const rooms = local ? plugins.filter((choice) => choice.destination.id !== id) : plugins;
      if (local) rooms.unshift({ ...local, source: 'local' });
      const ok = await configure(
        rooms.slice(0, 20),
        true,
        local?.destination.personal ? id : (current?.preferred ?? null)
      );
      if (!ok || (localRoomId() && !localChoice())) scheduleRetry();
    } catch {
      if (anyEnabled()) scheduleRetry();
    } finally {
      update({ pending: false });
      void refresh();
    }
  };
  const wake = () => {
    cancelRetry();
    dirty = true;
    void refresh();
  };
  const needsRecheck = (id: string) => {
    const offer =
      installed?.config.enabled &&
      installed.choices.find(({ destination }) => destination.id === id);
    if (id === localRoomId() && (!offer || offer.source !== 'local')) return true;
    return offer
      ? !eligible(id) || !offer.dispatch.authorize()
      : hints?.enabled && candidateIds(hints).includes(id);
  };

  const readLocalStatus = (): LocalWatcherStatus => {
    const { enabled, roomId } = localPref;
    if (!enabled) return { phase: 'off', roomId };
    if (!roomId) return { phase: 'noRoom', roomId };
    const { status: snapshot, pending, prompting } = get();
    if (snapshot?.supported === false)
      return { phase: 'unavailable', roomId, reason: 'unsupported' };
    const choice = installed?.applied && snapshot?.watcherEnabled && localChoice();
    if (choice) return { phase: 'ready', roomId, destination: choice.destination };
    if (dirty || pending || prompting || !snapshot) return { phase: 'checking', roomId };
    return { phase: 'unavailable', roomId, reason: roomProblem?.(roomId) ?? 'verificationFailed' };
  };

  return {
    setWatcher: (options?: MeetingWatcherOptions) => {
      hints = options;
      cancelRetry();
      dirty = true;
      // A synchronous cleanup/re-registration is not a native opt-out.
      queueMicrotask(() => {
        if (signal.aborted) return;
        if (!installed?.choices.some((choice) => choice.source === 'local') && stopObserving())
          return;
        void refresh();
      });
    },
    setLocalWatcher: (pref: LocalMeetingWatcherPref) => {
      if (signal.aborted || arePlainValuesEqual(pref, localPref)) return;
      localPref = pref;
      wake();
      update({});
    },
    getLocalWatcherStatus: (): LocalWatcherStatus => {
      const next = readLocalStatus();
      if (!arePlainValuesEqual(localStatus, next)) localStatus = next;
      return localStatus;
    },
    recheckLocalWatcher: () => {
      if (localRoomId()) wake();
    },
    recheckRoom: (id: string) => {
      if (!signal.aborted && needsRecheck(id)) wake();
    },
    recheckWatchedRooms: () => {
      if ([localRoomId(), ...candidateIds(hints)].some((id) => id && needsRecheck(id))) wake();
    },
    start: async (roomId?: string) => {
      if (busy() || get().status?.supported === false) return;
      const current = hints;
      const manual: ManualCheck = { stage: { phase: 'route' } };
      const startedAt = performance.now();
      update({ roomId, pending: true, issue: undefined, result: undefined, gap: false });
      try {
        const rooms =
          roomId !== undefined
            ? [await check(roomId, signal, undefined, manual)]
            : await pluginChoices(current);
        if (
          signal.aborted ||
          occupied() ||
          (roomId === undefined && !sameManualIntent(current, hints))
        )
          return;
        manual.stage = { phase: 'configure_or_prompt' };
        if (!(await configure(rooms, false, roomId ?? current?.preferred ?? null)))
          throw new Error('No verified destinations');
        if (signal.aborted) return;
        if (!installed || installed.choices.some(({ dispatch }) => !dispatch.authorize()))
          throw new Error('Destination changed before the prompt');
        update({ prompting: true });
        await host.requestManualPrompt();
      } catch (error) {
        if (roomId !== undefined && !signal.aborted) {
          const status = error instanceof MindroomServerError ? error.status : 0;
          recordDeepTraceEvent('calls.meeting.manual_verification_failed', {
            elapsed_ms: Math.round(performance.now() - startedAt),
            [manual.stage.phase]: true,
            outer_deadline_expired: manual.stage.outerDeadline?.aborted ?? null,
            ...(status > 0 && { http_status: status }),
          });
        }
        update({ issue: 'destinationsUnavailable', prompting: false });
        dirty = true;
      } finally {
        update({ pending: false });
        void refresh();
      }
    },
    offerId: () => installed?.config.offerId,
    match: (session: ActiveMeetingSession, prompting: boolean) => {
      if (!installed) return undefined;
      const { config, choices } = installed;
      if (
        session.offerId !== config.offerId ||
        (!prompting && !(config.enabled && anyEnabled())) ||
        (hints?.enabled &&
          (hints.ignored.includes(session.bundleId) ||
            config.ignoredBundleIds?.includes(session.bundleId)))
      )
        return undefined;
      return choices.find(
        (choice) =>
          choice.destination.id === session.destinationId &&
          (prompting ||
            (choice.source === 'local' ? choice.destination.id === localRoomId() : hints?.enabled))
      );
    },
    isCurrentChoice: (choice: VerifiedChoice, endedBundleId?: string) =>
      !!installed?.choices.includes(choice) &&
      // Turning off observation does not withdraw a consented discovery choice.
      (endedBundleId === undefined ||
        choice.source !== 'plugin' ||
        (hints !== undefined &&
          candidateIds(hints).includes(choice.destination.id) &&
          !(hints.enabled && hints.ignored.includes(endedBundleId)))),
    reverify: async ({ destination, dispatch }: VerifiedChoice, caller: AbortSignal) =>
      (await check(destination.id, caller, dispatch)).destination,
    invalidate: (when: 'always' | 'watching' = 'always') => {
      if (when === 'always' || anyEnabled()) dirty = true;
    },
    status,
    refresh,
    reset,
    dispose: async () => {
      cancelRetry();
      await reset().catch(() => undefined);
    },
  };
}
