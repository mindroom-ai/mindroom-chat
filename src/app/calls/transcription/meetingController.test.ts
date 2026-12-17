// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  meetingCapturePending,
  type ActiveMeetingSession,
  type MeetingCaptureEvent,
  type MeetingCaptureHost,
  type MeetingCaptureStatus,
  type MeetingWatcherConfig,
} from '../../lib/meetingCaptureTypes';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { createMeetingController } from './meetingController';

const shared = { id: '!project:example.org', label: 'Project', isPersonalAssistant: false };
const personal = { id: '!dm:example.org', label: 'Assistant', isPersonalAssistant: true };
const speechLine = { kind: 'speech', text: 'Let’s get started.' };
const teardown: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(teardown.splice(0).map((dispose) => dispose()));
});

function rig(initialStatus?: Promise<MeetingCaptureStatus>) {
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

it('only reads status on mount and creates nothing when native consent is cancelled', async () => {
  const x = rig();
  expect(x.request).not.toHaveBeenCalled();
  expect(x.host.setWatcherConfig).not.toHaveBeenCalled();
  expect(x.host.requestManualPrompt).not.toHaveBeenCalled();
  await x.controller.start(shared.id);
  expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith({
    offerId: expect.any(String),
    enabled: false,
    defaultDestinationId: null,
    destinations: [{ id: shared.id, label: 'Project', personal: false }],
  });
  expect(x.posts()).toEqual([]);
  expect(x.host.requestManualPrompt).toHaveBeenCalledOnce();
  x.dismiss();
  await vi.waitFor(() => expect(x.controller.get().pending).toBe(false));
  expect(x.posts()).toEqual([]);
});

it.each([
  ['MICROPHONE_DENIED', 'microphone'],
  ['SYSTEM_AUDIO_DENIED', 'systemAudio'],
  ['CAPTURE_FAILED', 'microphone'],
] as const)('keeps %s unless the matching permission is restored', async (errorCode, kind) => {
  const x = rig();
  await x.controller.start(shared.id);
  const offerId = x.host.setWatcherConfig.mock.lastCall?.[0].offerId;
  if (!offerId) throw new Error('No manual offer');
  const snapshot = await x.host.getStatus();
  const status = (permission: MeetingCaptureStatus['permissions'][typeof kind]) =>
    x.emit({
      type: 'status',
      status: { ...snapshot, permissions: { ...snapshot.permissions, [kind]: permission } },
    });
  status('denied');
  x.emit({ type: 'prompt-dismissed', offerId, errorCode });
  expect(x.controller.get().issue).toBe(errorCode);
  for (const state of ['unknown', 'not-determined', 'restricted', 'denied'] as const) {
    status(state); // The other permission is granted throughout.
    expect(x.controller.get().issue).toBe(errorCode);
  }
  status('granted');
  expect(x.controller.get().issue).toBe(errorCode === 'CAPTURE_FAILED' ? errorCode : undefined);
});

it('has one recorder for two observers and keeps the same room through upload drain and delayed delivery', async () => {
  const x = rig();
  const first = x.controller.subscribe(vi.fn());
  const second = x.controller.subscribe(vi.fn());
  await x.controller.start(shared.id);
  first();
  await x.controller.start(personal.id); // New surface/room cannot replace outstanding consent.
  expect(x.host.requestManualPrompt).toHaveBeenCalledOnce();
  expect(x.host.subscribe).toHaveBeenCalledOnce();
  x.consent();
  x.consent();
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  expect(x.posts()).toEqual([
    [`/api/call-transcripts/v1/rooms/${encodeURIComponent(shared.id)}/call`, expect.anything()],
  ]);
  let uploaded!: (response: Response) => void;
  x.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        uploaded = resolve;
      })
  );
  x.speech('self');
  x.speech('remote');
  x.speech('self');
  x.controller.control('stop');
  expect(meetingCapturePending()).toBe(true);
  expect(x.controller.get().finishing).toBe(true);
  expect(x.posts()).toHaveLength(1);
  await vi.waitFor(() => expect(uploaded).toBeTypeOf('function'));
  uploaded(Response.json({ line: speechLine }));
  await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
  expect(
    x.send.mock.calls.map(([, init]) => (init?.body as FormData).get('source')).sort()
  ).toEqual(['remote', 'self', 'self']);
  expect(x.posts().at(-1)?.[0]).toBe('/api/call-transcripts/v1/calls/call-1/leave');
  expect(meetingCapturePending()).toBe(false);
  expect(x.controller.get().result).toBeUndefined();
  expect(x.host.notifySaved).not.toHaveBeenCalled();
  x.report('$row');
  await vi.waitFor(() => expect(x.controller.get().result?.eventId).toBe('$row'));
  expect(x.host.notifySaved).toHaveBeenCalledOnce();
  second();
});

it.each([false, true])(
  'allows another recording after a clean stop (silent upload: %s)',
  async (upload) => {
    const x = rig();
    await x.controller.start(shared.id);
    x.consent();
    await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    if (upload) {
      x.send.mockResolvedValueOnce(Response.json({ line: null }));
      x.speech('self');
    }
    x.controller.control('stop');
    await vi.waitFor(() => expect(x.controller.get().finishing).toBe(false));
    expect(x.posts().at(-1)?.[0]).toBe('/api/call-transcripts/v1/calls/call-1/leave');
    expect(x.controller.get()).toMatchObject({ issue: undefined, result: undefined, gap: false });
    expect(x.confirmDelivery).not.toHaveBeenCalled();
    expect(x.host.notifySaved).not.toHaveBeenCalled();
    await x.controller.start(shared.id);
    expect(x.host.requestManualPrompt).toHaveBeenCalledTimes(2);
  }
);

const suggestedRooms = { enabled: true, preferred: null, ignored: [], roomIds: [shared.id] };

const verifying = async (suggested = false) => {
  const x = rig();
  if (suggested) x.controller.setWatcher(suggestedRooms);
  await x.controller.start(suggested ? undefined : shared.id);
  let reply!: (value?: typeof shared) => void;
  x.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      })
  );
  x.consent();
  await vi.waitFor(() => expect(reply).toBeTypeOf('function'));
  return { ...x, reply };
};

it.each(['checking', 'live', 'resumed'] as const)(
  'keeps a native-only pause gap through Stop (%s)',
  async (phase) => {
    const x = await verifying();
    if (phase !== 'checking') {
      x.reply(shared);
      await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    }
    const paused = { type: 'session-paused', sessionId: 'native-1', paused: true } as const;
    const discarded = { ...paused, discardedSpeech: true } as const;
    x.emit(discarded);
    expect(x.controller.get().gap).toBe(true);
    if (phase === 'resumed') x.emit({ ...paused, paused: false });
    x.controller.control('stop');
    if (phase === 'checking') x.reply(shared);
    await vi.waitFor(() => expect(x.controller.get().finishing).toBe(false));
    expect(x.controller.get()).toMatchObject({ roomId: shared.id, gap: true, issue: undefined });
    expect(x.send).not.toHaveBeenCalled();
    expect(x.confirmDelivery).not.toHaveBeenCalled();
  }
);

it.each(['user-stop', 'auto-end', 'app-exited'] as const)(
  'drains only verified buffered speech after early %s',
  async (reason) => {
    const x = await verifying();
    x.speech('self');
    x.speech('remote');
    if (reason === 'user-stop') x.controller.control('stop');
    else
      x.emit({
        type: 'session-ended',
        sessionId: 'native-1',
        reason,
        ...(reason === 'app-exited' && { errorCode: 'APP_EXITED' }),
      });
    const afterStop = x.controller.get();
    const protectedWhileChecking = meetingCapturePending();
    x.controller.control('pause');
    x.speech('self'); // Late frames aren't part of the ended recording.
    expect(x.posts()).toEqual([]);
    expect(x.send).not.toHaveBeenCalled();
    x.reply(shared);
    await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
    expect(afterStop).toMatchObject({ recording: undefined, stopping: false, finishing: true });
    expect(protectedWhileChecking).toBe(true);
    expect(x.posts().map(([path]) => path)).toEqual([
      `/api/call-transcripts/v1/rooms/${encodeURIComponent(shared.id)}/call`,
      '/api/call-transcripts/v1/calls/call-1/leave',
    ]);
    expect(
      x.send.mock.calls.map(([, init]) => (init?.body as FormData).get('source')).sort()
    ).toEqual(['remote', 'self']);
    expect(x.confirmDelivery).toHaveBeenCalledWith(
      shared.id,
      { callId: 'call-1', rowEventId: '$row' },
      expect.any(AbortSignal)
    );
    expect(x.host.pause).not.toHaveBeenCalled();
    expect(x.showLive).not.toHaveBeenCalled();
    expect(meetingCapturePending()).toBe(false);
    expect(x.controller.get().result).toBeUndefined();
    expect(x.host.notifySaved).not.toHaveBeenCalled();
    x.report('$row');
    await vi.waitFor(() => expect(x.controller.get().result?.eventId).toBe('$row'));
    expect(x.host.notifySaved).toHaveBeenCalledOnce();
  }
);

it.each(['before', 'after'] as const)(
  'drains consented speech when observation is turned off %s early Stop',
  async (when) => {
    const x = await verifying(true);
    const config = x.host.setWatcherConfig.mock.lastCall?.[0];
    expect(config?.observeOnly).toBe(true);
    const optOut = async () => {
      x.controller.setWatcher({ ...suggestedRooms, enabled: false });
      await vi.waitFor(() =>
        expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith({ ...config, observeOnly: false })
      );
    };
    x.speech('self');
    if (when === 'before') await optOut();
    x.controller.control('stop');
    if (when === 'after') await optOut();
    expect(x.posts()).toEqual([]);
    expect(x.send).not.toHaveBeenCalled();
    x.reply(shared);
    await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
    expect(x.send).toHaveBeenCalledOnce();
    expect(x.controller.get().result).toBeUndefined();
    x.report('$row');
    await vi.waitFor(() => expect(x.controller.get().result?.destination.id).toBe(shared.id));
  }
);

it.each([
  'denied',
  'role changed',
  'logout',
  'authority revoked',
  'choice withdrawn',
  'room unlisted',
  'room beyond lookup cap',
  'app ignored',
  'empty',
  'paused',
  'crash',
] as const)('never starts a late call after early end with %s', async (condition) => {
  const discoveryChanges = [
    'choice withdrawn',
    'room unlisted',
    'room beyond lookup cap',
    'app ignored',
  ];
  const x = await verifying(discoveryChanges.includes(condition));
  if (condition !== 'empty') x.speech('self');
  if (condition === 'paused') {
    x.speech('remote');
    x.emit({ type: 'session-paused', sessionId: 'native-1', paused: true });
  }
  if (condition === 'crash')
    x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'helper-crashed' });
  else x.controller.control('stop');
  if (condition === 'logout') await x.controller.dispose();
  if (condition === 'authority revoked') x.revoke();
  if (condition === 'choice withdrawn') x.controller.setWatcher();
  if (condition === 'room unlisted') x.controller.setWatcher({ ...suggestedRooms, roomIds: [] });
  if (condition === 'room beyond lookup cap')
    x.controller.setWatcher({
      ...suggestedRooms,
      roomIds: [...Array.from({ length: 20 }, (_, i) => `!other-${i}:example.org`), shared.id],
    });
  if (condition === 'app ignored')
    x.controller.setWatcher({ ...suggestedRooms, ignored: ['org.example.app'] });
  x.reply(
    condition === 'denied'
      ? undefined
      : condition === 'role changed'
        ? { ...shared, isPersonalAssistant: true }
        : shared
  );
  await vi.waitFor(() => expect(meetingCapturePending()).toBe(false));
  expect(x.posts()).toEqual([]);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.confirmDelivery).not.toHaveBeenCalled();
  expect(x.showLive).not.toHaveBeenCalled();
  expect(x.host.stop).toHaveBeenCalledTimes(condition === 'crash' ? 0 : 1);
  if (condition === 'paused')
    expect(x.controller.get()).toMatchObject({ finishing: false, gap: true, issue: undefined });
});

it.each([
  [shared, 'destinationChanged'],
  [undefined, 'destinationsUnavailable'],
] as const)(
  'stops when the authorized destination changes to %j and requires new consent',
  async (changed, issue) => {
    const x = rig();
    const original = { ...shared, isPersonalAssistant: true };
    x.setDestination(original);
    await x.controller.start(shared.id);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].defaultDestinationId).toBe(shared.id);
    x.setDestination(changed);
    x.consent();
    x.speech('self');
    await vi.waitFor(() => expect(x.host.stop).toHaveBeenCalledWith('native-1'));
    expect(x.posts()).toEqual([]);
    expect(x.send).not.toHaveBeenCalled();
    expect(x.controller.get().issue).toBe(issue);
    await vi.waitFor(() => expect(x.controller.get().pending).toBe(false));
    x.setDestination(original);
    await x.controller.start(shared.id);
    expect(x.host.requestManualPrompt).toHaveBeenCalledTimes(2);
    expect(x.posts()).toEqual([]);
  }
);

it('clears the native configuration and ignores late consent on logout', async () => {
  const x = rig();
  await x.controller.start(shared.id);
  await x.controller.dispose();
  x.consent();
  expect(x.posts()).toEqual([]);
  expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith({
    enabled: false,
    destinations: [],
    defaultDestinationId: null,
  });
});

it('only defaults to a verified private room, and disabled detection still allows the suggested chooser', async () => {
  const x = rig();
  x.controller.setWatcher({
    enabled: false,
    preferred: shared.id,
    ignored: [],
    roomIds: [shared.id, personal.id],
  });
  await x.controller.start();
  expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
    enabled: false,
    defaultDestinationId: null,
    destinations: [
      expect.objectContaining({ id: shared.id }),
      expect.objectContaining({ id: personal.id }),
    ],
  });
  expect(x.posts()).toEqual([]);
  x.consent(personal.id);
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  expect(x.posts()[0]?.[1]?.body).toBe(
    JSON.stringify({ source: 'external', appName: 'Test app', personalOnly: true })
  );
});

it('does not open consent for a mismatched or unverified destination', async () => {
  const x = rig();
  x.setDestination({ ...shared, id: '!other:example.org' });
  await x.controller.start(shared.id);
  expect(x.host.requestManualPrompt).not.toHaveBeenCalled();
  expect(x.controller.get().issue).toBe('destinationsUnavailable');
  expect(x.posts()).toEqual([]);
});

it('stops unoffered consent, does not upload to it, and lets the person retry the correct room', async () => {
  const x = rig();
  await x.controller.start(shared.id);
  x.consent(personal.id);
  x.speech('self');
  expect(x.host.stop).toHaveBeenCalledWith('native-1');
  expect(x.posts()).toEqual([]);
  expect(x.send).not.toHaveBeenCalled();
  await x.controller.start(shared.id);
  expect(x.host.requestManualPrompt).toHaveBeenCalledTimes(2);
});

it.each(['auto-end', 'app-exited', 'helper-crashed'] as const)(
  'handles native %s without treating leave as delivery',
  async (reason) => {
    const x = rig();
    await x.controller.start(shared.id);
    x.consent();
    await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    if (reason !== 'helper-crashed') x.speech('self');
    x.emit({
      type: 'session-ended',
      sessionId: 'native-1',
      reason,
      ...(reason === 'app-exited' && { errorCode: 'APP_EXITED' }),
    });
    if (reason === 'helper-crashed') {
      expect(x.controller.get().issue).toBe('HELPER_CRASHED');
      expect(x.posts()).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
      x.report();
      await vi.waitFor(() => expect(x.controller.get().issue).toBe('deliveryUnconfirmed'));
      x.emit({ type: 'status', status: await x.host.getStatus() });
      expect(x.controller.get().issue).toBe('deliveryUnconfirmed');
    }
    expect(x.controller.get().result).toBeUndefined();
    expect(x.host.notifySaved).not.toHaveBeenCalled();
  }
);

it.each(['resume', 'refresh preferences', 'opt out', 'opt out live', 'dispose'] as const)(
  're-arms native consent only after delivery without suspending opted-in tracking (%s)',
  async (afterDelivery) => {
    vi.useFakeTimers();
    try {
      const x = rig();
      const options = {
        enabled: true,
        preferred: personal.id,
        ignored: ['example.ignored'],
        roomIds: [personal.id],
      };
      x.controller.setWatcher(options);
      await vi.advanceTimersByTimeAsync(0);
      const armed = {
        offerId: x.host.setWatcherConfig.mock.lastCall?.[0].offerId,
        enabled: true,
        destinations: [{ id: personal.id, label: personal.label, personal: true }],
        defaultDestinationId: personal.id,
        ignoredBundleIds: ['example.ignored'],
      };
      const configs = () => x.host.setWatcherConfig.mock.calls.map(([config]) => config);
      let finishChoices: (() => void) | undefined;
      if (afterDelivery === 'refresh preferences') {
        x.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishChoices = () => resolve(personal);
            })
        );
        x.controller.setWatcher(); // React cleanup must not become a native opt-out.
        x.controller.setWatcher({ ...options, ignored: ['example.changed'] });
        await vi.advanceTimersByTimeAsync(0);
      }
      x.consent(personal.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(x.controller.get().recording?.phase).toBe('live');
      const optedOut = afterDelivery === 'opt out' || afterDelivery === 'opt out live';
      const disabled = { ...armed, enabled: false };
      if (afterDelivery === 'opt out live') {
        x.controller.setWatcher({ ...options, enabled: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(configs()).toEqual([armed, disabled]);
        expect(x.controller.get().recording?.phase).toBe('live');
        expect(x.host.stop).not.toHaveBeenCalled();
      }
      x.speech('self');
      x.controller.control('stop');
      if (afterDelivery === 'opt out') x.controller.setWatcher();
      finishChoices?.();
      await vi.advanceTimersByTimeAsync(85_000);
      expect(x.controller.get().finishing).toBe(true);
      expect(x.confirmDelivery).toHaveBeenCalledOnce();
      expect(configs()).toEqual(optedOut ? [armed, disabled] : [armed]);
      expect(x.host.notifySaved).not.toHaveBeenCalled();
      if (afterDelivery === 'dispose') await x.controller.dispose();
      x.report('$row');
      await vi.advanceTimersByTimeAsync(120_000);
      const off = { enabled: false, destinations: [], defaultDestinationId: null };
      expect(configs().slice(1)).toEqual(
        optedOut
          ? [disabled]
          : afterDelivery === 'resume'
            ? [{ ...armed, offerId: expect.any(String) }]
            : afterDelivery === 'refresh preferences'
              ? [{ ...armed, offerId: expect.any(String), ignoredBundleIds: ['example.changed'] }]
              : [off]
      );
      if (afterDelivery === 'resume')
        expect(x.host.notifySaved.mock.invocationCallOrder[0]).toBeLessThan(
          x.host.setWatcherConfig.mock.invocationCallOrder[1]!
        );
      expect(x.host.notifySaved).toHaveBeenCalledTimes(afterDelivery === 'dispose' ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each(['restore', 'prompt', 'recording', 'delivery'] as const)(
  'observes only under opt-in across a manual meeting (%s)',
  async (optOutAt) => {
    const x = rig();
    const options = {
      enabled: true,
      preferred: personal.id,
      ignored: ['example.ignored'],
      roomIds: [personal.id],
    };
    x.controller.setWatcher(options);
    await vi.waitFor(() => expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true));
    const automatic = x.host.setWatcherConfig.mock.lastCall?.[0];
    expect(automatic).toMatchObject({ enabled: true, destinations: [{ id: personal.id }] });
    await x.controller.start(shared.id);
    const manual = {
      offerId: x.host.setWatcherConfig.mock.lastCall?.[0].offerId,
      enabled: false,
      observeOnly: true,
      destinations: [{ id: shared.id, label: shared.label, personal: false }],
      defaultDestinationId: null,
      ignoredBundleIds: options.ignored,
    };
    expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith(manual);
    const optOut = async () => {
      x.controller.setWatcher();
      await vi.waitFor(() =>
        expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith({ ...manual, observeOnly: false })
      );
    };
    if (optOutAt === 'prompt') {
      await optOut();
      expect(x.controller.get().prompting).toBe(true);
      expect(x.host.requestManualPrompt).toHaveBeenCalledOnce();
    }
    x.consent(shared.id);
    await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    if (optOutAt === 'recording') await optOut();
    expect(x.host.stop).not.toHaveBeenCalled();
    x.speech('self');
    x.controller.control('stop');
    await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
    if (optOutAt === 'delivery') await optOut();
    const finishing = optOutAt === 'restore' ? manual : { ...manual, observeOnly: false };
    expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith(finishing);
    expect(x.controller.get().finishing).toBe(true);
    const configsAtStop = x.host.setWatcherConfig.mock.calls.length;
    x.report('$row');
    await vi.waitFor(() =>
      expect(x.controller.get().finishing || x.controller.get().pending).toBe(false)
    );
    expect(x.host.notifySaved).toHaveBeenCalledWith('native-1', {
      roomId: shared.id,
      destinationLabel: shared.label,
      eventId: '$row',
    });
    expect(x.host.setWatcherConfig.mock.calls.slice(configsAtStop)).toEqual(
      optOutAt === 'restore' ? [[{ ...automatic, offerId: expect.any(String) }]] : []
    );
    if (optOutAt === 'restore')
      expect(
        x.request.mock.calls.filter(([path]) =>
          path.endsWith(new URLSearchParams({ roomId: personal.id }).toString())
        )
      ).toHaveLength(2);
  }
);

it.each(['verification', 'installation'] as const)(
  'discards an opt-in result that arrives after opt-out during %s',
  async (stage) => {
    vi.useFakeTimers();
    try {
      const x = rig();
      const initial = await x.host.getStatus();
      let complete: (() => void) | undefined;
      if (stage === 'verification') {
        x.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              complete = () => resolve(shared);
            })
        );
      } else {
        x.host.setWatcherConfig.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              complete = () => resolve({ ...initial, watcherEnabled: true });
            })
        );
      }
      x.controller.setWatcher({
        enabled: true,
        preferred: null,
        ignored: [],
        roomIds: [shared.id],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(complete).toBeTypeOf('function');
      x.controller.setWatcher();
      await vi.advanceTimersByTimeAsync(0);
      complete?.();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(x.controller.get()).toMatchObject({
        pending: false,
        status: { watcherEnabled: false },
      });
      expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual(
        stage === 'verification' ? [] : [true, false]
      );
      expect(x.request).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each([
  ['observation only', {}],
  ['withdrawal', undefined],
  ['room list', { roomIds: [personal.id] }],
  ['room order', { roomIds: [personal.id, shared.id] }],
  ['preferred room', { preferred: shared.id }],
  ['ignored apps', { ignored: ['example.changed'] }],
] as const)('rechecks pending manual discovery when %s changes', async (change, patch) => {
  const x = rig();
  const options = { ...suggestedRooms, roomIds: [shared.id, personal.id] };
  x.controller.setWatcher(options);
  await vi.waitFor(() =>
    expect(x.controller.get()).toMatchObject({ pending: false, status: { watcherEnabled: true } })
  );
  let reply!: (value: typeof shared) => void;
  x.request.mockClear().mockReturnValueOnce(
    new Promise((resolve) => {
      reply = resolve;
    })
  );
  const starting = x.controller.start();
  await vi.waitFor(() => expect(x.request).toHaveBeenCalled());
  const off = { ...options, enabled: false, roomIds: [...options.roomIds], ignored: [] };
  x.controller.setWatcher(); // React cleans up before re-registering the new options.
  x.controller.setWatcher(patch && { ...off, ...patch });
  reply(shared);
  await starting;
  expect(x.host.requestManualPrompt).toHaveBeenCalledTimes(change === 'observation only' ? 1 : 0);
  expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({ enabled: false });
  expect(x.host.setWatcherConfig.mock.lastCall?.[0].observeOnly).not.toBe(true);
  expect(x.posts()).toEqual([]);
});

it('clears observation while a manual offer is still being installed', async () => {
  const x = rig();
  x.controller.setWatcher({
    enabled: true,
    preferred: personal.id,
    ignored: [],
    roomIds: [personal.id],
  });
  await vi.waitFor(() => expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true));
  let release!: (snapshot: MeetingCaptureStatus) => void;
  x.host.setWatcherConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const requesting = x.controller.start(shared.id);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  x.controller.setWatcher();
  release({ ...(await x.host.getStatus()), watcherEnabled: false });
  await requesting;
  expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
    enabled: false,
    destinations: [{ id: shared.id }],
  });
  const manual = x.host.setWatcherConfig.mock.calls[1]?.[0];
  expect(manual?.observeOnly).toBe(true);
  expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith({ ...manual, observeOnly: false });
  expect(x.host.requestManualPrompt).toHaveBeenCalledOnce();
});

it.each(['unchanged', 'hints changed', 'stop failed'] as const)(
  'handles a busy automatic meeting without replacing a healthy watcher (%s)',
  async (scenario) => {
    vi.useFakeTimers();
    try {
      const x = rig();
      const options = { enabled: true, preferred: null, ignored: [], roomIds: [shared.id] };
      x.controller.setWatcher(options);
      await vi.advanceTimersByTimeAsync(0);
      x.request
        .mockResolvedValueOnce(shared)
        .mockRejectedValueOnce(
          new MindroomServerError('Room busy', 409, { code: 'call-in-progress' })
        );
      if (scenario === 'stop failed')
        x.host.stop.mockRejectedValueOnce(new Error('Host unavailable'));
      else x.host.stop.mockResolvedValueOnce(undefined);
      x.consent();
      await vi.advanceTimersByTimeAsync(0);
      expect(x.posts()).toHaveLength(1);
      expect(x.host.stop).toHaveBeenCalledExactlyOnceWith('native-1');
      expect(x.controller.get().issue).toBe(scenario === 'stop failed' ? 'hostFailed' : 'roomBusy');

      if (scenario === 'hints changed') {
        x.controller.setWatcher({ ...options, ignored: ['example.test.ignored'] });
        await vi.advanceTimersByTimeAsync(0);
        expect(x.host.setWatcherConfig).toHaveBeenCalledOnce();
      }
      if (scenario !== 'stop failed')
        x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'user-stop' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(x.controller.get().recording).toBeUndefined();
      expect(x.send).not.toHaveBeenCalled();
      expect(
        x.host.setWatcherConfig.mock.calls.map(([{ enabled, destinations }]) =>
          destinations.length ? enabled : 'release'
        )
      ).toEqual(scenario === 'stop failed' ? [true, 'release', true] : [true, true]);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('restores automatic consent after a blank manual cancel without releasing the watcher', async () => {
  const x = rig();
  x.controller.setWatcher({ enabled: true, preferred: null, ignored: [], roomIds: [shared.id] });
  await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalledOnce());
  await x.controller.start(shared.id);
  const configs = () => x.host.setWatcherConfig.mock.calls.map(([config]) => config);
  expect(configs()).toHaveLength(2);
  const [automatic, manual] = configs();
  expect(manual).toMatchObject({ enabled: false, observeOnly: true, offerId: expect.any(String) });
  expect(manual?.offerId).not.toBe(automatic?.offerId);
  x.emit({ type: 'prompt-dismissed', offerId: manual!.offerId! });
  await vi.waitFor(() => expect(configs()).toHaveLength(3));
  expect(configs().map(({ enabled, destinations }) => [enabled, destinations[0]?.id])).toEqual([
    [true, shared.id],
    [false, shared.id],
    [true, shared.id],
  ]);
  expect(new Set(configs().map(({ offerId }) => offerId)).size).toBe(3);
});

it.each([false, true])(
  'does not consume a new same-room manual chooser on stale events (stop fails: %s)',
  async (stopFails) => {
    const x = rig();
    x.controller.setWatcher({ enabled: true, preferred: null, ignored: [], roomIds: [shared.id] });
    await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalledOnce());
    const old = x.host.setWatcherConfig.mock.lastCall![0].offerId!;
    x.changeAuthority();
    x.setDestination({ ...shared, isPersonalAssistant: true });
    await x.controller.start(shared.id);
    const next = x.host.setWatcherConfig.mock.lastCall![0].offerId!;
    x.emit({ type: 'prompt-dismissed', offerId: old, errorCode: 'CAPTURE_FAILED' });
    expect(x.controller.get().prompting).toBe(true);
    if (stopFails) x.host.stop.mockRejectedValueOnce(new Error('Stale stop failed'));
    x.consent(shared.id, 'stale', old);
    await vi.waitFor(() => expect(x.host.stop).toHaveBeenCalledExactlyOnceWith('stale'));
    expect(x.controller.get().prompting).toBe(true);
    expect(x.posts()).toEqual([]);
    x.consent(shared.id, 'current', next);
    await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  }
);

it('rechecks the whole automatic offer in place on a policy-only edit', async () => {
  const x = rig();
  const options = {
    enabled: true,
    preferred: personal.id,
    ignored: [],
    roomIds: [shared.id, personal.id],
  };
  x.controller.setWatcher(options);
  await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalledOnce());
  x.dismiss();
  x.controller.setWatcher({
    ...options,
    roomIds: [personal.id, shared.id],
    ignored: ['example.unrelated'],
  });
  await vi.waitFor(() =>
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].ignoredBundleIds).toEqual([
      'example.unrelated',
    ])
  );
  expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([
    true,
    true,
  ]);
  expect(x.request.mock.calls.map(([path]) => path)).toHaveLength(4);
  expect(x.resolveDispatch).toHaveBeenCalledTimes(4);
});

it.each(['label', 'privacy', 'dispatch', 'missing', 'revoked'] as const)(
  'replaces the offer ID, releasing only if verification is empty (%s)',
  async (change) => {
    const x = rig();
    const options = { enabled: true, preferred: null, ignored: [], roomIds: [shared.id] };
    x.controller.setWatcher(options);
    await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalledOnce());
    if (change === 'label') x.setDestination({ ...shared, label: 'Changed' });
    if (change === 'privacy') x.setDestination({ ...shared, isPersonalAssistant: true });
    if (change === 'dispatch') x.changeAuthority();
    if (change === 'missing') x.setDestination(undefined);
    if (change === 'revoked') x.revoke();
    x.controller.setWatcher({ ...options, ignored: ['example.unrelated'] });
    const replace = change !== 'missing' && change !== 'revoked';
    await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalledTimes(2));
    expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual(
      replace ? [true, true] : [true, false]
    );
    const [old, next] = x.host.setWatcherConfig.mock.calls.map(([config]) => config);
    expect(next?.offerId).not.toEqual(old?.offerId);
  }
);

it('does not reuse an explicit manual dispatch for the same automatic room', async () => {
  const x = rig();
  await x.controller.start(shared.id);
  x.controller.setWatcher({ enabled: true, preferred: null, ignored: [], roomIds: [shared.id] });
  x.dismiss();
  await vi.waitFor(() => expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true));
  expect(x.resolveDispatch.mock.calls.map(([id, , explicit]) => [id, explicit])).toEqual([
    [shared.id, true],
    [shared.id, false],
  ]);
});

it('stops a start racing the live newly ignored policy before admitting a call', async () => {
  const x = rig();
  const options = { enabled: true, preferred: null, ignored: [], roomIds: [shared.id] };
  x.controller.setWatcher(options);
  await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalledOnce());
  let verify!: (value: typeof shared) => void;
  x.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        verify = resolve;
      })
  );
  x.controller.setWatcher({ ...options, ignored: ['org.example.app'] });
  await vi.waitFor(() => expect(verify).toBeTypeOf('function'));
  x.consent();
  verify(shared);
  await vi.waitFor(() =>
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].ignoredBundleIds).toEqual(['org.example.app'])
  );
  expect(x.host.stop).toHaveBeenCalledExactlyOnceWith('native-1');
  expect(x.posts()).toEqual([]);
  expect(x.controller.get().recording).toBeUndefined();
});

it.each([false, true])(
  'keeps a healthy watcher after replacement (failed first: %s)',
  async (fails) => {
    vi.useFakeTimers();
    try {
      const { controller, emit, host, setDestination } = rig();
      const initial = await host.getStatus();
      let fail = false;
      host.setWatcherConfig.mockImplementation(async ({ enabled }) => {
        const status = { ...initial, watcherEnabled: enabled && !fail };
        // Electron publishes the new status before configure returns.
        emit({ type: 'status', status });
        return status;
      });
      const options = { enabled: true, preferred: null, ignored: [], roomIds: [shared.id] };
      controller.setWatcher(options);
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.get().status?.watcherEnabled).toBe(true);

      fail = fails;
      setDestination({ ...shared, label: 'Renamed' });
      controller.setWatcher({ ...options });
      await vi.advanceTimersByTimeAsync(0);
      expect(host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([
        true,
        true,
      ]);
      expect(controller.get().status?.watcherEnabled).toBe(!fails);

      fail = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(controller.get().status?.watcherEnabled).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(host.setWatcherConfig).toHaveBeenCalledTimes(fails ? 3 : 2);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('retries a failed optional watcher lookup only while opted in and idle', async () => {
  vi.useFakeTimers();
  try {
    const x = rig();
    x.setDestination();
    x.controller.setWatcher({ enabled: true, preferred: null, ignored: [], roomIds: [shared.id] });
    await vi.advanceTimersByTimeAsync(0);
    expect(x.request).toHaveBeenCalledOnce();
    expect(x.host.setWatcherConfig).not.toHaveBeenCalled();
    x.setDestination(shared);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true);
    x.consent();
    await vi.advanceTimersByTimeAsync(0);
    expect(x.controller.get().recording?.phase).toBe('live');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(x.request.mock.calls.filter(([path]) => path.includes('/destination?'))).toHaveLength(3);
    x.controller.setWatcher();
    x.speech('self');
    x.controller.control('stop');
    await vi.advanceTimersByTimeAsync(0);
    x.report('$row');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(false);
    expect(x.request.mock.calls.filter(([path]) => path.includes('/destination?'))).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it('clears a failed stop after native OFF without an end event and can stop the next recording', async () => {
  const x = rig();
  await x.controller.start(shared.id);
  x.consent();
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  const rejection = new Error('Host unavailable');
  x.host.stop.mockRejectedValueOnce(rejection).mockRejectedValueOnce(rejection);
  x.controller.control('stop');
  await vi.waitFor(() => expect(x.controller.get().recording).toBeUndefined());
  expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith({
    enabled: false,
    destinations: [],
    defaultDestinationId: null,
  });
  expect(x.controller.get().stopping).toBe(false);
  await x.controller.start(shared.id);
  x.consent(shared.id, 'native-2');
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  x.controller.control('stop');
  expect(x.host.stop).toHaveBeenLastCalledWith('native-2');
});

it('restores the opted-in watcher immediately after a manual choice is rejected', async () => {
  const x = rig();
  x.setDestination({ ...shared, isPersonalAssistant: true });
  x.controller.setWatcher({
    enabled: true,
    roomIds: [shared.id, personal.id],
    preferred: personal.id,
    ignored: [],
  });
  await vi.waitFor(() => expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true));
  // A room verified as personal for this account cannot later be offered as shared.
  x.setDestination(shared);
  await x.controller.start(shared.id);
  expect(x.controller.get().issue).toBe('destinationsUnavailable');
  expect(x.host.requestManualPrompt).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
      enabled: true,
      destinations: [{ id: personal.id }],
    })
  );
  expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([
    true,
    false,
    true,
  ]);
});

it.each([false, true])(
  'rechecks the opted-in watcher after rejecting an unoffered session (stop failed: %s)',
  async (stopFailed) => {
    const x = rig();
    x.controller.setWatcher({ enabled: true, roomIds: [shared.id], preferred: null, ignored: [] });
    await vi.waitFor(() => expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true));
    if (stopFailed) x.host.stop.mockRejectedValueOnce(new Error('Host unavailable'));
    x.consent(personal.id);
    await vi.waitFor(() =>
      expect(x.host.setWatcherConfig).toHaveBeenCalledTimes(stopFailed ? 3 : 2)
    );
    expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual(
      stopFailed ? [true, false, true] : [true, true]
    );
    expect(x.request).toHaveBeenCalledTimes(2);
    expect(x.posts()).toEqual([]);
  }
);

it('does not let a late OFF reply clear a subsequent recording', async () => {
  const x = rig();
  await x.controller.start(shared.id);
  x.consent();
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  const rejection = new Error('Host unavailable');
  x.host.stop.mockRejectedValueOnce(rejection).mockRejectedValueOnce(rejection);
  let resolveOff!: (snapshot: MeetingCaptureStatus) => void;
  x.host.setWatcherConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOff = resolve;
      })
  );
  x.controller.control('stop');
  await vi.waitFor(() => expect(resolveOff).toBeTypeOf('function'));
  x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'user-stop' });
  await x.controller.start(shared.id);
  x.consent(shared.id, 'native-2');
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  resolveOff(await x.host.getStatus());
  // Let the OFF promise and its rejection handler settle before checking the new session.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(x.controller.get().recording?.phase).toBe('live');
  expect(x.controller.get().issue).toBeUndefined();
});

it('keeps pending serialized and projects pause even during verification and admission', async () => {
  const x = rig();
  const deferredDestination = () => {
    let resolve!: (value: typeof shared) => void;
    x.request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    return (destination: typeof shared) => resolve(destination);
  };
  const offer = deferredDestination();
  const starting = x.controller.start(shared.id);
  expect(x.controller.get().pending).toBe(true);
  await x.controller.start(personal.id);
  await vi.waitFor(() => expect(x.request).toHaveBeenCalledOnce());
  offer(shared);
  await starting;
  const verify = deferredDestination();
  const pause = (paused: boolean) =>
    x.emit({ type: 'session-paused', sessionId: 'native-1', paused });
  x.consent();
  pause(true);
  expect(x.controller.get().recording).toMatchObject({ phase: 'checking', paused: true });
  expect(x.controller.get().gap).toBe(false);
  await vi.waitFor(() => expect(x.request).toHaveBeenCalledTimes(2));
  // Keep admission pending while the native recorder toggles pause again.
  let admit!: () => void;
  const reply = x.request.getMockImplementation()!;
  x.request.mockImplementationOnce(async (...args) => {
    const result = await reply(...args);
    await new Promise<void>((resolve) => {
      admit = resolve;
    });
    return result;
  });
  verify(shared);
  await vi.waitFor(() => expect(admit).toBeTypeOf('function'));
  expect(x.controller.get().recording).toMatchObject({ phase: 'starting', paused: true });
  pause(false);
  expect(x.controller.get().recording).toMatchObject({ phase: 'starting', paused: false });
  pause(true);
  expect(x.controller.get().recording).toMatchObject({ phase: 'starting', paused: true });
  admit();
  await vi.waitFor(() =>
    expect(x.controller.get().recording).toMatchObject({ phase: 'paused', paused: true })
  );
});

it.each(['upload', 'leave'] as const)(
  'revokes the room pin during drain (%s) and ignores the late response',
  async (stage) => {
    const x = rig();
    await x.controller.start(shared.id);
    x.consent();
    await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    let signal: AbortSignal | null | undefined;
    let settle!: () => void;
    if (stage === 'upload') {
      x.send.mockImplementationOnce(
        (_path, init) =>
          new Promise((resolve) => {
            signal = init?.signal;
            settle = () => resolve(Response.json({ line: speechLine }));
          })
      );
    } else {
      x.request.mockImplementationOnce(
        (_path, init) =>
          new Promise((resolve) => {
            signal = init?.signal;
            settle = () => resolve(undefined);
          })
      );
    }
    x.speech('self');
    x.controller.control('stop');
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(meetingCapturePending()).toBe(true);
    x.revoke();
    x.controller.recheckRoom(shared.id);
    expect(signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(x.controller.get().finishing).toBe(false));
    expect(meetingCapturePending()).toBe(false);
    settle();
    expect(x.posts()).toHaveLength(stage === 'upload' ? 1 : 2);
    expect(x.host.stop).toHaveBeenCalledOnce();
    expect(x.controller.get().issue).toBe('destinationChanged');
    expect(x.confirmDelivery).not.toHaveBeenCalled();
    expect(x.host.notifySaved).not.toHaveBeenCalled();
  }
);

it('waits for confirmed host support, then keeps local and SDK offers distinct', async () => {
  let reply!: (status: MeetingCaptureStatus) => void;
  const x = rig(
    new Promise((resolve) => {
      reply = resolve;
    })
  );
  x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
  x.controller.setWatcher({ ...suggestedRooms, roomIds: [shared.id, personal.id] });
  await Promise.resolve();
  expect(x.resolveDispatch).not.toHaveBeenCalled();
  const initial = {
    supported: false,
    watcherEnabled: false,
    activeSession: null,
    permissions: { microphone: 'granted', systemAudio: 'granted' },
  } as const;
  reply(initial);
  await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().reason).toBe('unsupported'));
  expect(x.resolveDispatch).not.toHaveBeenCalled();

  x.emit({ type: 'status', status: { ...initial, supported: true } });
  await vi.waitFor(() =>
    expect(x.controller.getLocalWatcherStatus()).toEqual({
      phase: 'ready',
      roomId: personal.id,
      destination: { id: personal.id, label: personal.label, personal: true },
    })
  );
  expect(x.resolveDispatch).toHaveBeenCalledWith(personal.id, expect.any(AbortSignal), true);
  expect(x.resolveDispatch).toHaveBeenCalledWith(shared.id, expect.any(AbortSignal), false);
  expect(x.resolveDispatch).toHaveBeenCalledWith(personal.id, expect.any(AbortSignal), false);
  expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
    destinations: [{ id: personal.id }, { id: shared.id }],
    defaultDestinationId: personal.id,
  });

  x.controller.setWatcher({ ...suggestedRooms, enabled: false });
  await vi.waitFor(() =>
    expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
      enabled: true,
      destinations: [{ id: personal.id }],
    })
  );
});

it('fences old consent immediately while a replacement local room is still verifying', async () => {
  const x = rig();
  x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
  await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().phase).toBe('ready'));
  const oldOfferId = x.host.setWatcherConfig.mock.lastCall?.[0].offerId;
  let verified!: () => void;
  x.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        verified = () => resolve(personal);
      })
  );

  x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
  expect(x.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(false);
  x.consent(shared.id, undefined, oldOfferId);
  expect(x.host.stop).toHaveBeenCalledWith('native-1');
  expect(x.posts()).toEqual([]);
  await vi.waitFor(() => expect(verified).toBeTypeOf('function'));
  verified();
  await vi.waitFor(() =>
    expect(x.controller.getLocalWatcherStatus().destination?.id).toBe(personal.id)
  );
});

it('defers local updates throughout capture and delivery, even when opting out', async () => {
  const x = rig();
  x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
  await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().phase).toBe('ready'));
  x.consent();
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  x.controller.setLocalWatcher({ enabled: false, roomId: shared.id });
  x.speech('self');
  x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'auto-end' });
  await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
  x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
  expect(x.host.setWatcherConfig).toHaveBeenCalledOnce();
  expect(x.host.stop).not.toHaveBeenCalled();
  x.report('$row');
  await vi.waitFor(() =>
    expect(x.controller.getLocalWatcherStatus().destination?.id).toBe(personal.id)
  );
  expect(x.host.notifySaved).toHaveBeenCalledWith(
    'native-1',
    expect.objectContaining({ roomId: shared.id })
  );
});

it('does not borrow the SDK watcher’s readiness for a failed local verification', async () => {
  const x = rig();
  x.controller.setWatcher({ ...suggestedRooms, roomIds: [personal.id] });
  x.setDestination();
  x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
  await vi.waitFor(() => expect(x.controller.get().status?.watcherEnabled).toBe(true));
  expect(x.controller.getLocalWatcherStatus()).toEqual({
    phase: 'unavailable',
    roomId: shared.id,
    reason: 'verificationFailed',
  });
});
