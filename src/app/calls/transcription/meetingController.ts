import { isRecord } from '../../lib/isRecord';
import {
  MEETING_CAPTURE_PENDING_EVENT,
  type ActiveMeetingSession,
  type MeetingCaptureEvent,
  type MeetingCaptureHost,
  type MeetingWatcherConfig,
} from '../../lib/meetingCaptureTypes';
import {
  AUDIO_QUEUE_LIMIT,
  startExternalCall,
  type ExternalCall,
  type ExternalCallReceipt,
} from './externalCall';
import type { MeetingDispatch } from './meetingCaptureRoute';
import type {
  CaptureProblem,
  CaptureView,
  Destination,
  MeetingWatcherOptions,
} from './meetingCaptureState';

type Stretch = Extract<MeetingCaptureEvent, { type: 'audio-stretch' }>;
type End = Extract<MeetingCaptureEvent, { type: 'session-ended' }>;
type Choice = {
  destination: Destination;
  dispatch: MeetingDispatch;
  hints?: MeetingWatcherOptions;
};
type Session = Choice & {
  native: ActiveMeetingSession;
  check: AbortController;
  held: Record<Stretch['source'], Stretch[]>;
  call?: ExternalCall;
  ended?: End;
};

const recording = (
  { native: { appName, paused }, destination }: Session,
  phase: NonNullable<CaptureView['recording']>['phase']
): CaptureView['recording'] => ({
  appName,
  paused,
  destination,
  phase: phase === 'checking' || phase === 'starting' ? phase : paused ? 'paused' : 'live',
});

const OFF = { enabled: false, destinations: [], defaultDestinationId: null } as const;
const WATCHER_RETRY_MS = 60_000;
const roomIdValid = (id: string) => /^![^\s\p{Cc}\p{Cf}]{1,254}$/u.test(id);

type Options = {
  host: MeetingCaptureHost;
  resolveDispatch: (
    roomId: string,
    signal: AbortSignal,
    explicit: boolean
  ) => Promise<MeetingDispatch | undefined>;
  eligible: (roomId: string) => boolean;
  roomName?: (roomId: string) => string | undefined;
  open: (roomId: string, threadId?: string) => void;
  showLive: (roomId: string, callId: string) => void;
  confirmDelivery: (
    roomId: string,
    receipt: ExternalCallReceipt,
    signal: AbortSignal
  ) => Promise<string | undefined>;
};

export function createMeetingController({
  host,
  resolveDispatch,
  eligible,
  roomName,
  open,
  showLive,
  confirmDelivery,
}: Options) {
  const scope = new AbortController();
  const changes = new Set<() => void>();
  let view: CaptureView = { pending: false, finishing: false, gap: false };
  let hints: MeetingWatcherOptions | undefined;
  let configured = new Map<string, Choice>();
  // A stale personal choice may never be represented as shared on this account.
  const privateIds = new Set<string>();
  let nativeConfig: MeetingWatcherConfig | undefined;
  let dirty = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let active: Session | undefined;
  let draining: ExternalCall | undefined;
  let release: Promise<void> | undefined;

  const update = (patch: Partial<CaptureView>) => {
    if (scope.signal.aborted) return;
    view = { ...view, ...patch };
    changes.forEach((change) => change());
  };
  const cancelRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };
  const status = ({
    supported,
    unsupportedReason,
    watcherEnabled,
    permissions,
  }: Awaited<ReturnType<MeetingCaptureHost['getStatus']>>) => {
    update({ status: { supported, unsupportedReason, watcherEnabled, permissions } });
    if (watcherEnabled) cancelRetry();
    else if (hints?.enabled && !occupied()) scheduleRetry();
  };
  const check = async (
    id: string,
    caller: AbortSignal,
    dispatch?: MeetingDispatch,
    explicit = false
  ): Promise<Choice> => {
    if (!roomIdValid(id) || !eligible(id)) throw new Error('Ineligible conversation');
    const signal = AbortSignal.any([scope.signal, caller, AbortSignal.timeout(12_000)]);
    const route = dispatch ?? (await resolveDispatch(id, signal, explicit));
    signal.throwIfAborted();
    if (!route?.authorize()) throw new Error('No trusted destination route');
    const result = await route.http.request(
      `/api/call-transcripts/v1/destination?${new URLSearchParams({ roomId: id })}`,
      { method: 'GET', signal, cache: 'no-store', redirect: 'error' }
    );
    signal.throwIfAborted();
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
  const choices = async (ids: readonly string[], automatic = false) => {
    const offeredHints = hints;
    const prior = automatic && nativeConfig?.enabled ? configured : undefined;
    const checks = await Promise.allSettled(
      [...new Set(ids)].slice(0, 20).map(async (id) => {
        const dispatch = prior?.get(id)?.dispatch;
        return check(id, scope.signal, dispatch?.authorize() ? dispatch : undefined);
      })
    );
    return checks.flatMap((result) =>
      result.status === 'fulfilled' ? [{ ...result.value, hints: offeredHints }] : []
    );
  };
  const turnOff = () => {
    configured.clear();
    nativeConfig = undefined;
    return host.setWatcherConfig(OFF);
  };
  const configure = async (
    rooms: readonly Choice[],
    enabled: boolean,
    preferred: string | null
  ) => {
    const usable = ({ destination: { id, personal }, dispatch, hints: source }: Choice) =>
      (!source || source === hints) &&
      eligible(id) &&
      dispatch.authorize() &&
      (personal || !privateIds.has(id));
    let verified = rooms.filter(usable);
    // Keep native episodes only when every still-authorized automatic offer has the same consent identity.
    const sameOffer =
      verified.length === configured.size &&
      verified.every(({ destination, dispatch }) => {
        const old = configured.get(destination.id);
        return (
          old?.dispatch === dispatch &&
          old.destination.label === destination.label &&
          old.destination.personal === destination.personal
        );
      });
    if (
      configured.size &&
      (!enabled || !verified.length || (nativeConfig?.enabled && !sameOffer))
    ) {
      await turnOff();
      verified = rooms.filter(usable);
    }
    if (scope.signal.aborted || occupied() || !verified.length) return false;
    const ignored = hints?.ignored ?? [];
    const observeOnly =
      !enabled && hints?.enabled && hints.roomIds.some((id) => roomIdValid(id) && eligible(id));
    const destinations = verified.map(({ destination }) => destination);
    const draft: MeetingWatcherConfig = {
      enabled,
      ...(observeOnly && { observeOnly: true }),
      destinations,
      defaultDestinationId:
        destinations.find(
          ({ id, personal }) => personal && (preferred === null || id === preferred)
        )?.id ?? null,
      ...(ignored.length > 0 && { ignoredBundleIds: ignored }),
    };
    configured = new Map(verified.map((choice) => [choice.destination.id, choice]));
    destinations.forEach(({ id, personal }) => {
      if (personal) privateIds.add(id);
    });
    nativeConfig = draft;
    status(await host.setWatcherConfig(draft));
    return true;
  };
  const occupied = () => !!active || view.finishing;
  const busy = () => view.pending || occupied() || view.prompting || scope.signal.aborted;
  const scheduleRetry = () => {
    if (retry || scope.signal.aborted || view.status?.supported === false) return;
    retry = setTimeout(() => {
      retry = undefined;
      dirty = true;
      void refreshWatcher();
    }, WATCHER_RETRY_MS);
  };
  const refreshWatcher = async (afterSession = false) => {
    if (scope.signal.aborted) return;
    if ((nativeConfig?.enabled || nativeConfig?.observeOnly) && !hints?.enabled) {
      // Stop observing immediately, without dropping active consent or the saved-session IDs.
      const offered = configured;
      const disabled = {
        ...nativeConfig,
        enabled: false,
        ...(nativeConfig.observeOnly && { observeOnly: false }),
      };
      nativeConfig = disabled;
      dirty = false;
      try {
        status(await host.setWatcherConfig(disabled));
      } catch {
        if (!scope.signal.aborted && configured === offered) await turnOff().catch(() => undefined);
      }
      return;
    }
    if ((!dirty && !(afterSession && nativeConfig?.enabled)) || busy()) return;
    dirty = false;
    if (view.status?.supported === false || (!configured.size && !hints?.enabled)) return;
    update({ pending: true });
    try {
      const current = hints;
      const rooms = current?.enabled ? await choices(current.roomIds, true) : [];
      if (!scope.signal.aborted && current === hints) {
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
      void refreshWatcher();
    }
  };

  const start = async (roomId?: string) => {
    if (busy() || view.status?.supported === false) return;
    const current = hints;
    update({ roomId, pending: true, issue: undefined, result: undefined, gap: false });
    try {
      const rooms =
        roomId !== undefined
          ? [await check(roomId, scope.signal, undefined, true)]
          : await choices(current?.roomIds ?? []);
      if (scope.signal.aborted || occupied() || (roomId === undefined && current !== hints)) return;
      if (!(await configure(rooms, false, roomId ?? current?.preferred ?? null)))
        throw new Error('No verified destinations');
      if (scope.signal.aborted) return;
      if ([...configured.values()].some(({ dispatch }) => !dispatch.authorize())) {
        throw new Error('Destination changed before the prompt');
      }
      update({ prompting: true });
      await host.requestManualPrompt();
    } catch {
      update({ issue: 'destinationsUnavailable', prompting: false });
      dirty = true;
    } finally {
      update({ pending: false });
      void refreshWatcher();
    }
  };

  const fail = (item: Session, issue: CaptureProblem) => {
    if (active !== item || scope.signal.aborted) return;
    item.call?.dispose();
    item.call = undefined;
    item.check.abort();
    item.held = { self: [], remote: [] };
    update({ issue });
    // Replacing a healthy watcher would drop native suppression for this mic episode.
    if (issue !== 'roomBusy' || !item.dispatch.authorize()) dirty = true;
    if (item.ended) {
      void end(item, item.ended);
      return;
    }
    void host.stop(item.native.sessionId).catch(async () => {
      if (active !== item) return;
      dirty = true;
      const stopped = await turnOff().catch(() => undefined);
      if (active !== item) return;
      active = undefined;
      if (stopped) status(stopped);
      update({ recording: undefined, stopping: false, issue: 'hostFailed' });
      void refreshWatcher();
    });
  };
  const admit = async (native: ActiveMeetingSession) => {
    if (active?.native.sessionId === native.sessionId) return;
    const choice = configured.get(native.destinationId);
    if (
      occupied() ||
      !choice ||
      (!view.prompting && !(nativeConfig?.enabled && hints?.enabled)) ||
      hints?.ignored.includes(native.bundleId) ||
      nativeConfig?.ignoredBundleIds?.includes(native.bundleId)
    ) {
      const incumbent = active;
      const offered = configured;
      if (view.prompting) update({ prompting: false, issue: 'destinationChanged' });
      try {
        await host.stop(native.sessionId);
      } catch {
        if (!scope.signal.aborted && active === incumbent && configured === offered) {
          if (hints?.enabled) dirty = true;
          await turnOff().catch(() => undefined);
        }
      }
      // Native has consumed its prompt even if Chat rejects the session before admission.
      if (hints?.enabled && !occupied()) dirty = true;
      void refreshWatcher();
      return;
    }
    const { destination, dispatch } = choice;
    const item: Session = {
      ...choice,
      native,
      check: new AbortController(),
      held: { self: [], remote: [] },
    };
    active = item;
    update({
      roomId: destination.id,
      prompting: false,
      issue: undefined,
      result: undefined,
      gap: false,
      recording: recording(item, 'checking'),
    });
    let fresh: Destination;
    try {
      ({ destination: fresh } = await check(destination.id, item.check.signal, dispatch));
    } catch {
      if (!item.check.signal.aborted) fail(item, 'destinationsUnavailable');
      return;
    }
    if (active !== item || item.check.signal.aborted || scope.signal.aborted) return;
    if (
      destination.personal !== fresh.personal ||
      destination.label !== fresh.label ||
      (item.ended &&
        (configured.get(destination.id)?.destination !== destination ||
          (item.hints && item.hints !== hints)))
    ) {
      fail(item, 'destinationChanged');
      return;
    }
    if (!item.ended) update({ recording: recording(item, 'starting') });
    item.call = startExternalCall({
      http: dispatch.http,
      session: item.native,
      personalOnly: destination.personal,
      onFailure: (issue = 'callFailed') => fail(item, issue),
      onGap: () => update({ gap: true }),
      onReady: (callId) => {
        if (active !== item || item.check.signal.aborted) return;
        update({ recording: recording(item, 'live') });
        showLive(destination.id, callId);
      },
    });
    if (!item.native.paused)
      for (const stretch of [...item.held.self, ...item.held.remote]) item.call.push(stretch);
    item.held = { self: [], remote: [] };
    if (item.ended) void end(item, item.ended);
  };

  const end = async (item: Session, event: End) => {
    const error =
      event.reason === 'app-exited' && event.errorCode === 'APP_EXITED'
        ? undefined
        : (event.errorCode ??
          (event.reason === 'helper-crashed'
            ? 'HELPER_CRASHED'
            : event.reason === 'permission-revoked' || event.reason === 'error'
              ? 'CAPTURE_FAILED'
              : undefined));
    const call = item.call;
    // A clean native end may flush speech before the existing admission check answers.
    if (
      !error &&
      !call &&
      !item.check.signal.aborted &&
      !item.native.paused &&
      (item.held.self.length || item.held.remote.length) &&
      configured.get(item.destination.id)?.destination === item.destination &&
      item.dispatch.authorize()
    ) {
      item.ended = event;
      update({ recording: undefined, stopping: false, finishing: true });
      return;
    }
    active = undefined;
    item.check.abort();
    draining = error ? undefined : call;
    update({
      recording: undefined,
      stopping: false,
      finishing: !!draining,
      ...(error && { issue: error }),
    });
    try {
      if (error || !call) {
        call?.dispose();
        return;
      }
      const receipt = await call.finish().finally(() => {
        draining = undefined;
      });
      if (scope.signal.aborted) return;
      if (!receipt) {
        update({ issue: 'callFailed' });
        return;
      }
      const { id, label } = item.destination;
      const eventId = item.dispatch.authorize()
        ? await confirmDelivery(id, receipt, scope.signal)
        : undefined;
      if (scope.signal.aborted) return;
      if (!eventId || !item.dispatch.authorize()) {
        update({ issue: 'deliveryUnconfirmed' });
        return;
      }
      update({ result: { destination: item.destination, eventId } });
      await host
        .notifySaved(event.sessionId, { roomId: id, destinationLabel: label, eventId })
        .catch(() => undefined);
    } catch {
      update({ issue: 'deliveryUnconfirmed' });
    } finally {
      if (call && !error) update({ finishing: false });
      void refreshWatcher(event.reason !== 'helper-crashed');
    }
  };

  const listener = (event: MeetingCaptureEvent) => {
    if (scope.signal.aborted) return;
    if (event.type === 'status') {
      status(event.status);
      return;
    }
    if (event.type === 'open-destination') {
      if (eligible(event.roomId)) open(event.roomId, event.threadId);
      return;
    }
    if (event.type === 'prompt-dismissed') {
      if (view.prompting) {
        update({ prompting: false, issue: event.errorCode });
        if (hints?.enabled) dirty = true;
        void refreshWatcher();
      }
      return;
    }
    if (event.type === 'session-started') {
      if (view.prompting && hints?.enabled) dirty = true;
      void admit(event.session);
      return;
    }
    const item = active;
    if (!item || item.native.sessionId !== event.sessionId) return;
    if (event.type === 'session-ended') {
      void end(item, event);
      return;
    }
    if (item.ended || item.check.signal.aborted) return;
    if (event.type === 'session-paused') {
      item.native = { ...item.native, paused: event.paused };
      if (event.paused) item.held = { self: [], remote: [] };
      item.call?.pause(event.paused);
      if (view.recording) update({ recording: recording(item, view.recording.phase) });
    } else if (!item.native.paused) {
      if (item.call) item.call.push(event);
      else {
        const queue = item.held[event.source];
        if (queue.length >= AUDIO_QUEUE_LIMIT) {
          queue.shift();
          update({ gap: true });
        }
        queue.push(event);
      }
    }
  };
  const warnBeforeShutdown = (event: Event) => {
    if (active || draining) event.preventDefault();
  };
  globalThis.addEventListener(MEETING_CAPTURE_PENDING_EVENT, warnBeforeShutdown);
  const unsubscribe = host.subscribe(listener);
  void host
    .getStatus()
    .then(async (snapshot) => {
      if (scope.signal.aborted) return;
      status(snapshot.activeSession && !active ? await host.setWatcherConfig(OFF) : snapshot);
    })
    .catch(() => update({ issue: 'hostFailed' }));

  return {
    get: () => view,
    subscribe: (change: () => void) => {
      changes.add(change);
      return () => {
        changes.delete(change);
      };
    },
    setWatcher: (options?: MeetingWatcherOptions) => {
      hints = options;
      cancelRetry();
      dirty = true;
      queueMicrotask(() => void refreshWatcher());
    },
    recheckRoom: (id: string) => {
      // Installed automatic offers must follow local eligibility, even if preferences did not change.
      if (scope.signal.aborted) return;
      const offer = nativeConfig?.enabled && configured.get(id);
      if (!offer || (eligible(id) && offer.dispatch.authorize())) return;
      dirty = true;
      void refreshWatcher();
    },
    start,
    control: (action: 'pause' | 'resume' | 'stop') => {
      const item = active;
      if (!item || item.ended || view.stopping) return;
      if (action === 'stop') update({ stopping: true });
      void host[action](item.native.sessionId).catch(() => fail(item, 'hostFailed'));
    },
    permission: (kind: 'microphone' | 'system-audio') => {
      if (!scope.signal.aborted)
        void host.openPermissionSettings(kind).catch(() => update({ issue: 'hostFailed' }));
    },
    open: (id: string, threadId?: string) => {
      if (!scope.signal.aborted && eligible(id)) open(id, threadId);
    },
    dispose: () => {
      if (release) return release;
      scope.abort();
      cancelRetry();
      unsubscribe();
      globalThis.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, warnBeforeShutdown);
      active?.check.abort();
      active?.call?.dispose();
      draining?.dispose();
      active = undefined;
      draining = undefined;
      configured.clear();
      changes.clear();
      release = host.setWatcherConfig(OFF).then(
        () => undefined,
        () => undefined
      );
      return release;
    },
  };
}
