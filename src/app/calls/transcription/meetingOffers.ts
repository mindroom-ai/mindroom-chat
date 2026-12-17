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
type Verification = 'reuse' | 'verify' | 'rearm';

const OFF = { enabled: false, destinations: [], defaultDestinationId: null } as const;
const WATCHER_RETRY_MS = 60_000;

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
  const localChoice = () =>
    installed?.config.enabled
      ? installed.choices.find(
          (choice) => choice.source === 'local' && choice.destination.id === localRoomId()
        )
      : undefined;
  const missingLocal = () => localRoomId() !== null && !localChoice();
  const busy = () => get().pending || occupied() || get().prompting || signal.aborted;
  const cancelRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };
  const syncRetry = () => {
    const snapshot = get().status;
    if (
      signal.aborted ||
      !snapshot?.supported ||
      !anyEnabled() ||
      (snapshot.watcherEnabled && !missingLocal() && !missingSdk())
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
      ((!watcherEnabled && !installed?.config.enabled) || missingLocal())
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
    [...new Set(source?.roomIds)].slice(0, 20);
  const pluginChoices = async (
    source?: MeetingWatcherOptions,
    caller = signal
  ): Promise<VerifiedChoice[]> => {
    if (!source) return [];
    const checks = await Promise.allSettled(candidateIds(source).map((id) => check(id, caller)));
    return checks.flatMap((result) =>
      result.status === 'fulfilled' ? [{ ...result.value, source: 'plugin' }] : []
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
  const discardStaleLocal = () => {
    if (!installed?.config.enabled || get().prompting) return;
    const local = installed.choices.find(({ source }) => source === 'local');
    if (!local) return;
    const { id } = local.destination;
    if (id === localRoomId() && eligible(id) && local.dispatch.authorize()) return;
    // Fence consent for the old room before awaiting a new verification.
    if (dirty === 'rearm') dirty = 'verify'; // The stale offer is being replaced anyway.
    const remaining =
      hints?.enabled && installed.hints === hints
        ? installed.choices.filter(({ source }) => source === 'plugin')
        : [];
    void configure(remaining, true, hints?.preferred ?? null).catch(() => undefined);
  };
  const armed = () =>
    installed?.applied && installed.config.enabled && get().status?.watcherEnabled
      ? installed
      : undefined;
  // Carry forward only the currently armed SDK pins, never explicit local ones.
  const armedSdkChoices = () => {
    const offer = armed();
    if (!offer || offer.hints !== hints) return undefined;
    const choices = offer.choices.filter(({ source }) => source === 'plugin');
    return choices.length && choices.every(usable) ? choices : undefined;
  };
  const missingSdk = () => {
    const local = localChoice()?.destination.id;
    // A local pin covers its own room while armed, but cannot stand in for distinct SDK rooms.
    return hints?.enabled && candidateIds(hints).some((id) => id !== local) && !armedSdkChoices();
  };
  const refresh = async (afterSession = false) => {
    if (signal.aborted) return;
    if (afterSession && installed?.config.enabled) markDirty('rearm');
    if (!occupied()) {
      // A last-source opt-out disarms the offer without dropping the saved transcript action.
      if (stopObserving()) return;
      discardStaleLocal();
    }
    if (!dirty || automaticPass || busy() || get().status?.supported !== true) return;
    const reason = dirty;
    dirty = undefined;
    if (!anyEnabled()) return;
    automaticPass = new AbortController();
    const caller = automaticPass.signal;
    update({});
    try {
      const current = hints;
      const id = localRoomId();
      const preservedLocal = reason === 'reuse' && armed() ? localChoice() : undefined;
      const preservedSdk = reason === 'reuse' ? armedSdkChoices() : undefined;
      const [local, plugins] = await Promise.all([
        preservedLocal && usable(preservedLocal)
          ? preservedLocal
          : id
            ? check(id, caller, undefined, undefined, true).catch(() => undefined)
            : undefined,
        current?.enabled ? (preservedSdk ?? pluginChoices(current, caller)) : [],
      ]);
      if (signal.aborted) return;
      if (
        caller.aborted ||
        current !== hints ||
        id !== localRoomId() ||
        busy() ||
        get().status?.supported !== true
      ) {
        markDirty(reason);
        return;
      }
      const rooms = local ? plugins.filter((choice) => choice.destination.id !== id) : plugins;
      if (local) rooms.unshift({ ...local, source: 'local' });
      await configure(
        rooms.slice(0, 20),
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
      // An installed local choice may have displaced an overlapping SDK route.
      const reason = localChoice() ? 'verify' : 'reuse';
      localPref = pref;
      if (previousId !== localRoomId()) automaticPass?.abort();
      wake(reason);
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
