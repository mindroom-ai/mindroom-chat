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
import type { CaptureView, Destination, MeetingWatcherOptions } from './meetingCaptureState';

export type VerifiedChoice = {
  destination: Destination;
  dispatch: MeetingDispatch;
  hints?: MeetingWatcherOptions;
};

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
  { host, resolveDispatch, eligible, roomName }: MeetingOfferInputs,
  { signal, occupied, get, update }: Scope
) {
  let hints: MeetingWatcherOptions | undefined;
  let installed: { config: MeetingWatcherConfig; choices: readonly VerifiedChoice[] } | undefined;
  // A stale personal choice may never be represented as shared on this account.
  const privateIds = new Set<string>();
  let dirty = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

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
    if (watcherEnabled) cancelRetry();
    else if (hints?.enabled && !occupied()) scheduleRetry();
  };
  const check = async (
    id: string,
    caller: AbortSignal,
    dispatch?: MeetingDispatch,
    manual?: ManualCheck
  ): Promise<VerifiedChoice> => {
    if (!roomIdValid(id) || !eligible(id)) throw new Error('Ineligible conversation');
    const initialDeadline = AbortSignal.timeout(MEETING_VERIFICATION_TIMEOUT_MS);
    const bounded = AbortSignal.any([signal, caller, initialDeadline]);
    if (manual) manual.stage = { phase: 'route', outerDeadline: initialDeadline };
    const route = dispatch ?? (await resolveDispatch(id, bounded, manual !== undefined));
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
  const choices = async (source?: MeetingWatcherOptions) => {
    const checks = await Promise.allSettled(candidateIds(source).map((id) => check(id, signal)));
    return checks.flatMap((result) =>
      result.status === 'fulfilled' ? [{ ...result.value, hints: source }] : []
    );
  };
  const reset = () => {
    installed = undefined;
    return host.setWatcherConfig(OFF);
  };
  const apply = async (config: MeetingWatcherConfig) => {
    try {
      const snapshot = await host.setWatcherConfig(config);
      if (installed?.config === config) status(snapshot);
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
      if (installed) status(await reset());
      return false;
    }
    const ignored = hints?.ignored ?? [];
    const observeOnly =
      !enabled && hints?.enabled && hints.roomIds.some((id) => roomIdValid(id) && eligible(id));
    const destinations = verified.map(({ destination }) => destination);
    // The offer ID fences consent, not the native process or its opted-in episode history.
    const draft: MeetingWatcherConfig = {
      offerId: randomUuid(),
      enabled,
      ...(observeOnly && { observeOnly: true }),
      ...(host.discardAndEnd && { supportsPrivacyHold: true }),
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
    if (retry || signal.aborted || get().status?.supported === false) return;
    retry = setTimeout(() => {
      retry = undefined;
      dirty = true;
      void refresh();
    }, WATCHER_RETRY_MS);
  };
  const refresh = async (afterSession = false) => {
    if (signal.aborted) return;
    const config = installed?.config;
    if (installed && (config?.enabled || config?.observeOnly) && !hints?.enabled) {
      // Stop observing without dropping consent, the pinned choices or the saved-session IDs.
      const disabled = {
        ...config,
        enabled: false,
        ...(config.observeOnly && { observeOnly: false }),
      };
      installed.config = disabled;
      dirty = false;
      await apply(disabled).catch(() => undefined);
      return;
    }
    if ((!dirty && !(afterSession && config?.enabled)) || busy()) return;
    dirty = false;
    if (get().status?.supported === false || (!installed && !hints?.enabled)) return;
    update({ pending: true });
    try {
      const current = hints;
      const rooms = current?.enabled ? await choices(current) : [];
      if (!signal.aborted && current === hints) {
        if (occupied()) {
          dirty = true;
          return;
        }
        const ok = await configure(rooms, !!current?.enabled, current?.preferred ?? null);
        if (!ok && hints?.enabled) scheduleRetry();
      }
    } catch {
      if (hints?.enabled) scheduleRetry();
    } finally {
      update({ pending: false });
      void refresh();
    }
  };

  return {
    setWatcher: (options?: MeetingWatcherOptions) => {
      hints = options;
      cancelRetry();
      dirty = true;
      // A synchronous cleanup/re-registration is not a native opt-out.
      queueMicrotask(() => void refresh());
    },
    recheckRoom: (id: string) => {
      // Installed automatic offers must follow eligibility, even if preferences did not change.
      if (signal.aborted || !installed?.config.enabled) return;
      const offer = installed.choices.find(({ destination }) => destination.id === id);
      if (!offer || (eligible(id) && offer.dispatch.authorize())) return;
      dirty = true;
      void refresh();
    },
    start: async (roomId?: string) => {
      if (busy() || get().status?.supported === false) return;
      const current = hints;
      const manual: ManualCheck = { stage: { phase: 'route' } };
      const startedAt = performance.now();
      update({
        roomId,
        pending: true,
        issue: undefined,
        result: undefined,
        gap: false,
        discarded: false,
      });
      try {
        const rooms =
          roomId !== undefined
            ? [await check(roomId, signal, undefined, manual)]
            : await choices(current);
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
        (session.privacyWindowMs !== undefined && !config.supportsPrivacyHold) ||
        (!prompting && !(config.enabled && hints?.enabled)) ||
        hints?.ignored.includes(session.bundleId) ||
        config.ignoredBundleIds?.includes(session.bundleId)
      )
        return undefined;
      return choices.find(({ destination }) => destination.id === session.destinationId);
    },
    isCurrentChoice: (choice: VerifiedChoice, endedBundleId?: string) =>
      !!installed?.choices.includes(choice) &&
      // Turning off observation does not withdraw a consented discovery choice.
      (endedBundleId === undefined ||
        !choice.hints ||
        (hints !== undefined &&
          candidateIds(hints).includes(choice.destination.id) &&
          !hints.ignored.includes(endedBundleId))),
    reverify: async ({ destination, dispatch }: VerifiedChoice, caller: AbortSignal) =>
      (await check(destination.id, caller, dispatch)).destination,
    invalidate: (when: 'always' | 'watching' = 'always') => {
      if (when === 'always' || hints?.enabled) dirty = true;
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
