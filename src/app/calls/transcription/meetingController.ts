import { isRecord } from '../../lib/isRecord';
import {
  MEETING_CAPTURE_PENDING_EVENT,
  type ActiveMeetingSession,
  type MeetingCaptureEvent,
  type MeetingCaptureHost,
  type MeetingWatcherConfig,
} from '../../lib/meetingCaptureTypes';
import { startExternalCall, type ExternalCall, type ExternalCallReceipt } from './externalCall';
import type { MeetingDispatch } from './meetingCaptureRoute';
import type {
  CaptureProblem,
  CaptureView,
  Destination,
  MeetingWatcherOptions,
} from './meetingCaptureState';

type Stretch = Extract<MeetingCaptureEvent, { type: 'audio-stretch' }>;
type Choice = { destination: Destination; dispatch: MeetingDispatch };
type Session = Choice & {
  native: ActiveMeetingSession;
  check: AbortController;
  held: Record<Stretch['source'], Stretch[]>;
  call?: ExternalCall;
};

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
  let working = false;
  let watching = false;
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
  const status = ({
    supported,
    unsupportedReason,
    watcherEnabled,
    permissions,
  }: Awaited<ReturnType<MeetingCaptureHost['getStatus']>>) => {
    update({ status: { supported, unsupportedReason, watcherEnabled, permissions } });
    if (!watcherEnabled && hints?.enabled) scheduleRetry();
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
  const choices = async (ids: readonly string[]) => {
    const checks = await Promise.allSettled(
      [...new Set(ids)].slice(0, 20).map((id) => check(id, scope.signal))
    );
    return checks.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  };
  const configure = async (
    rooms: readonly Choice[],
    enabled: boolean,
    preferred: string | null,
    ignored: readonly string[] = [],
    manual = false
  ) => {
    const verified = rooms.filter(
      ({ destination: { id, personal }, dispatch }) =>
        dispatch.authorize() && (personal || !privateIds.has(id))
    );
    const destinations = verified.map(({ destination }) => destination);
    const draft: MeetingWatcherConfig = {
      enabled: enabled && destinations.length > 0,
      destinations,
      defaultDestinationId:
        destinations.find(
          ({ id, personal }) => personal && (preferred === null || id === preferred)
        )?.id ?? null,
      ...(ignored.length > 0 && { ignoredBundleIds: ignored }),
    };
    // Replace the prior helper/config together. An outstanding prompt in the old helper cannot
    // send a late start after we reinterpret a choice (even a reused room ID).
    if (configured.size && (manual || watching || !destinations.length)) {
      configured.clear();
      watching = false;
      await host.setWatcherConfig(OFF);
    }
    if (scope.signal.aborted || active) return false;
    if (!destinations.length) return false;
    configured = new Map(verified.map((choice) => [choice.destination.id, choice]));
    destinations.forEach(({ id, personal }) => {
      if (personal) privateIds.add(id);
    });
    watching = draft.enabled;
    status(await host.setWatcherConfig(draft));
    return true;
  };
  const busy = () =>
    working || !!active || view.finishing || view.prompting || scope.signal.aborted;
  const scheduleRetry = () => {
    if (retry || scope.signal.aborted || view.status?.supported === false) return;
    retry = setTimeout(() => {
      retry = undefined;
      dirty = true;
      void refreshWatcher();
    }, WATCHER_RETRY_MS);
  };
  const refreshWatcher = async () => {
    if (!dirty || busy()) return;
    dirty = false;
    if (view.status?.supported === false || (!configured.size && !hints?.enabled)) return;
    working = true;
    update({ pending: true });
    try {
      const current = hints;
      const rooms = current?.enabled ? await choices(current.roomIds) : [];
      if (!scope.signal.aborted && !active && current === hints) {
        const ok = await configure(
          rooms,
          !!current?.enabled,
          current?.preferred ?? null,
          current?.ignored
        );
        if (!ok && current?.enabled) scheduleRetry();
      }
    } catch {
      if (hints?.enabled) scheduleRetry();
    } finally {
      working = false;
      update({ pending: false });
      void refreshWatcher();
    }
  };

  const start = async (roomId?: string) => {
    if (busy() || view.status?.supported === false) return;
    working = true;
    const current = hints;
    update({ roomId, pending: true, issue: undefined, result: undefined, gap: false });
    try {
      const rooms =
        roomId !== undefined
          ? [await check(roomId, scope.signal, undefined, true)]
          : await choices(current?.roomIds ?? []);
      if (scope.signal.aborted || active || (roomId === undefined && current !== hints)) return;
      if (
        !(await configure(
          rooms,
          false,
          roomId ?? current?.preferred ?? null,
          current?.ignored,
          true
        ))
      ) {
        update({ issue: 'destinationsUnavailable' });
        return;
      }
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
      working = false;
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
    dirty = true;
    void host.stop(item.native.sessionId).catch(async () => {
      if (active !== item) return;
      configured.clear();
      await host.setWatcherConfig(OFF).catch(() => undefined);
      if (active === item) active = undefined;
      update({ recording: undefined, issue: 'hostFailed' });
      void refreshWatcher();
    });
  };
  const admit = async (native: ActiveMeetingSession) => {
    if (active?.native.sessionId === native.sessionId) return;
    const choice = configured.get(native.destinationId);
    if (active || view.finishing || !choice) {
      if (view.prompting) update({ prompting: false, issue: 'destinationChanged' });
      try {
        await host.stop(native.sessionId);
      } catch {
        if (!scope.signal.aborted) await host.setWatcherConfig(OFF).catch(() => undefined);
      }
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
      recording: { appName: native.appName, paused: native.paused, destination, phase: 'checking' },
    });
    let fresh: Destination;
    try {
      ({ destination: fresh } = await check(destination.id, item.check.signal, dispatch));
    } catch {
      if (!item.check.signal.aborted) fail(item, 'destinationsUnavailable');
      return;
    }
    if (active !== item || item.check.signal.aborted || scope.signal.aborted) return;
    if (destination.personal !== fresh.personal || destination.label !== fresh.label) {
      fail(item, 'destinationChanged');
      return;
    }
    update({
      recording: {
        appName: native.appName,
        paused: item.native.paused,
        destination,
        phase: 'starting',
      },
    });
    item.call = startExternalCall({
      http: dispatch.http,
      session: item.native,
      personalOnly: destination.personal,
      onFailure: (issue = 'callFailed') => fail(item, issue),
      onGap: () => update({ gap: true }),
      onReady: (callId) => {
        if (active !== item || item.check.signal.aborted) return;
        update({
          recording: {
            appName: native.appName,
            paused: item.native.paused,
            destination,
            phase: item.native.paused ? 'paused' : 'live',
          },
        });
        showLive(destination.id, callId);
      },
    });
    if (!item.native.paused)
      for (const stretch of [...item.held.self, ...item.held.remote]) item.call.push(stretch);
    item.held = { self: [], remote: [] };
  };

  const end = async (
    item: Session,
    event: Extract<MeetingCaptureEvent, { type: 'session-ended' }>
  ) => {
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
    active = undefined;
    item.check.abort();
    draining = error ? undefined : call;
    update({
      recording: undefined,
      stopping: false,
      finishing: !!draining,
      ...(error && { issue: error }),
    });
    if (error || !call) {
      call?.dispose();
      void refreshWatcher();
      return;
    }
    try {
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
      update({ finishing: false });
      void refreshWatcher();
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
      if (!view.prompting && !watching && !active) {
        void host.stop(event.session.sessionId).catch(() => undefined);
        return;
      }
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
    if (item.check.signal.aborted) return;
    if (event.type === 'session-paused') {
      item.native = { ...item.native, paused: event.paused };
      if (event.paused) item.held = { self: [], remote: [] };
      item.call?.pause(event.paused);
      const recording = view.recording;
      if (recording)
        update({
          recording: {
            ...recording,
            paused: event.paused,
            phase:
              recording.phase === 'live' || recording.phase === 'paused'
                ? event.paused
                  ? 'paused'
                  : 'live'
                : recording.phase,
          },
        });
    } else if (!item.native.paused) {
      if (item.call) item.call.push(event);
      else {
        const queue = item.held[event.source];
        if (queue.length >= 8) {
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
      clearTimeout(retry);
      retry = undefined;
      dirty = true;
      queueMicrotask(() => void refreshWatcher());
    },
    start,
    control: (action: 'pause' | 'resume' | 'stop') => {
      const item = active;
      if (!item || view.stopping) return;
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
      clearTimeout(retry);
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
