// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { MeetingCaptureStatus } from '../../lib/meetingCaptureTypes';
import { personal, rig, shared, suggestedRooms } from './test-utils/meetingControllerRig';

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

function stallLocalVerification(x: ReturnType<typeof rig>) {
  let stalled: AbortSignal | undefined;
  const resolveDispatch = x.resolveDispatch.getMockImplementation()!;
  x.resolveDispatch.mockImplementation(async (id, signal, explicit) => {
    const dispatch = await resolveDispatch(id, signal, explicit);
    return id === shared.id ? { ...dispatch, usesMatrixVerification: true } : dispatch;
  });
  const request = x.request.getMockImplementation()!;
  const query = new URLSearchParams({ roomId: shared.id }).toString();
  x.request.mockImplementation((path, init) => {
    const signal = init?.signal;
    if (!path.endsWith(`/destination?${query}`) || !signal) return request(path, init);
    stalled = signal;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  return () => stalled;
}

it('starts a manual recording while the opted-in room is still verifying', async () => {
  const x = rig();
  const request = x.request.getMockImplementation()!;
  const stalled = stallLocalVerification(x);
  x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
  await vi.waitFor(() => expect(stalled()).toBeDefined());
  expect(x.controller.getLocalWatcherStatus().phase).toBe('checking');
  const menuBusy = x.controller.get().pending;

  await x.controller.start(personal.id);
  expect(x.host.requestManualPrompt).toHaveBeenCalledOnce();
  expect(menuBusy).toBe(false);
  expect(stalled()?.aborted).toBe(true);
  expect(x.host.setWatcherConfig).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      enabled: false,
      destinations: [{ id: personal.id, label: personal.label, personal: true }],
    })
  );
  x.consent(personal.id);
  await vi.waitFor(() =>
    expect(x.controller.get().recording).toMatchObject({
      phase: 'live',
      destination: { id: personal.id },
    })
  );

  // The original preference should resume after the explicit recording ends.
  x.request.mockImplementation(request);
  x.controller.control('stop');
  await vi.waitFor(() =>
    expect(x.controller.getLocalWatcherStatus()).toMatchObject({
      phase: 'ready',
      destination: { id: shared.id },
    })
  );
});

it('releases the manual action when a stalled local room is opted out', async () => {
  const x = rig();
  const stalled = stallLocalVerification(x);
  x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
  await vi.waitFor(() => expect(stalled()).toBeDefined());
  expect(x.controller.getLocalWatcherStatus().phase).toBe('checking');

  x.controller.setLocalWatcher({ enabled: false, roomId: shared.id });
  expect(stalled()?.aborted).toBe(true);
  await x.controller.start(personal.id);
  expect(x.host.requestManualPrompt).toHaveBeenCalledOnce();
  x.consent(personal.id);
  await vi.waitFor(() =>
    expect(x.controller.get().recording).toMatchObject({
      phase: 'live',
      destination: { id: personal.id },
    })
  );
});

it('verifies a replacement without waiting for the obsolete local room or disarming the SDK', async () => {
  const x = rig();
  x.controller.setWatcher({ ...suggestedRooms, roomIds: [personal.id] });
  await vi.waitFor(() => expect(x.controller.get().status?.watcherEnabled).toBe(true));
  const sdkOffer = x.host.setWatcherConfig.mock.lastCall?.[0];
  const stalled = stallLocalVerification(x);
  x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
  await vi.waitFor(() => expect(stalled()).toBeDefined());
  expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toBe(sdkOffer);

  x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
  expect(stalled()?.aborted).toBe(true);
  await vi.waitFor(() =>
    expect(x.controller.getLocalWatcherStatus()).toMatchObject({
      phase: 'ready',
      destination: { id: personal.id },
    })
  );
  expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([
    true,
    true,
  ]);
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
  const holding = x.host.setWatcherConfig.mock.lastCall?.[0];
  expect(holding).toMatchObject({
    enabled: false,
    observeOnly: true,
    defaultDestinationId: null,
    destinations: [expect.objectContaining({ id: shared.id })],
  });
  expect(holding?.offerId).not.toBe(oldOfferId);
  x.consent(shared.id, undefined, oldOfferId);
  expect(x.host.stop).toHaveBeenCalledWith('native-1', true);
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
  const oldOfferId = x.host.setWatcherConfig.mock.lastCall?.[0].offerId;
  x.consent();
  await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
  x.controller.setLocalWatcher({ enabled: false, roomId: shared.id });
  x.speech('self');
  x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'auto-end' });
  await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
  x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
  expect(x.host.setWatcherConfig).toHaveBeenCalledOnce();
  expect(x.host.stop).not.toHaveBeenCalled();
  // The replacement is unavailable on the first verification after delivery.
  x.request.mockResolvedValueOnce(undefined);
  x.report('$row');
  await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().phase).toBe('unavailable'));
  const configs = x.host.setWatcherConfig.mock.calls;
  expect(configs).toHaveLength(2);
  expect(configs[1]?.[0]).toMatchObject({ enabled: false, observeOnly: true });
  expect(configs.every(([config]) => config.destinations.length > 0)).toBe(true);
  expect(x.host.notifySaved.mock.invocationCallOrder[0]).toBeLessThan(
    x.host.setWatcherConfig.mock.invocationCallOrder[1]!
  );

  const writes = x.posts().length;
  x.consent(shared.id, 'stale', oldOfferId);
  expect(x.host.stop).toHaveBeenCalledExactlyOnceWith('stale', true);

  x.controller.recheckLocalWatcher();
  await vi.waitFor(() =>
    expect(x.controller.getLocalWatcherStatus().destination?.id).toBe(personal.id)
  );
  expect(x.posts()).toHaveLength(writes);
  expect(x.host.notifySaved).toHaveBeenCalledWith(
    'native-1',
    expect.objectContaining({ roomId: shared.id })
  );
});

it.each(['delivery', 'watcher loss', 'helper crash'] as const)(
  'verifies SDK rooms before rearming a local replacement after %s',
  async (rearmAfter) => {
    const x = rig();
    x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
    x.controller.setWatcher({ ...suggestedRooms, roomIds: [personal.id] });
    await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().phase).toBe('ready'));
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].destinations.map(({ id }) => id)).toEqual([
      shared.id,
      personal.id,
    ]);
    if (rearmAfter !== 'watcher loss') {
      x.consent();
      await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    }
    if (rearmAfter === 'delivery') {
      x.speech('self');
      x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'auto-end' });
      await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());
    }
    const lost = { ...(await x.host.getStatus()), watcherEnabled: false };
    if (rearmAfter === 'watcher loss') x.emit({ type: 'status', status: lost });

    const replacement = { ...shared, id: '!replacement:example.org' };
    const request = x.request.getMockImplementation()!;
    let failSdkCheck!: () => void;
    x.request.mockImplementation(async (path, init) => {
      if (!path.includes('/destination?')) return request(path, init);
      const id = new URL(path, 'https://example.org').searchParams.get('roomId');
      if (id === personal.id) {
        return new Promise((resolve) => {
          failSdkCheck = () => resolve(undefined);
        });
      }
      return id === replacement.id ? replacement : undefined;
    });
    x.host.setWatcherConfig.mockClear();
    x.controller.setLocalWatcher({ enabled: true, roomId: replacement.id });
    if (rearmAfter !== 'watcher loss') expect(x.host.setWatcherConfig).not.toHaveBeenCalled();
    if (rearmAfter === 'delivery') x.report('$row');
    if (rearmAfter === 'helper crash') {
      // The native bridge sends the session end before publishing its updated status.
      x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'helper-crashed' });
      x.emit({ type: 'status', status: lost });
    }

    await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenCalled());
    expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([false]);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].observeOnly).toBe(true);
    await vi.waitFor(() => expect(failSdkCheck).toBeTypeOf('function'));
    failSdkCheck();
    await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().phase).toBe('ready'));
    expect(x.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([
      false,
      true,
    ]);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].destinations.map(({ id }) => id)).toEqual([
      replacement.id,
    ]);
  }
);

it.each(['off', 'noRoom'] as const)(
  'keeps the saved transcript action when local detection stops through delivery (%s)',
  async (phase) => {
    const x = rig();
    x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
    await vi.waitFor(() => expect(x.controller.getLocalWatcherStatus().phase).toBe('ready'));
    const armed = x.host.setWatcherConfig.mock.lastCall![0];
    x.consent();
    await vi.waitFor(() => expect(x.controller.get().recording?.phase).toBe('live'));
    x.speech('self');
    x.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'auto-end' });
    await vi.waitFor(() => expect(x.confirmDelivery).toHaveBeenCalledOnce());

    x.controller.setLocalWatcher({
      enabled: phase === 'noRoom',
      roomId: phase === 'off' ? shared.id : null,
    });
    expect(x.host.setWatcherConfig).toHaveBeenCalledOnce();
    x.report('$row');
    const disabled = { ...armed, enabled: false };
    await vi.waitFor(() => expect(x.host.setWatcherConfig).toHaveBeenLastCalledWith(disabled));
    expect(x.host.setWatcherConfig.mock.calls).toEqual([[armed], [disabled]]);
    expect(x.host.notifySaved).toHaveBeenCalledWith(
      'native-1',
      expect.objectContaining({ roomId: shared.id, eventId: '$row' })
    );
    expect(x.host.notifySaved.mock.invocationCallOrder[0]).toBeLessThan(
      x.host.setWatcherConfig.mock.invocationCallOrder[1]!
    );
    const writes = x.posts().length;
    x.consent(shared.id, 'stale', armed.offerId);
    expect(x.host.stop).toHaveBeenCalledExactlyOnceWith('stale', true);
    expect(x.posts()).toHaveLength(writes);
  }
);

it('keeps observing and retries a settled SDK failure after an overlapping local opt-out', async () => {
  vi.useFakeTimers();
  try {
    const x = rig();
    x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
    x.controller.setWatcher(suggestedRooms);
    await vi.advanceTimersByTimeAsync(0);
    const armed = x.host.setWatcherConfig.mock.lastCall![0];
    expect(armed.destinations).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(x.resolveDispatch).toHaveBeenCalledTimes(2);
    x.request.mockResolvedValueOnce(undefined);

    x.controller.setLocalWatcher({ enabled: false, roomId: shared.id });
    const holding = x.host.setWatcherConfig.mock.lastCall?.[0];
    expect(holding).toMatchObject({
      enabled: false,
      observeOnly: true,
      defaultDestinationId: null,
      destinations: armed.destinations,
    });
    expect(holding?.offerId).not.toBe(armed.offerId);
    x.consent(shared.id, 'stale', armed.offerId);
    expect(x.host.stop).toHaveBeenCalledExactlyOnceWith('stale', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(x.resolveDispatch).toHaveBeenLastCalledWith(shared.id, expect.any(AbortSignal), false);
    expect(x.host.setWatcherConfig.mock.calls).toEqual([[armed], [holding]]);
    expect(x.controller.get().status?.watcherEnabled).toBe(false);

    x.controller.recheckRoom(shared.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(x.host.setWatcherConfig.mock.calls).toEqual([
      [armed],
      [holding],
      [expect.objectContaining({ enabled: true, destinations: armed.destinations })],
    ]);
    expect(x.posts()).toEqual([]);
    expect(x.controller.get().status?.watcherEnabled).toBe(true);
    expect(x.controller.getLocalWatcherStatus().phase).toBe('off');
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  'preserves both SDK pins through a failed armed local replacement (overlap: %s)',
  async (overlap) => {
    vi.useFakeTimers();
    try {
      const x = rig();
      const other = { ...shared, id: '!team:example.org', label: 'Team' };
      const replacement = { ...shared, id: '!replacement:example.org', label: 'Replacement' };
      const destinations = new Map([shared, other, personal].map((room) => [room.id, room]));
      const request = x.request.getMockImplementation()!;
      x.request.mockImplementation(async (path, init) => {
        if (!path.includes('/destination?')) return request(path, init);
        const id = new URL(path, 'https://example.org').searchParams.get('roomId');
        return id ? destinations.get(id) : undefined;
      });
      const sdkIds = [shared.id, other.id];
      x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
      x.controller.setWatcher({
        ...suggestedRooms,
        roomIds: overlap ? [...sdkIds, personal.id] : sdkIds,
      });
      await vi.advanceTimersByTimeAsync(0);
      const offeredIds = () =>
        x.host.setWatcherConfig.mock.lastCall?.[0].destinations.map(({ id }) => id);
      expect(offeredIds()).toEqual([personal.id, ...sdkIds]);

      // One healthy SDK pin would fail an unnecessary read. If the former local room is
      // also an SDK candidate, it must earn its own SDK pin and may fail that check too.
      destinations.delete(shared.id);
      destinations.delete(personal.id);
      x.resolveDispatch.mockClear();
      x.controller.setLocalWatcher({ enabled: true, roomId: replacement.id });
      await vi.advanceTimersByTimeAsync(0);
      expect(x.controller.getLocalWatcherStatus().phase).toBe('unavailable');
      expect(offeredIds()).toEqual(sdkIds);
      const holding = x.host.setWatcherConfig.mock.lastCall?.[0];
      expect(holding?.enabled).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toBe(holding);
      destinations.set(replacement.id, replacement);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(offeredIds()).toEqual([replacement.id, ...sdkIds]);
      expect(x.controller.getLocalWatcherStatus().phase).toBe('ready');

      destinations.set(personal.id, personal);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(offeredIds()).toEqual([replacement.id, ...sdkIds, ...(overlap ? [personal.id] : [])]);
      const sdkChecks = x.resolveDispatch.mock.calls.filter(([, , explicit]) => !explicit);
      expect(sdkChecks.map(([id]) => id)).toEqual(
        overlap ? Array<string>(4).fill(personal.id) : []
      );
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each([false, true])(
  'recovers a distinct unavailable SDK room while the local room is armed (overlap: %s)',
  async (overlap) => {
    vi.useFakeTimers();
    try {
      const x = rig();
      x.setDestination();
      x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
      x.controller.setWatcher({
        ...suggestedRooms,
        roomIds: overlap ? [personal.id, shared.id] : [shared.id],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(x.controller.getLocalWatcherStatus().phase).toBe('ready');
      const localOffer = x.host.setWatcherConfig.mock.lastCall?.[0];
      expect(localOffer).toMatchObject({ enabled: true, destinations: [{ id: personal.id }] });

      const sdkChecks = () => x.resolveDispatch.mock.calls.filter(([id]) => id === shared.id);
      expect(sdkChecks()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sdkChecks()).toHaveLength(2);
      expect(x.host.setWatcherConfig.mock.calls).toEqual([[localOffer]]);

      // No Matrix or settings event announces recovery.
      x.setDestination(shared);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
        enabled: true,
        destinations: [{ id: personal.id }, { id: shared.id }],
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sdkChecks()).toHaveLength(3);
      expect(x.resolveDispatch.mock.calls.filter(([, , explicit]) => explicit)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('only retries an SDK room beyond the wire limit once the local slot is freed', async () => {
  vi.useFakeTimers();
  try {
    const x = rig();
    const roomIds = Array.from({ length: 20 }, (_, index) => `!sdk-${index}:example.org`);
    const request = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (path, init) => {
      const query = new URL(path, 'https://example.org');
      const id = query.searchParams.get('roomId');
      return id && roomIds.includes(id) ? { ...shared, id } : request(path, init);
    });
    x.controller.setLocalWatcher({ enabled: true, roomId: personal.id });
    x.controller.setWatcher({ ...suggestedRooms, roomIds });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(x.resolveDispatch).toHaveBeenCalledTimes(21);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].destinations).toHaveLength(20);

    x.resolveDispatch.mockClear();
    x.controller.setLocalWatcher({ enabled: false, roomId: personal.id });
    await vi.advanceTimersByTimeAsync(0);
    expect(x.resolveDispatch).toHaveBeenCalledExactlyOnceWith(
      roomIds.at(-1),
      expect.any(AbortSignal),
      false
    );
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].destinations.map(({ id }) => id)).toEqual(
      roomIds
    );
  } finally {
    vi.useRealTimers();
  }
});

it('retries an unavailable local choice without replacing healthy SDK consent', async () => {
  vi.useFakeTimers();
  try {
    const x = rig();
    x.controller.setWatcher({ ...suggestedRooms, roomIds: [personal.id] });
    await vi.advanceTimersByTimeAsync(0);
    expect(x.controller.get().status?.watcherEnabled).toBe(true);
    const sdkOfferId = x.host.setWatcherConfig.mock.lastCall?.[0].offerId;
    const request = x.request.getMockImplementation()!;
    const sdkQuery = new URLSearchParams({ roomId: personal.id }).toString();
    let sdkUnavailable = true;
    x.request.mockImplementation((path, init) =>
      sdkUnavailable && path.endsWith(`/destination?${sdkQuery}`)
        ? Promise.reject(new Error('Transient SDK destination failure'))
        : request(path, init)
    );

    x.setDestination();
    x.controller.setLocalWatcher({ enabled: true, roomId: shared.id });
    await vi.advanceTimersByTimeAsync(0);
    expect(x.controller.get().status?.watcherEnabled).toBe(true);
    expect(x.controller.getLocalWatcherStatus()).toEqual({
      phase: 'unavailable',
      roomId: shared.id,
      reason: 'verificationFailed',
    });

    await vi.advanceTimersByTimeAsync(60_000);
    x.controller.recheckLocalWatcher();
    await vi.advanceTimersByTimeAsync(0);
    expect(x.resolveDispatch.mock.calls.filter(([id]) => id === shared.id)).toHaveLength(3);
    expect(x.host.setWatcherConfig).toHaveBeenCalledOnce();
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].offerId).toBe(sdkOfferId);
    expect(x.resolveDispatch.mock.calls.filter(([id]) => id === personal.id)).toHaveLength(1);

    sdkUnavailable = false;
    x.changeAuthority();
    await vi.advanceTimersByTimeAsync(60_000);
    const reverifiedOfferId = x.host.setWatcherConfig.mock.lastCall?.[0].offerId;
    expect(reverifiedOfferId).not.toBe(sdkOfferId);

    sdkUnavailable = true;
    x.setDestination(shared);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(x.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
      enabled: true,
      destinations: [{ id: shared.id }, { id: personal.id }],
    });
    expect(x.host.setWatcherConfig.mock.lastCall?.[0].offerId).not.toBe(reverifiedOfferId);
    const sdkReads = () => x.request.mock.calls.filter(([path]) => path.endsWith(sdkQuery));
    expect(sdkReads()).toHaveLength(2);

    sdkUnavailable = false;
    const dispatchReads = x.resolveDispatch.mock.calls.length;
    x.consent(personal.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(x.controller.get().recording?.phase).toBe('live');
    expect(sdkReads()).toHaveLength(3);
    expect(x.resolveDispatch).toHaveBeenCalledTimes(dispatchReads);
  } finally {
    vi.useRealTimers();
  }
});
