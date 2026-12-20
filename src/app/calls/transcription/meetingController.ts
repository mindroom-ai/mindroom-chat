import {
  MEETING_CAPTURE_PENDING_EVENT,
  type ActiveMeetingSession,
  type MeetingCaptureEvent,
  type MeetingCompletionStage,
} from '../../lib/meetingCaptureTypes';
import { untilAborted } from '../../lib/mindroomRequestError';
import { startExternalCall, type ExternalCall, type ExternalCallReceipt } from './externalCall';
import type {
  CaptureProblem,
  CaptureView,
  Destination,
  RoomCaptureView,
} from './meetingCaptureState';
import { createMeetingOffers, type MeetingOfferInputs, type VerifiedChoice } from './meetingOffers';
import { createMeetingSpool, sweepMeetingSpool, type MeetingSpool } from './meetingSpool';

type End = Extract<MeetingCaptureEvent, { type: 'session-ended' }>;
type Session = {
  choice: VerifiedChoice;
  native: ActiveMeetingSession;
  check: AbortController;
  spool: MeetingSpool;
  resumeAfter?: number;
  stoppedAt?: number;
  earlyTimer?: ReturnType<typeof setTimeout>;
  confirming?: boolean;
  call?: ExternalCall;
  ended?: End;
};

const recording = (
  { native: { appName, paused }, choice: { destination } }: Session,
  phase: NonNullable<CaptureView['recording']>['phase']
): CaptureView['recording'] => ({
  appName,
  paused,
  destination,
  phase: phase === 'checking' || phase === 'starting' ? phase : paused ? 'paused' : 'live',
});

type Options = MeetingOfferInputs & {
  open: (roomId: string, threadId?: string) => void;
  showLive: (roomId: string, callId: string) => void;
  confirmDelivery: (
    roomId: string,
    receipt: ExternalCallReceipt,
    signal: AbortSignal
  ) => Promise<string | undefined>;
};

export function createMeetingController({ open, showLive, confirmDelivery, ...inputs }: Options) {
  const { host, eligible } = inputs;
  const scope = new AbortController();
  const changes = new Set<() => void>();
  let view: RoomCaptureView = { pending: false, finishing: false, gap: false };
  let active: Session | undefined;
  let draining: Session | undefined;
  let release: Promise<void> | undefined;

  const update = (patch: Partial<RoomCaptureView>) => {
    if (scope.signal.aborted) return;
    view = {
      ...view,
      ...(patch.pending || patch.recording ? { dismissed: undefined, empty: undefined } : {}),
      ...patch,
    };
    changes.forEach((change) => {
      try {
        change();
      } catch {
        /* An observer cannot interrupt capture cleanup. */
      }
    });
  };
  const occupied = () => !!active || view.finishing;
  const offers = createMeetingOffers(inputs, {
    signal: scope.signal,
    occupied,
    get: () => view,
    update,
  });

  const owns = (item: Session) => !scope.signal.aborted && (active === item || draining === item);
  const progress = (stage: NonNullable<RoomCaptureView['progress']>['stage']) => ({
    stage,
    since: view.progress?.since ?? Date.now(),
  });
  const markStopping = () => {
    if (!view.stopping) update({ stopping: true, progress: progress('stopping') });
  };
  const nativeCompletion = (item: Session, stage: MeetingCompletionStage) => {
    try {
      void host.updateCompletion?.(item.native.sessionId, stage).catch(() => undefined);
    } catch {
      /* Native presentation must not interrupt transcript delivery or cleanup. */
    }
  };
  const gap = (item: Session) => {
    if (owns(item)) update({ gap: true });
  };
  const destroy = (item: Session) => {
    clearTimeout(item.earlyTimer);
    item.check.abort();
    if (item.call) item.call.dispose();
    else {
      const dropped = item.spool.hasPending();
      item.spool.close();
      if (dropped) gap(item);
    }
  };
  const fail = (item: Session, issue: CaptureProblem) => {
    if (!owns(item) || item.check.signal.aborted) return;
    destroy(item);
    update({ issue });
    if (active !== item) return;
    // Replacing a healthy watcher would drop native suppression for this mic episode.
    if (issue !== 'roomBusy' || !item.choice.dispatch.authorize()) offers.invalidate();
    if (item.ended) {
      void end(item, item.ended);
      return;
    }
    void host.stop(item.native.sessionId).catch(async () => {
      if (active !== item) return;
      offers.invalidate();
      const stopped = await offers.reset().catch(() => undefined);
      if (active !== item) return;
      active = undefined;
      if (stopped) offers.status(stopped);
      update({ recording: undefined, stopping: false, progress: undefined, issue: 'hostFailed' });
      void offers.refresh();
    });
  };
  const admit = async (native: ActiveMeetingSession) => {
    if (active?.native.sessionId === native.sessionId) return;
    const choice = offers.match(native, !!view.prompting);
    const stale = native.offerId !== offers.offerId();
    if (occupied() || !choice) {
      const incumbent = active;
      if (!stale && view.prompting) update({ prompting: false, issue: 'destinationChanged' });
      try {
        await host.stop(native.sessionId, true);
      } catch {
        // Never let a stale start (including a rejected Stop) consume a newer offer.
        if (
          !stale &&
          !scope.signal.aborted &&
          active === incumbent &&
          offers.offerId() === native.offerId
        ) {
          offers.invalidate('watching');
          if (view.prompting) update({ prompting: false, issue: 'hostFailed' });
          await offers.reset().catch(() => undefined);
        }
      }
      // Native has consumed its prompt even if Chat rejects the session before admission.
      void offers.refresh(!stale && !occupied());
      return;
    }
    const { destination, dispatch } = choice;
    const item: Session = {
      choice,
      native,
      check: new AbortController(),
      spool: createMeetingSpool(native, () => gap(item)),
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
    if (item.check.signal.aborted) return;
    let fresh: Destination;
    try {
      fresh = await offers.reverify(choice, item.check.signal);
    } catch {
      if (!item.check.signal.aborted) fail(item, 'destinationsUnavailable');
      return;
    }
    if (active !== item || item.check.signal.aborted || scope.signal.aborted) return;
    if (
      !dispatch.authorize() ||
      destination.personal !== fresh.personal ||
      destination.label !== fresh.label ||
      (item.ended && !offers.isCurrentChoice(choice, native.bundleId))
    ) {
      fail(item, 'destinationChanged');
      return;
    }
    if (!item.ended) update({ recording: recording(item, 'starting') });
    if (!owns(item) || item.check.signal.aborted) return;
    clearTimeout(item.earlyTimer);
    item.call = startExternalCall({
      http: dispatch.http,
      session: item.native,
      personalOnly: destination.personal,
      authorize: dispatch.authorize,
      spool: item.spool,
      resumeAfter: item.resumeAfter,
      onFailure: (issue) => fail(item, issue),
      onGap: () => gap(item),
      onReady: (callId) => {
        if (active !== item || item.ended || item.check.signal.aborted || scope.signal.aborted)
          return;
        update({ recording: recording(item, 'live') });
        if (active === item && !item.check.signal.aborted && dispatch.authorize())
          showLive(destination.id, callId);
      },
    });
    if (item.ended) void end(item, item.ended);
  };

  const end = async (item: Session, event: End) => {
    if (active !== item || scope.signal.aborted) return;
    item.stoppedAt ??= Date.now();
    const helperCrashed = event.reason === 'helper-crashed';
    const error =
      event.reason === 'app-exited' && event.errorCode === 'APP_EXITED'
        ? undefined
        : (event.errorCode ??
          (helperCrashed
            ? 'HELPER_CRASHED'
            : event.reason === 'permission-revoked' || event.reason === 'error'
              ? 'CAPTURE_FAILED'
              : undefined));
    const call = item.check.signal.aborted ? undefined : item.call;
    const { destination, dispatch } = item.choice;
    // A clean native end may flush speech before the existing admission check answers.
    if (
      !error &&
      !call &&
      !item.check.signal.aborted &&
      !item.native.paused &&
      item.spool.hasPending() &&
      offers.isCurrentChoice(item.choice) &&
      dispatch.authorize()
    ) {
      if (item.ended) return;
      item.ended = event;
      item.earlyTimer = setTimeout(() => fail(item, 'callFailed'), 30_000);
      update({
        recording: undefined,
        stopping: false,
        finishing: true,
        progress: progress('sending'),
      });
      return;
    }
    if (error || !call) destroy(item);
    active = undefined;
    draining = !error && call ? item : undefined;
    update({
      recording: undefined,
      stopping: false,
      finishing: !!draining,
      progress: draining ? progress('sending') : undefined,
      // The native crash end precedes its status event; refresh must not reuse an armed offer.
      ...(helperCrashed && view.status && { status: { ...view.status, watcherEnabled: false } }),
      ...(error && { issue: error }),
    });
    let terminal: Exclude<MeetingCompletionStage, 'preparing'> | undefined = error
      ? undefined
      : call || view.issue
        ? 'failed'
        : 'empty';
    try {
      if (error || !call || !owns(item)) return;
      const receipt = await call.finish(item.stoppedAt);
      if (!owns(item) || item.check.signal.aborted || !receipt) return;
      item.confirming = true;
      if (receipt === 'empty') {
        terminal = 'empty';
        return;
      }
      terminal = 'unconfirmed';
      update({ progress: progress('preparing') });
      if (!owns(item)) return;
      nativeCompletion(item, 'preparing');
      const { id, label } = destination;
      const eventId = dispatch.authorize()
        ? await untilAborted(confirmDelivery(id, receipt, item.check.signal), scope.signal)
        : undefined;
      if (!owns(item)) return;
      if (!eventId || item.check.signal.aborted || !dispatch.authorize()) {
        if (!view.issue) update({ issue: 'deliveryUnconfirmed' });
        return;
      }
      update({ result: { destination, eventId }, progress: undefined });
      if (!owns(item) || item.check.signal.aborted || !dispatch.authorize()) return;
      terminal = undefined;
      await host
        .notifySaved(event.sessionId, {
          roomId: id,
          destinationLabel: label,
          eventId,
          ...(view.gap && { partial: true }),
        })
        .catch(() => undefined);
    } catch {
      if (owns(item) && !view.issue) update({ issue: 'deliveryUnconfirmed' });
    } finally {
      if (!scope.signal.aborted) {
        if (terminal) nativeCompletion(item, terminal);
        const empty = terminal === 'empty';
        if (draining === item) {
          draining = undefined;
          update({ finishing: false, progress: undefined, ...(empty && { empty: true }) });
        } else if (empty) update({ empty: true });
        void offers.refresh(!helperCrashed);
      }
    }
  };

  const listener = (event: MeetingCaptureEvent) => {
    if (scope.signal.aborted) return;
    if (event.type === 'status') {
      offers.status(event.status);
      return;
    }
    if (event.type === 'open-destination') {
      if (!eligible(event.roomId)) return;
      if (view.result?.destination.id === event.roomId && view.result.eventId === event.threadId)
        update({ dismissed: true });
      open(event.roomId, event.threadId);
      return;
    }
    if (event.type === 'prompt-dismissed') {
      if (view.prompting && event.offerId === offers.offerId()) {
        update({ prompting: false, issue: event.errorCode });
        offers.invalidate('watching');
        void offers.refresh();
      }
      return;
    }
    if (event.type === 'session-started') {
      if (view.prompting && event.session.offerId === offers.offerId())
        offers.invalidate('watching');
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
    if (!item.choice.dispatch.authorize()) {
      fail(item, 'destinationChanged');
      return;
    }
    if (event.type === 'session-stopping') {
      markStopping();
    } else if (event.type === 'session-paused') {
      const changed = event.paused !== item.native.paused;
      item.native = { ...item.native, paused: event.paused };
      if (item.call && changed) item.call.pause(event.paused, event.discardedSpeech);
      else if (event.paused) {
        const dropped = changed && item.spool.reset();
        if (dropped || event.discardedSpeech) gap(item);
      } else if (changed) item.resumeAfter = Date.now();
      if (view.recording) update({ recording: recording(item, view.recording.phase) });
    } else if (!item.native.paused) {
      if (item.call) item.call.push(event);
      else item.spool.append(event);
    }
  };
  const warnBeforeShutdown = (event: Event) => {
    if (active || (draining && !draining.confirming)) event.preventDefault();
  };
  void sweepMeetingSpool();
  globalThis.addEventListener(MEETING_CAPTURE_PENDING_EVENT, warnBeforeShutdown);
  const unsubscribe = host.subscribe(listener);
  void host
    .getStatus()
    .then(async (snapshot) => {
      if (scope.signal.aborted) return;
      offers.status(snapshot.activeSession && !active ? await offers.reset() : snapshot);
    })
    .catch(() => {
      const item = active ?? draining;
      if (item) fail(item, 'hostFailed');
      else update({ issue: 'hostFailed' });
    });

  return {
    get: () => view,
    eligible,
    subscribe: (change: () => void) => {
      changes.add(change);
      return () => {
        changes.delete(change);
      };
    },
    setWatcher: offers.setWatcher,
    setLocalWatcher: offers.setLocalWatcher,
    getLocalWatcherStatus: offers.getLocalWatcherStatus,
    recheckLocalWatcher: offers.recheckLocalWatcher,
    recheckWatchedRooms: offers.recheckWatchedRooms,
    recheckRoom: (id: string) => {
      if (scope.signal.aborted) return;
      const item = active ?? draining;
      // Do not wait for the next request to detect loss of the pinned destination.
      if (
        item?.choice.destination.id === id &&
        !item.check.signal.aborted &&
        !item.choice.dispatch.authorize()
      ) {
        if (item.confirming) {
          item.check.abort();
          update({});
        } else fail(item, 'destinationChanged');
      }
      // Recompute recovery eligibility without dropping the room pin used to place the warning.
      if (view.issue === 'deliveryUnconfirmed' && view.roomId === id) update({});
      offers.recheckRoom(id);
    },
    start: offers.start,
    control: (action: 'pause' | 'resume' | 'stop') => {
      const item = active;
      if (!item || item.ended || view.stopping) return;
      if (action === 'stop') markStopping();
      if (active !== item || scope.signal.aborted) return;
      void host[action](item.native.sessionId).catch(() => fail(item, 'hostFailed'));
    },
    permission: (kind: 'microphone' | 'system-audio') => {
      if (!scope.signal.aborted)
        void host.openPermissionSettings(kind).catch(() => update({ issue: 'hostFailed' }));
    },
    open: (id: string, threadId?: string) => {
      if (!scope.signal.aborted && eligible(id)) open(id, threadId);
    },
    openResult: (result: NonNullable<CaptureView['result']>) => {
      if (
        scope.signal.aborted ||
        view.result !== result ||
        view.dismissed ||
        !eligible(result.destination.id)
      )
        return;
      update({ dismissed: true });
      open(result.destination.id, result.eventId);
    },
    dismiss: (expected: RoomCaptureView) => {
      if (view !== expected || active || view.pending || view.prompting || view.progress) return;
      update({ dismissed: true });
    },
    dispose: () => {
      if (release) return release;
      scope.abort();
      unsubscribe();
      globalThis.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, warnBeforeShutdown);
      if (active) destroy(active);
      if (draining) destroy(draining);
      active = undefined;
      draining = undefined;
      changes.clear();
      release = offers.dispose();
      return release;
    },
  };
}
