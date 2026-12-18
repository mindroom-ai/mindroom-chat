import {
  ClientEvent,
  EventTimelineSet,
  EventType,
  MatrixEventEvent,
  M_POLL_START,
  RelationsEvent,
  RelationType,
  RoomEvent,
  type IEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { closeClient } from '../../matrix/client/closeClient';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { findPollObserver, idlePollSnapshot, observePoll } from './pollHydration';
import { buildPollEditContent, buildPollStartContent } from './pollProtocol';
import { canEditPoll, derivePollResults } from './pollTally';
import {
  alice,
  bob,
  draft,
  end,
  event,
  pollId,
  setupPoll,
  vote,
} from './__tests__/pollTestFixtures';

const page = (events: ReturnType<typeof event>[], nextBatch?: string) => ({
  chunk: events.map(({ event: raw }) => raw as IEvent),
  ...(nextBatch ? { next_batch: nextBatch } : {}),
});

const tallyOf = (rootEvent: MatrixEvent, room: Room, candidateEvents: MatrixEvent[] = []) =>
  derivePollResults({ parsedStart: draft, rootEvent, room, viewerId: bob, candidateEvents });

const setupUndisclosedPoll = () => {
  const { mx, room, root: disclosedRoot } = setupPoll();
  const parsedStart = { ...draft, kind: 'undisclosed' } as const;
  const root = event({ ...disclosedRoot.event, content: buildPollStartContent(parsedStart) });
  const snapshot = () => findPollObserver(room, pollId)?.getSnapshot() ?? idlePollSnapshot;
  const results = () => {
    const { events, responsesLoaded } = snapshot();
    return derivePollResults({
      parsedStart,
      rootEvent: root,
      room,
      viewerId: bob,
      candidateEvents: events,
      responsesLoaded,
    });
  };
  return { mx, room, root, snapshot, results };
};

it('shares one load, paints existing relations immediately, and inspects every end across pages', async () => {
  const { mx, room, root } = setupPoll();
  const local = vote('$local', bob, 2, ['hill']);
  room.relations.aggregateChildEvent(local);
  const request = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([end('$unauthorized', bob, 4), end('$later', alice, 8)], 'next'))
    .mockResolvedValueOnce(
      page([local, end('$earliest', alice, 5), vote('$late', bob, 6, ['park'])])
    );
  const refresh = vi.fn();
  const close = observePoll(mx, room, pollId, root, refresh);
  const close2 = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  expect(tallyOf(root, room, observer?.getSnapshot().events).myAnswers).toEqual(['hill']);
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(
    room.roomId,
    pollId,
    RelationType.Reference,
    null,
    expect.objectContaining({ from: 'next' })
  );

  expect(tallyOf(root, room, observer?.getSnapshot().events)).toMatchObject({
    isEnded: true,
    myAnswers: ['hill'],
  });
  close();
  close2();
  await vi.waitFor(() => expect(findPollObserver(room, pollId)).toBeUndefined());
  expect(mx.listenerCount(ClientEvent.Event)).toBe(0);
  expect(root.listenerCount(MatrixEventEvent.Replaced)).toBe(0);
});

it('retains partial data across a failure, retries, and cancels a later request after unmount', async () => {
  const { mx, room, root } = setupPoll();
  const local = vote('$local', bob, 2, ['hill']);
  const request = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([local], 'next'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page([local]));
  const closed = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  await vi.waitFor(() => expect(observer?.getSnapshot().loadFailed).toBe(true));
  expect(observer?.getSnapshot().events.map((candidate) => candidate.getId())).toContain(
    local.getId()
  );
  observer?.retry();
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  request.mockImplementationOnce(
    (_room, _poll, _relation, _type, options) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      })
  );
  observer?.retry();
  const signal = request.mock.calls.at(-1)?.[4]?.abortSignal;
  closed();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});

it('aborts paging and detaches all listeners before stopping the client', async () => {
  const { mx, room, root } = setupPoll();
  const local = vote('$stored', bob, 2, ['hill']);
  await room.relations.aggregateChildEvent(local, room.getUnfilteredTimelineSet(), root);
  const collection = room.relations.getChildEventsForEvent(
    pollId,
    RelationType.Reference,
    local.getType()
  );
  if (!collection) throw new Error('Expected the SDK poll vote collection');
  const changes = [RelationsEvent.Add, RelationsEvent.Remove, RelationsEvent.Redaction];
  const relationListeners = () => changes.map((event) => collection.listenerCount(event));
  const sdkRelationListeners = relationListeners();
  const request = vi.spyOn(mx, 'fetchRelations');
  const sdkTimelineListeners = room.listenerCount(RoomEvent.Timeline);
  let finishPage: (result: Awaited<ReturnType<typeof mx.fetchRelations>>) => void = () => undefined;
  request.mockImplementation(
    () =>
      new Promise((resolve) => {
        finishPage = resolve;
      })
  );
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded');
  const unsubscribe = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  const signal = request.mock.calls[0]?.[4]?.abortSignal;
  expect(signal?.aborted).toBe(false);
  expect(relationListeners()).toEqual(sdkRelationListeners.map((count) => count + 1));
  expect(local.listenerCount(MatrixEventEvent.BeforeRedaction)).toBe(2);
  const stop = vi.spyOn(mx, 'stopClient').mockImplementation(() => {
    expect(signal?.aborted).toBe(true);
    expect(mx.listenerCount(ClientEvent.Event)).toBe(0);
    expect(room.listenerCount(RoomEvent.Timeline)).toBe(sdkTimelineListeners);
    expect(root.listenerCount(MatrixEventEvent.Replaced)).toBe(0);
    expect(relationListeners()).toEqual(sdkRelationListeners);
    expect(local.listenerCount(MatrixEventEvent.BeforeRedaction)).toBe(1);
  });
  closeClient(mx);
  expect(stop).toHaveBeenCalledOnce();
  expect(findPollObserver(room, pollId)).toBeUndefined();

  // Even a late response from a transport that ignored the abort cannot decrypt or page again.
  finishPage(page([local], 'next'));
  await Promise.resolve();
  observer?.retry();
  observePoll(mx, room, pollId, root, vi.fn())();
  expect(request).toHaveBeenCalledTimes(1);
  expect(decrypt).not.toHaveBeenCalled();
  expect(findPollObserver(room, pollId)).toBeUndefined();
  unsubscribe();
});

it('publishes SDK collection changes, live events and detached redactions', async () => {
  const { mx, room, root } = setupPoll();
  vi.spyOn(room.currentState, 'maySendRedactionForEvent').mockReturnValue(true);
  const former = vote('$previous', bob, 2, ['hill']);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue(page([former]));
  const closed = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  const results = () => tallyOf(root, room, observer?.getSnapshot().events);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['hill']));
  const first = vote('$first-live', bob, 1, ['hill']);
  await room.relations.aggregateChildEvent(first, room.getUnfilteredTimelineSet(), root);
  const responses = room.relations.getChildEventsForEvent(
    pollId,
    RelationType.Reference,
    first.getType()
  );
  if (!responses) throw new Error('Missing room relations');
  await vi.waitFor(() => expect(observer?.getSnapshot().events).toContain(first));
  const updated = vote('$updated', bob, 3, ['river']);
  await responses.addEvent(updated);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['river']));
  await responses.removeEvent(updated);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['hill']));
  const live = vote('$live', bob, 4, ['park']);
  mx.emit(ClientEvent.Event, live);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['park']));
  // A server page that raced a collection redaction cannot restore that event.
  const staleFirst = vote('$first-live', bob, 1, ['hill']);
  first.makeRedacted(
    event({ type: 'm.room.redaction', redacts: '$first-live', sender: bob }),
    room
  );
  vi.mocked(mx.fetchRelations).mockResolvedValue(page([live, former, staleFirst]));
  observer?.retry();
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  expect(
    observer?.getSnapshot().events.filter((candidate) => candidate.getId() === '$live')
  ).toHaveLength(1);
  expect(observer?.getSnapshot().events.map((candidate) => candidate.getId())).not.toContain(
    '$first-live'
  );
  room.emit(
    RoomEvent.Redaction,
    event({ type: 'm.room.redaction', redacts: '$live', sender: bob }),
    room
  );
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['hill']));
  closed();
});

it('rehydrates a mounted poll after a limited sync resets the timeline', async () => {
  const { mx, room, root } = setupPoll();
  vi.spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([]))
    .mockResolvedValueOnce(page([vote('$missed-during-gap', bob, 3, ['river'])]));
  const existingResetListeners = room.listenerCount(RoomEvent.TimelineReset);
  const close = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  expect(observer?.getSnapshot().events).toHaveLength(0);

  room.resetLiveTimeline();
  await vi.waitFor(() =>
    expect(observer?.getSnapshot().events.map((candidate) => candidate.getId())).toEqual([
      '$missed-during-gap',
    ])
  );
  close();
  await vi.waitFor(() =>
    expect(room.listenerCount(RoomEvent.TimelineReset)).toBe(existingResetListeners)
  );
});

it('drops a live vote redacted during a sync gap only after a complete rescan', async () => {
  const { mx, room, root } = setupPoll();
  const response = vote('$redacted-vote', bob, 2, ['hill']);
  await room.relations.aggregateChildEvent(response, room.getUnfilteredTimelineSet(), root);
  const partial = vote('$other-vote', alice, 3, ['river']);
  vi.spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([response]))
    .mockResolvedValueOnce(page([partial], 'next'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page([partial]));
  const close = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  const results = () => tallyOf(root, room, observer?.getSnapshot().events);
  try {
    mx.emit(ClientEvent.Event, response);
    await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
    expect(observer?.getSnapshot().events[0]).toBe(response);
    expect(results()).toMatchObject({ myAnswers: ['hill'], totalVoters: 1 });

    room.resetLiveTimeline();
    await vi.waitFor(() =>
      expect(observer?.getSnapshot()).toMatchObject({ responsesLoaded: false, loadFailed: true })
    );
    expect(results()).toMatchObject({ myAnswers: ['hill'], totalVoters: 2 });

    observer?.retry();
    expect(observer?.getSnapshot()).toMatchObject({ responsesLoaded: false, loadFailed: false });
    await vi.waitFor(() =>
      expect(observer?.getSnapshot()).toMatchObject({ responsesLoaded: true, loadFailed: false })
    );
    expect(room.relations.getAllChildEventsForEvent(pollId)).toContain(response);
    expect(results()).toMatchObject({ myAnswers: [], totalVoters: 1 });
  } finally {
    close();
  }
});

it('reopens an undisclosed poll and hides results when a sync gap redacts its live end', async () => {
  const { mx, room, root, snapshot, results } = setupUndisclosedPoll();
  const ending = end('$redacted-end', alice, 3);
  await room.relations.aggregateChildEvent(ending, room.getUnfilteredTimelineSet(), root);
  const response = vote('$vote', bob, 2, ['hill']);
  const request = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([response, ending]))
    .mockResolvedValueOnce(page([response]));
  const close = observePoll(mx, room, pollId, root, vi.fn());
  try {
    mx.emit(ClientEvent.Event, ending);
    await vi.waitFor(() => expect(snapshot().responsesLoaded).toBe(true));
    expect(results()).toMatchObject({ isEnded: true, showResults: true });

    room.resetLiveTimeline();
    await vi.waitFor(() => expect(snapshot().responsesLoaded).toBe(true));
    expect(room.relations.getAllChildEventsForEvent(pollId)).toContain(ending);
    expect(results()).toMatchObject({ isEnded: false, showResults: false, myAnswers: ['hill'] });
  } finally {
    close();
  }
  await vi.waitFor(() => expect(findPollObserver(room, pollId)).toBeUndefined());

  let failScan: (error: Error) => void = () => undefined;
  request.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        failScan = reject;
      })
  );
  const closeRemount = observePoll(mx, room, pollId, root, vi.fn());
  try {
    expect(snapshot()).toMatchObject({ responsesLoaded: false, loadFailed: false });
    expect(results()).toMatchObject({ isEnded: false, showResults: false });

    failScan(new Error('offline'));
    await vi.waitFor(() => expect(snapshot().loadFailed).toBe(true));
    expect(results()).toMatchObject({ isEnded: false, showResults: false });
  } finally {
    closeRemount();
  }
});

it('hides undisclosed results from a cached end until the relation scan confirms it', async () => {
  const { mx, room, root, snapshot, results } = setupUndisclosedPoll();
  const ending = end('$cached-end', alice, 3);
  const response = vote('$cached-vote', bob, 2, ['hill']);
  await room.relations.aggregateChildEvent(ending, room.getUnfilteredTimelineSet(), root);
  await room.relations.aggregateChildEvent(response, room.getUnfilteredTimelineSet(), root);
  let failScan: (error: Error) => void = () => undefined;
  vi.spyOn(mx, 'fetchRelations')
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failScan = reject;
        })
    )
    .mockResolvedValueOnce(page([response, ending]));
  const close = observePoll(mx, room, pollId, root, vi.fn());
  try {
    expect(snapshot()).toMatchObject({ responsesLoaded: false, loadFailed: false });
    expect(snapshot().events).toContain(ending);
    expect(results()).toMatchObject({ showResults: false, winnerIds: [] });

    failScan(new Error('offline'));
    await vi.waitFor(() => expect(snapshot().loadFailed).toBe(true));
    expect(snapshot().responsesLoaded).toBe(false);
    expect(results()).toMatchObject({ showResults: false, winnerIds: [] });

    findPollObserver(room, pollId)?.retry();
    expect(snapshot()).toMatchObject({ responsesLoaded: false, loadFailed: false });
    expect(results().showResults).toBe(false);
    await vi.waitFor(() => expect(snapshot().responsesLoaded).toBe(true));
    expect(results()).toMatchObject({ isEnded: true, showResults: true, winnerIds: ['hill'] });
  } finally {
    close();
  }
});

it('does not restore a cached end on remount if the first scan omitted it', async () => {
  const { mx, room, root, snapshot, results } = setupUndisclosedPoll();
  const ending = end('$cache-only-end', alice, 3);
  await room.relations.aggregateChildEvent(ending, room.getUnfilteredTimelineSet(), root);
  vi.spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([]))
    .mockRejectedValueOnce(new Error('offline'));
  const close = observePoll(mx, room, pollId, root, vi.fn());
  try {
    expect(snapshot().events).toContain(ending);
    await vi.waitFor(() => expect(snapshot().responsesLoaded).toBe(true));
    expect(results().isEnded).toBe(false);
  } finally {
    close();
  }
  await vi.waitFor(() => expect(findPollObserver(room, pollId)).toBeUndefined());
  expect(room.relations.getAllChildEventsForEvent(pollId)).toContain(ending);

  const closeRemount = observePoll(mx, room, pollId, root, vi.fn());
  try {
    expect(results()).toMatchObject({ isEnded: false, showResults: false });
    await vi.waitFor(() => expect(snapshot().loadFailed).toBe(true));
    expect(results()).toMatchObject({ isEnded: false, showResults: false });
  } finally {
    closeRemount();
  }
});

it('keeps a newly aggregated live vote omitted from the post-reset scan', async () => {
  const { mx, room, root } = setupPoll();
  const previous = vote('$previous', bob, 2, ['hill']);
  const live = vote('$during-scan', bob, 3, ['river']);
  await room.relations.aggregateChildEvent(previous, room.getUnfilteredTimelineSet(), root);
  let finishScan: (result: Awaited<ReturnType<typeof mx.fetchRelations>>) => void = () => undefined;
  vi.spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce(page([previous]))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishScan = resolve;
        })
    );
  const close = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  try {
    await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
    room.resetLiveTimeline();
    expect(observer?.getSnapshot().responsesLoaded).toBe(false);

    await room.relations.aggregateChildEvent(live, room.getUnfilteredTimelineSet(), root);
    await vi.waitFor(() => expect(observer?.getSnapshot().events).toContain(live));

    finishScan(page([previous]));
    await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
    expect(observer?.getSnapshot().events).toContain(live);
    expect(tallyOf(root, room, observer?.getSnapshot().events).myAnswers).toEqual(['river']);
  } finally {
    close();
  }
  await vi.waitFor(() => expect(findPollObserver(room, pollId)).toBeUndefined());

  // A live delta omitted from the scan is not evidence that the SDK baseline is stale.
  vi.mocked(mx.fetchRelations).mockResolvedValueOnce(page([previous, live]));
  const closeRemount = observePoll(mx, room, pollId, root, vi.fn());
  try {
    const snapshot = findPollObserver(room, pollId)?.getSnapshot();
    expect(snapshot?.responsesLoaded).toBe(false);
    expect(snapshot?.events).toContain(live);
  } finally {
    closeRemount();
  }
});

it('supersedes an in-flight scan after a limited sync and recovers a missed vote', async () => {
  const { mx, room, root } = setupPoll();
  const cached = vote('$cached', bob, 2, ['hill']);
  await room.relations.aggregateChildEvent(cached, room.getUnfilteredTimelineSet(), root);
  type Page = Awaited<ReturnType<typeof mx.fetchRelations>>;
  let finishFirst: (result: Page) => void = () => undefined;
  let finishSecond: (result: Page) => void = () => undefined;
  const request = vi
    .spyOn(mx, 'fetchRelations')
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirst = resolve;
      })
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishSecond = resolve;
      })
    );
  const close = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  try {
    room.resetLiveTimeline();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[4]?.abortSignal?.aborted).toBe(true);

    // A transport can finish the aborted request while the fresh scan is still pending.
    finishFirst(page([]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(observer?.getSnapshot().responsesLoaded).toBe(false);
    expect(observer?.getSnapshot().events).toContain(cached);
    observer?.retry();
    expect(request).toHaveBeenCalledTimes(2);

    finishSecond(page([vote('$missed-during-gap', bob, 3, ['river'])]));
    await vi.waitFor(() =>
      expect(observer?.getSnapshot()).toMatchObject({ responsesLoaded: true })
    );
    expect(observer?.getSnapshot().events.map((candidate) => candidate.getId())).toEqual([
      '$missed-during-gap',
    ]);
  } finally {
    close();
  }
});

it('ignores a reset outside the unfiltered room timeline', async () => {
  const { mx, room, root } = setupPoll();
  const request = vi.spyOn(mx, 'fetchRelations').mockResolvedValue(page([]));
  const close = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  try {
    await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
    room.emit(RoomEvent.TimelineReset, room, new EventTimelineSet(room), false);
    expect(request).toHaveBeenCalledOnce();
    expect(observer?.getSnapshot().responsesLoaded).toBe(true);
  } finally {
    close();
  }
});

it.each(['undisclosed', 'disclosed'] as const)(
  'hides results and blocks editing until the latest replacement decrypts to %s',
  async (kind) => {
    const { mx, room, root } = setupPoll();
    const clear = buildPollEditContent(M_POLL_START.name, pollId, { ...draft, kind });
    const sealed = event({
      event_id: '$start-edit',
      sender: alice,
      origin_server_ts: 3,
      type: EventType.RoomMessageEncrypted,
      content: { 'm.relates_to': clear['m.relates_to'], ciphertext: 'sample' },
    });
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue(page([]));
    const stopKeepingEdits = keepSyncedEdits(mx);
    mx.emit(ClientEvent.Event, sealed);
    const results = (candidateEvents: MatrixEvent[], optimisticEnd = false) =>
      derivePollResults({
        // The row can still have the old readable start when the observer first repaints.
        parsedStart: draft,
        rootEvent: root,
        room,
        viewerId: alice,
        candidateEvents,
        optimisticEnd,
      });
    const refresh = vi.fn();
    const close = observePoll(mx, room, pollId, root, refresh);
    const observer = findPollObserver(room, pollId);
    try {
      expect(results([]).showResults).toBe(false);
      await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
      const current = () => results(observer?.getSnapshot().events ?? []);
      const permission = {
        rootEvent: root,
        room,
        viewerId: alice,
        responsesLoaded: true,
        loadFailed: false,
      };
      expect(current()).toMatchObject({ showResults: false, undecryptableCount: 1 });
      expect(canEditPoll({ ...permission, results: current() })).toBe(false);
      expect(results([], true)).toMatchObject({ isEnded: true, showResults: false });
      expect(results([end('$confirmed-end', alice, 5)])).toMatchObject({
        isEnded: true,
        showResults: true,
      });

      await sealed.attemptDecryption({
        decryptEvent: async () => {
          throw new Error('missing key');
        },
      } as never);
      expect(current().showResults).toBe(false);
      refresh.mockClear();
      await sealed.attemptDecryption(
        {
          decryptEvent: async () => ({ clearEvent: { type: root.getType(), content: clear } }),
        } as never,
        { isRetry: true }
      );
      await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(current()).toMatchObject({ showResults: kind === 'disclosed', undecryptableCount: 0 });
      expect(canEditPoll({ ...permission, results: current() })).toBe(true);
    } finally {
      close();
      stopKeepingEdits();
    }
    await vi.waitFor(() => expect(sealed.listenerCount(MatrixEventEvent.Decrypted)).toBe(0));
  }
);

it.each(['live', 'history'] as const)(
  'prefers a decrypted vote over a failed %s copy',
  async (failedSource) => {
    const { mx, room, root } = setupPoll();
    const clear = vote('$duplicate', bob, 3, ['river']);
    const live = event({
      ...clear.event,
      type: EventType.RoomMessageEncrypted,
      content: {
        'm.relates_to': { rel_type: RelationType.Reference, event_id: pollId },
        ciphertext: 'sample',
      },
    });
    const decrypt = (candidate: MatrixEvent, source: 'live' | 'history') =>
      candidate.attemptDecryption({
        decryptEvent: async () => {
          if (source === failedSource) throw new Error('missing key');
          return { clearEvent: { type: clear.getType(), content: clear.getContent() } };
        },
      } as never);
    await decrypt(live, 'live');
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue(page([live]));
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation((candidate) =>
      decrypt(candidate, 'history')
    );

    const close = observePoll(mx, room, pollId, root, vi.fn());
    const observer = findPollObserver(room, pollId);
    const expectFailed = (copy: MatrixEvent | undefined) => {
      expect(copy?.getType()).toBe('m.room.message');
      expect(copy?.getContent()).toMatchObject({ msgtype: 'm.bad.encrypted' });
      expect(copy?.isDecryptionFailure()).toBe(true);
    };
    try {
      if (failedSource === 'live') {
        expectFailed(live);
        mx.emit(ClientEvent.Event, live);
      }
      await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
      if (failedSource === 'history') {
        expectFailed(observer?.getSnapshot().events[0]);
        mx.emit(ClientEvent.Event, live);
      }
      await vi.waitFor(() =>
        expect(tallyOf(root, room, observer?.getSnapshot().events)).toMatchObject({
          undecryptableCount: 0,
          myAnswers: ['river'],
        })
      );
    } finally {
      close();
    }
  }
);

it('updates a currently undecryptable reference when its keys arrive', async () => {
  const { mx, room, root } = setupPoll();
  const sealed = event({
    event_id: '$sealed',
    sender: bob,
    type: 'm.room.encrypted',
    content: {
      'm.relates_to': { rel_type: 'm.reference', event_id: pollId },
      ciphertext: 'sample',
    },
  });
  await sealed.attemptDecryption({
    decryptEvent: async () => {
      throw new Error('missing key');
    },
  } as never);
  vi.spyOn(mx, 'getEventMapper').mockReturnValue(() => sealed);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue(page([sealed]));
  const closed = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  const results = () => tallyOf(root, room, observer?.getSnapshot().events);
  await vi.waitFor(() => expect(results().undecryptableCount).toBe(1));
  const clear = vote('$sealed', bob, 3, ['river']);
  await sealed.attemptDecryption(
    {
      decryptEvent: async () => ({
        clearEvent: { type: clear.getType(), content: clear.getContent() },
      }),
    } as never,
    { isRetry: true }
  );
  await vi.waitFor(() =>
    expect(results()).toMatchObject({ undecryptableCount: 0, myAnswers: ['river'] })
  );
  closed();
  await vi.waitFor(() => expect(sealed.listenerCount(MatrixEventEvent.Decrypted)).toBe(0));
});
