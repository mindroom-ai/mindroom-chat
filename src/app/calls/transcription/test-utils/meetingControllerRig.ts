import { afterEach, vi } from 'vitest';
import {
  type ActiveMeetingSession,
  type MeetingCaptureEvent,
  type MeetingCaptureHost,
  type MeetingCaptureStatus,
  type MeetingWatcherConfig,
} from '../../../lib/meetingCaptureTypes';
import { createMeetingController } from '../meetingController';

export const shared = { id: '!project:example.org', label: 'Project', isPersonalAssistant: false };
export const personal = { id: '!dm:example.org', label: 'Assistant', isPersonalAssistant: true };
export const speechLine = { kind: 'speech', text: 'Let’s get started.' };
const teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(teardown.splice(0).map((dispose) => dispose()));
});

export function rig(initialStatus?: Promise<MeetingCaptureStatus>) {
  let destination: typeof shared | undefined = shared;
  let sink: ((event: MeetingCaptureEvent) => void) | undefined;
  let watcherEnabled = false;
  const getStatus = async (): Promise<MeetingCaptureStatus> => ({
    supported: true,
    watcherEnabled,
    activeSession: null,
    permissions: { microphone: 'granted', systemAudio: 'granted' },
  });
  const emit = (event: MeetingCaptureEvent) => sink?.(event);
  const host = {
    getStatus: vi.fn(() => initialStatus ?? getStatus()),
    setWatcherConfig: vi.fn(async (next: MeetingWatcherConfig) => {
      watcherEnabled = next.enabled;
      return getStatus();
    }),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async (sessionId: string) => {
      emit({ type: 'session-ended', sessionId, reason: 'user-stop' });
    }),
    requestManualPrompt: vi.fn(async () => undefined),
    openPermissionSettings: vi.fn(async () => undefined),
    updateCompletion: vi.fn(async (_sessionId: string, _stage: string) => undefined),
    notifySaved: vi.fn(async () => undefined),
    subscribe: vi.fn((listener: (event: MeetingCaptureEvent) => void) => {
      sink = listener;
      return () => {
        sink = undefined;
      };
    }),
  } satisfies MeetingCaptureHost;
  let roomId: string | undefined;
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes('/destination?')) {
      const id = new URL(path, 'https://example.org').searchParams.get('roomId');
      return id === personal.id ? personal : destination;
    }
    if (path.endsWith('/call')) roomId = decodeURIComponent(path.split('/').at(-2) ?? '');
    return {
      call: {
        id: 'call-1',
        roomId,
        source: 'external',
        endedAt: null,
        rowEventId: '$row',
        pausedBy:
          path.endsWith('/pause') && init?.body === '{"paused":true}' ? '@me:example.org' : null,
      },
    };
  });
  const send = vi.fn(async (path: string, init?: RequestInit) =>
    Response.json(path.endsWith('/call') ? await request(path, init) : { line: speechLine })
  );
  let report!: (id?: string) => void;
  const confirmDelivery = vi.fn(
    (_roomId: string, _receipt: object, signal: AbortSignal) =>
      new Promise<string | undefined>((resolve) => {
        report = resolve;
        signal.addEventListener('abort', () => resolve(undefined), { once: true });
      })
  );
  let authorized = true;
  let generation = 0;
  const resolveDispatch = vi.fn(async (_id: string, _signal: AbortSignal, _explicit: boolean) => {
    const elected = generation;
    return {
      http: { request: request as <T>(path: string, init?: RequestInit) => Promise<T>, send },
      authorize: () => authorized && elected === generation,
    };
  });
  const showLive = vi.fn();
  const controller = createMeetingController({
    host,
    resolveDispatch,
    eligible: () => true,
    open: vi.fn(),
    showLive,
    confirmDelivery,
  });
  teardown.push(controller.dispose);
  const offerId = () => host.setWatcherConfig.mock.lastCall?.[0].offerId ?? 'unoffered';
  const session: ActiveMeetingSession = {
    offerId: 'unoffered',
    sessionId: 'native-1',
    destinationId: shared.id,
    appName: 'Test app',
    bundleId: 'org.example.app',
    pid: 7,
    startedAtMs: Date.now(),
    paused: false,
  };
  const consent = (id = shared.id, sessionId = session.sessionId, offer = offerId()) =>
    emit({
      type: 'session-started',
      session: { ...session, offerId: offer, sessionId, destinationId: id },
    });
  const speech = (source: 'self' | 'remote') =>
    emit({
      type: 'audio-stretch',
      sessionId: session.sessionId,
      source,
      startedAtMs: session.startedAtMs,
      durationMs: 1,
      wav: new Uint8Array(76),
    });
  const posts = () => request.mock.calls.filter(([, init]) => init?.method === 'POST');
  return {
    controller,
    host,
    consent,
    dismiss: () => emit({ type: 'prompt-dismissed', offerId: offerId() }),
    emit,
    speech,
    posts,
    request,
    resolveDispatch,
    changeAuthority: () => {
      generation += 1;
    },
    send,
    confirmDelivery,
    showLive,
    revoke: () => {
      authorized = false;
    },
    report: (id?: string) => report(id),
    setDestination: (value?: typeof shared) => {
      destination = value;
    },
  };
}

export const suggestedRooms = { enabled: true, preferred: null, ignored: [], roomIds: [shared.id] };
