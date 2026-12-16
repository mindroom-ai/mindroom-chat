import {
  MEETING_CAPTURE_PENDING_EVENT,
  type ActiveMeetingSession,
  type MeetingCaptureEvent,
} from '../../lib/meetingCaptureTypes';
import {
  AUDIO_QUEUE_LIMIT,
  startExternalCall,
  type ExternalCall,
  type ExternalCallReceipt,
} from './externalCall';
import type { CaptureProblem, CaptureView, Destination } from './meetingCaptureState';
import { createMeetingOffers, type MeetingOfferInputs, type VerifiedChoice } from './meetingOffers';

type Stretch = Extract<MeetingCaptureEvent, { type: 'audio-stretch' }>;
type End = Extract<MeetingCaptureEvent, { type: 'session-ended' }>;
type Session = {
  choice: VerifiedChoice;
  native: ActiveMeetingSession;
  check: AbortController;
  held: Record<Stretch['source'], Stretch[]>;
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
  let view: CaptureView = { pending: false, finishing: false, gap: false };
  let active: Session | undefined;
  let draining: ExternalCall | undefined;
  let release: Promise<void> | undefined;

  const update = (patch: Partial<CaptureView>) => {
    if (scope.signal.aborted) return;
    view = { ...view, ...patch };
    changes.forEach((change) => change());
  };
  const occupied = () => !!active || view.finishing;
  const offers = createMeetingOffers(inputs, {
    signal: scope.signal,
    occupied,
    get: () => view,
    update,
  });

  const fail = (item: Session, issue: CaptureProblem) => {
    if (active !== item || scope.signal.aborted) return;
    item.call?.dispose();
    item.call = undefined;
    item.check.abort();
    item.held = { self: [], remote: [] };
    update({ issue });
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
      update({ recording: undefined, stopping: false, issue: 'hostFailed' });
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
        await host.stop(native.sessionId);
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
      if (!stale && !occupied()) offers.invalidate('watching');
      void offers.refresh();
      return;
    }
    const { destination, dispatch } = choice;
    const item: Session = {
      choice,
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
      fresh = await offers.reverify(choice, item.check.signal);
    } catch {
      if (!item.check.signal.aborted) fail(item, 'destinationsUnavailable');
      return;
    }
    if (active !== item || item.check.signal.aborted || scope.signal.aborted) return;
    if (
      destination.personal !== fresh.personal ||
      destination.label !== fresh.label ||
      (item.ended && !offers.isCurrentChoice(choice, native.bundleId))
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
    const { destination, dispatch } = item.choice;
    // A clean native end may flush speech before the existing admission check answers.
    if (
      !error &&
      !call &&
      !item.check.signal.aborted &&
      !item.native.paused &&
      (item.held.self.length || item.held.remote.length) &&
      offers.isCurrentChoice(item.choice) &&
      dispatch.authorize()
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
      if (receipt === 'empty') return;
      const { id, label } = destination;
      const eventId = dispatch.authorize()
        ? await confirmDelivery(id, receipt, scope.signal)
        : undefined;
      if (scope.signal.aborted) return;
      if (!eventId || !dispatch.authorize()) {
        update({ issue: 'deliveryUnconfirmed' });
        return;
      }
      update({ result: { destination, eventId } });
      await host
        .notifySaved(event.sessionId, { roomId: id, destinationLabel: label, eventId })
        .catch(() => undefined);
    } catch {
      update({ issue: 'deliveryUnconfirmed' });
    } finally {
      if (call && !error) update({ finishing: false });
      void offers.refresh(event.reason !== 'helper-crashed');
    }
  };

  const listener = (event: MeetingCaptureEvent) => {
    if (scope.signal.aborted) return;
    if (event.type === 'status') {
      offers.status(event.status);
      return;
    }
    if (event.type === 'open-destination') {
      if (eligible(event.roomId)) open(event.roomId, event.threadId);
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
    if (event.type === 'session-paused') {
      item.native = { ...item.native, paused: event.paused };
      if (event.paused) {
        const dropped = event.discardedSpeech || item.held.self.length || item.held.remote.length;
        item.held = { self: [], remote: [] };
        if (dropped) update({ gap: true });
      }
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
      offers.status(snapshot.activeSession && !active ? await offers.reset() : snapshot);
    })
    .catch(() => update({ issue: 'hostFailed' }));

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
    recheckRoom: (id: string) => {
      if (scope.signal.aborted) return;
      const item = active;
      // Do not wait for the next request to detect loss of the pinned destination.
      if (
        item?.choice.destination.id === id &&
        !item.check.signal.aborted &&
        !item.choice.dispatch.authorize()
      )
        fail(item, 'destinationChanged');
      // Recompute recovery eligibility without dropping the room pin used to place the warning.
      if (view.issue === 'deliveryUnconfirmed' && view.roomId === id) update({});
      offers.recheckRoom(id);
    },
    start: offers.start,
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
      unsubscribe();
      globalThis.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, warnBeforeShutdown);
      active?.check.abort();
      active?.call?.dispose();
      draining?.dispose();
      active = undefined;
      draining = undefined;
      changes.clear();
      release = offers.dispose();
      return release;
    },
  };
}
