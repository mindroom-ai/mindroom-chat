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
import {
  isMeetingRoomId,
  type MeetingDetectionPreference,
} from '../../preferences/meetingDetection';
import { MEETING_VERIFICATION_TIMEOUT_MS, type MeetingDispatch } from './meetingCaptureRoute';
import type {
  CaptureView,
  Destination,
  LocalWatcherStatus,
  MeetingWatcherOptions,
} from './meetingCaptureState';

type CheckedRoom = { destination: Destination; dispatch: MeetingDispatch };
// No source means explicit manual capture, not an automatic choice.
export type VerifiedChoice = CheckedRoom & { source?: 'local' | 'plugin' };
type SdkCandidate = string | VerifiedChoice;
type Verification = 'reuse' | 'verify' | 'rearm';

const OFF = { enabled: false, destinations: [], defaultDestinationId: null } as const;
const MAX_DESTINATIONS = 20;
const WATCHER_RETRY_MS = 60_000;

const sdkCandidates = (
  ids: readonly string[],
  pins: readonly VerifiedChoice[],
  coveredByLocal?: string
) => {
  const full = pins.length + Number(coveredByLocal !== undefined) >= MAX_DESTINATIONS;
  return ids.flatMap((id): SdkCandidate[] => {
    if (id === coveredByLocal) return [];
    const pin = pins.find(({ destination }) => destination.id === id);
    return pin ? [pin] : full ? [] : [id];
  });
};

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
  let localPref: MeetingDetectionPreference = { enabled: false, roomId: null };
  let localStatus: LocalWatcherStatus = { phase: 'off', roomId: null };
  let installed:
    | {
        config: MeetingWatcherConfig;
        choices: readonly VerifiedChoice[];
        hints?: MeetingWatcherOptions;
        applied?: boolean;
      }
    | undefined;
  // A stale personal choice may never be represented as shared on this account.
  const privateIds = new Set<string>();
  // Keep a native rearm pending if another verification is already in flight.
  let dirty: Verification | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let automaticPass: AbortController | undefined;

  const markDirty = (reason: Verification) => {
    if (!dirty || reason === 'rearm' || (dirty === 'reuse' && reason === 'verify')) dirty = reason;
  };
  const localRoomId = () => (localPref.enabled ? localPref.roomId : null);
  const anyEnabled = () => Boolean(localRoomId() || hints?.enabled);
  const localChoice = (choices = installed?.config.enabled ? installed.choices : []) =>
    choices.find((choice) => choice.source === 'local' && choice.destination.id === localRoomId());
  const busy = () => get().pending || occupied() || get().prompting || signal.aborted;
  const canVerify = () => !busy() && get().status?.supported === true;
  const cancelRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };
  const syncRetry = () => {
    const snapshot = get().status;
    if (signal.aborted || !snapshot?.supported || !anyEnabled()) {
      cancelRetry();
      return;
    }
    const { local, sdk } = automaticPlan(true);
    if (
      snapshot.watcherEnabled &&
      (!localRoomId() || local) &&
      sdk.every((candidate) => typeof candidate !== 'string')
    ) {
      cancelRetry();
    } else if (!retry && !occupied()) {
      retry = setTimeout(() => {
        retry = undefined;
        markDirty('reuse');
        void refresh();
      }, WATCHER_RETRY_MS);
    }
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
    if (
      supported &&
      anyEnabled() &&
      !busy() &&
      !automaticPass &&
      !retry &&
      ((!watcherEnabled && !installed?.config.enabled) || (localRoomId() && !localChoice()))
    )
      markDirty('reuse');
    syncRetry();
    if (supported && dirty && !occupied()) void refresh();
  };
  const check = async (
    id: string,
    caller: AbortSignal,
    dispatch?: MeetingDispatch,
    manual?: ManualCheck,
    explicit = manual !== undefined
  ): Promise<CheckedRoom> => {
    if (!isMeetingRoomId(id) || !eligible(id)) throw new Error('Ineligible conversation');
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
    [...new Set(source?.roomIds)].slice(0, MAX_DESTINATIONS);
  const pluginChoices = async (
    candidates: readonly SdkCandidate[],
    caller = signal
  ): Promise<VerifiedChoice[]> => {
    const checks = await Promise.allSettled(
      candidates.map(async (candidate) =>
        typeof candidate === 'string'
          ? { ...(await check(candidate, caller)), source: 'plugin' as const }
          : candidate
      )
    );
    return checks.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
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
  const usable = ({ destination: { id, personal }, dispatch }: VerifiedChoice) =>
    eligible(id) && dispatch.authorize() && (personal || !privateIds.has(id));
  const configure = async (
    rooms: readonly VerifiedChoice[],
    automatic: boolean,
    preferred: string | null,
    rearm = false
  ) => {
    const verified = rooms.filter(usable);
    if (signal.aborted || occupied()) return false;
    // Keep the helper's episode history across a local replacement or handoff to SDK hints.
    // Once observing only, the retained wire list has no corresponding admission choices.
    const retained =
      automatic &&
      !verified.length &&
      installed &&
      anyEnabled() &&
      (localRoomId() ||
        !installed.choices.length ||
        installed.choices.some(({ source }) => source === 'local'))
        ? installed.config.destinations
        : undefined;
    if (!verified.length && !retained) {
      if (installed) {
        const snapshot = await reset();
        if (!installed) status(snapshot);
      }
      return false;
    }
    const ignored = !automatic || hints?.enabled ? (hints?.ignored ?? []) : [];
    const enabled = automatic && !retained;
    const observeOnly =
      !!retained ||
      (!automatic &&
        [localRoomId(), ...(hints?.enabled ? candidateIds(hints) : [])].some(
          (id) => id !== null && isMeetingRoomId(id) && eligible(id)
        ));
    const destinations = verified.map(({ destination }) => destination);
    const draft: MeetingWatcherConfig = {
      enabled,
      ...(observeOnly && { observeOnly: true }),
      destinations: retained ?? destinations,
      defaultDestinationId:
        destinations.find(
          ({ id, personal }) => personal && (preferred === null || id === preferred)
        )?.id ?? null,
      ...(ignored.length > 0 && { ignoredBundleIds: ignored }),
    };
    // A retry must not dismiss an unchanged prompt or silently replace its route pins.
    if (
      automatic &&
      installed?.applied &&
      (!enabled || (!rearm && get().status?.watcherEnabled)) &&
      arePlainValuesEqual(draft, { ...installed.config, offerId: undefined }) &&
      installed.choices.length === verified.length &&
      installed.choices.every(
        (choice, i) => choice.source === verified[i]?.source && choice.dispatch.authorize()
      )
    ) {
      installed.hints = hints;
      return enabled;
    }
    const config = { ...draft, offerId: randomUuid() };
    installed = { config, choices: verified, hints };
    for (const { id, personal } of destinations) if (personal) privateIds.add(id);
    await apply(config);
    return verified.length > 0;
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
    dirty = undefined;
    void apply(disabled).catch(() => undefined);
    return true;
  };
  const armedOffer = () =>
    installed?.applied && installed.config.enabled && get().status?.watcherEnabled
      ? installed
      : undefined;
  const retireStaleLocal = (reuse: boolean) => {
    if (!installed?.config.enabled) return undefined;
    const local = installed.choices.find(({ source }) => source === 'local');
    if (!local || (local.destination.id === localRoomId() && usable(local))) return undefined;
    // Fence old consent without rearming from stale pins. Only a live reuse pass
    // can keep SDK choices enabled while the replacement is being verified.
    const remaining =
      reuse && armedOffer() && hints?.enabled && installed.hints === hints
        ? installed.choices.filter(({ source }) => source === 'plugin')
        : [];
    return configure(remaining, true, hints?.preferred ?? null);
  };
  const automaticPlan = (reuse: boolean) => {
    const pins = (reuse ? armedOffer()?.choices : undefined)?.filter(usable) ?? [];
    const local = localChoice(pins);
    // A local pin covers only its own room, and must never be reused as an SDK pin.
    const sdk = hints?.enabled
      ? sdkCandidates(
          candidateIds(hints).filter((id) => isMeetingRoomId(id) && eligible(id)),
          installed?.hints === hints ? pins.filter(({ source }) => source === 'plugin') : [],
          local?.destination.id
        )
      : [];
    return { local, sdk };
  };
  const refresh = async (afterSession = false) => {
    if (signal.aborted) return;
    if (afterSession && installed?.config.enabled) markDirty('rearm');
    // A last-source opt-out disarms the offer without dropping the saved transcript action.
    if (!occupied() && stopObserving()) return;
    if (!dirty || automaticPass || !canVerify()) return;
    const reason = dirty;
    dirty = undefined;
    if (!anyEnabled()) return;
    automaticPass = new AbortController();
    const caller = automaticPass.signal;
    update({});
    try {
      const retiring = retireStaleLocal(reason === 'reuse');
      if (retiring) {
        // The SDK-only handoff must be applied before deriving reuse or replacing the offer again.
        await retiring;
        if (caller.aborted || !canVerify()) {
          markDirty(reason);
          return;
        }
      }
      const current = hints;
      const id = localRoomId();
      const { local: pin, sdk } = automaticPlan(reason === 'reuse');
      const [local, plugins] = await Promise.all([
        pin ??
          (id ? check(id, caller, undefined, undefined, true).catch(() => undefined) : undefined),
        pluginChoices(sdk, caller),
      ]);
      if (signal.aborted) return;
      if (caller.aborted || current !== hints || id !== localRoomId() || !canVerify()) {
        markDirty(reason);
        return;
      }
      const rooms = local ? plugins.filter((choice) => choice.destination.id !== id) : plugins;
      if (local) rooms.unshift({ ...local, source: 'local' });
      await configure(
        rooms.slice(0, MAX_DESTINATIONS),
        true,
        local?.destination.personal ? id : (current?.preferred ?? null),
        reason === 'rearm'
      );
    } catch {
      // Failed native configuration leaves the offer unavailable, just like a failed check.
    } finally {
      syncRetry();
      automaticPass = undefined;
      update({});
      void refresh();
    }
  };
  const wake = (reason: Verification = 'verify') => {
    cancelRetry();
    markDirty(reason);
    void refresh();
  };
  const recheck = (changed?: string) => {
    if (signal.aborted) return;
    const needsRecheck = (id: string, local = false) => {
      if (changed !== undefined && id !== changed) return false;
      const choice =
        installed?.config.enabled &&
        installed.choices.find(({ destination }) => destination.id === id);
      return !choice || (local && choice.source !== 'local') || !usable(choice);
    };
    const id = localRoomId();
    if (hints?.enabled && candidateIds(hints).some((id) => needsRecheck(id))) wake();
    else if (id && needsRecheck(id, true)) wake('reuse');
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
    if (dirty || automaticPass || pending || prompting || !snapshot)
      return { phase: 'checking', roomId };
    return { phase: 'unavailable', roomId, reason: roomProblem?.(roomId) ?? 'verificationFailed' };
  };

  return {
    setWatcher: (options?: MeetingWatcherOptions) => {
      hints = options;
      cancelRetry();
      markDirty('verify');
      // A synchronous cleanup/re-registration is not a native opt-out.
      queueMicrotask(() => {
        if (signal.aborted) return;
        if (!installed?.choices.some((choice) => choice.source === 'local') && stopObserving())
          return;
        void refresh();
      });
    },
    setLocalWatcher: (pref: MeetingDetectionPreference) => {
      if (signal.aborted || arePlainValuesEqual(pref, localPref)) return;
      const previousId = localRoomId();
      localPref = pref;
      if (previousId !== localRoomId()) automaticPass?.abort();
      wake('reuse');
      update({});
    },
    getLocalWatcherStatus: (): LocalWatcherStatus => {
      const next = readLocalStatus();
      if (!arePlainValuesEqual(localStatus, next)) localStatus = next;
      return localStatus;
    },
    recheckLocalWatcher: () => {
      if (localRoomId()) wake('reuse');
    },
    recheckRoom: recheck,
    recheckWatchedRooms: () => recheck(),
    start: async (roomId?: string) => {
      if (busy() || get().status?.supported === false) return;
      const current = hints;
      const manual: ManualCheck = { stage: { phase: 'route' } };
      const startedAt = performance.now();
      update({ roomId, pending: true, issue: undefined, result: undefined, gap: false });
      automaticPass?.abort();
      try {
        const rooms =
          roomId !== undefined
            ? [await check(roomId, signal, undefined, manual)]
            : await pluginChoices(candidateIds(current));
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
        markDirty('verify');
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
        ((prompting || hints?.enabled) &&
          (hints?.ignored.includes(session.bundleId) ||
            config.ignoredBundleIds?.includes(session.bundleId)))
      )
        return undefined;
      return choices.find(
        (choice) =>
          choice.destination.id === session.destinationId &&
          (prompting ||
            (choice.source === 'local'
              ? session.destinationId === localRoomId()
              : hints?.enabled && candidateIds(hints).includes(session.destinationId)))
      );
    },
    isCurrentChoice: (choice: VerifiedChoice, endedBundleId?: string) =>
      !!installed?.choices.includes(choice) &&
      // Turning off observation does not withdraw a consented discovery choice.
      (endedBundleId === undefined ||
        choice.source !== 'plugin' ||
        (hints !== undefined &&
          candidateIds(hints).includes(choice.destination.id) &&
          !hints.ignored.includes(endedBundleId))),
    reverify: async ({ destination, dispatch }: VerifiedChoice, caller: AbortSignal) =>
      (await check(destination.id, caller, dispatch)).destination,
    invalidate: (when: 'always' | 'watching' = 'always') => {
      if (when === 'always' || anyEnabled()) markDirty('verify');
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
