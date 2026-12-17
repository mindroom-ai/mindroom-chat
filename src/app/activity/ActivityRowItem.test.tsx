// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  insertCachedRoomTimeline,
  restoreCachedRoomThreads,
} from '../event-store/sdk/roomTimelineSdk';
import { aggregateSyncedQuestionAnswers } from '../matrix/client/clientSyncPolicy';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { buildCrossRoomThreadIndexEntry } from '../threads/cross-room/crossRoomThreadIndex';
import { readThreadSignals } from '../threads/cross-room/threadSignals';
import { deferred } from '../threads/open/test-utils/deferred';
import { ActivityRowItem } from './ActivityRowItem';
import { buildActivityRows } from './activityRows';

afterEach(cleanup);

it.each([
  'unchanged',
  'answered',
  'edited and answered',
  'reordered',
  'deleted',
  'cold with winner',
  'cold cached reply with winner',
  'cold with decrypting winner',
  'cold winner already synced',
  'cold with edit',
  'cold fetch failed',
  'cold unchanged',
  'cold deactivated during history',
])(
  'labels only the actual answer when the mounted question is %s',
  async (change) => {
    const viewer = '@alice:example.org';
    const agent = '@mindroom_code:example.org';
    const roomId = '!questions:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const request = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    mx.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
    const cold = change.startsWith('cold');
    const sends = change === 'unchanged' || change === 'cold unchanged';
    const previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    onTestFinished(() => {
      Thread.hasServerSideSupport = previousThreadSupport;
    });
    const room = new Room(roomId, mx, viewer, { timelineSupport: true });
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    onTestFinished(keepSyncedEdits(mx));
    onTestFinished(aggregateSyncedQuestionAnswers(mx));
    const send = vi.spyOn(mx, 'sendEvent').mockResolvedValue({ event_id: '$sent' });
    const now = Date.now();
    const event = (event_id: string, time: number, fields: Partial<IEvent>) =>
      new MatrixEvent({
        event_id,
        room_id: roomId,
        sender: agent,
        type: 'm.room.message',
        origin_server_ts: now + time,
        ...fields,
      });
    const root = event('$root', -4000, {
      sender: viewer,
      content: { msgtype: 'm.text', body: 'Prepare report' },
    });
    const sync = async (incoming: MatrixEvent) => {
      await room.addLiveEvents([incoming], { addToState: false });
      mx.emit(ClientEvent.Event, incoming);
    };
    const prompt = (options: Record<string, string>) => ({
      msgtype: 'm.text',
      body: 'Which report?',
      'io.mindroom.interactive': { question_text: 'Which report?', options },
    });
    const options = { '✅': 'Good', '1': 'Good', '❌': 'Bad', '2': 'Bad' };
    const question = event('$q', -2000, {
      content: {
        ...prompt(options),
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      },
    });
    const replacement = (choices: Record<string, string>) =>
      event('$edit', -1500, {
        content: {
          ...prompt(choices),
          'm.new_content': prompt(choices),
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$q' },
        },
      });
    const reference = { rel_type: RelationType.Reference, event_id: '$q' };
    const receipt = (rev = '$q') =>
      event('$accepted', -1000, {
        type: 'io.mindroom.interactive_answer',
        content: {
          version: 1,
          revision_event_id: rev,
          selection_key: rev === '$edit' ? '3' : '1',
          answerer_user_id: '@bob:example.org',
          'io.mindroom.suppress_push': true,
          'm.relates_to': reference,
        },
      });
    const fetch = vi.spyOn(mx, 'fetchRelations');
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root.event);
    const decrypting = change === 'cold with decrypting winner';
    const finishDecryptions = new Map<string, () => void>();
    if (decrypting) {
      type CryptoBackend = Parameters<MatrixEvent['attemptDecryption']>[0];
      const decryptEvent: CryptoBackend['decryptEvent'] = (candidate) =>
        new Promise((resolve) => {
          finishDecryptions.set(candidate.getId()!, () =>
            resolve({ clearEvent: { type: receipt().getType(), content: receipt().getContent() } })
          );
        });
      const crypto = { decryptEvent } as CryptoBackend;
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation((candidate) =>
        candidate.getDecryptionPromise() ??
        (candidate.shouldAttemptDecryption() ? candidate.attemptDecryption(crypto) : Promise.resolve())
      );
    }
    const cachedReply = change === 'cold cached reply with winner';
    if (cold) {
      if (cachedReply) restoreCachedRoomThreads(room, [{ rootEvent: root, latestReply: question }]);
      else {
        root.setUnsigned({
          'm.relations': {
            'm.thread': { count: 1, latest_event: question.event, current_user_participated: true },
          },
        });
        await insertCachedRoomTimeline({ mx, room, events: [root] });
      }
      expect(room.getThread('$root')?.initialEventsFetched).toBe(false);
      expect(!!room.findEventById('$q')).toBe(cachedReply);
      const encrypted = {
        type: 'm.room.encrypted',
        content: { 'm.relates_to': reference, ciphertext: 'opaque' },
      };
      const history = decrypting
        ? [
            event('$other', -900, { ...encrypted, sender: viewer }),
            event('$accepted', -1000, encrypted),
          ]
        : change === 'cold with winner' || cachedReply
          ? [receipt()]
          : change === 'cold with edit'
            ? [replacement(options)]
            : [];
      if (change === 'cold fetch failed' || change === 'cold winner already synced')
        request.mockRejectedValueOnce(new Error('offline'));
      else
        request.mockResolvedValue({
          chunk: [...history.map((candidate) => candidate.event), question.event],
        });
    } else {
      room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
      await room.createThread('$root', root, [], false).initialize();
      await sync(question);
      expect(room.findEventById('$q')).toBeDefined();
    }
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: '$root',
      currentUserId: viewer,
    })!;
    const row = buildActivityRows({
      entries: [entry],
      signals: () => readThreadSignals(room, '$root', viewer, now),
      invites: [],
      now,
      showAutomations: false,
    }).rows[0]!;
    expect(row.kind).toBe('question');
    render(
      <MatrixClientProvider value={mx}>
        <ActivityRowItem row={row} onOpen={() => undefined} />
      </MatrixClientProvider>
    );
    const edit = change === 'edited and answered' || change === 'reordered';
    const syncedWinner = change === 'cold winner already synced';
    const won = change === 'answered' || change === 'edited and answered' || syncedWinner;
    if (edit) {
      await sync(
        replacement(
          change === 'reordered'
            ? { '✅': 'Good', '2': 'Good', '❌': 'Bad', '1': 'Bad' }
            : { ...options, '➖': 'Mixed', '3': 'Mixed' }
        )
      );
    }
    if (won) {
      await sync(receipt(edit ? '$edit' : '$q'));
      expect(readThreadSignals(room, '$root', viewer, now).pendingQuestion).toBeUndefined();
    }
    if (change === 'deleted') {
      await sync(
        event('$redaction', -1000, { type: 'm.room.redaction', redacts: '$q', content: {} })
      );
      expect(room.findEventById('$q')?.isRedacted()).toBe(true);
    }
    if (cold) expect(fetch).not.toHaveBeenCalled();
    const deferredHistory =
      change === 'cold deactivated during history'
        ? deferred<{ chunk: Partial<IEvent>[] }>()
        : undefined;
    if (deferredHistory) {
      request.mockImplementation((_method, path) =>
        path.includes('/relations/') ? deferredHistory.promise : Promise.resolve({ chunk: [] })
      );
    }
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Bad' })));
    if (deferredHistory) {
      expect(request.mock.calls.some(([, path]) => path.includes('/relations/'))).toBe(true);
      expect(send).not.toHaveBeenCalled();
      const thread = room.getThread('$root');
      expect(thread?.initialEventsFetched).toBe(false);
      markClientDeactivated(mx);
      expect(mx.getBackgroundAbortSignal().aborted).toBe(false);
      await act(async () => deferredHistory.resolve({ chunk: [question.event] }));
      expect(mx.getRoom(roomId)).toBe(room);
      expect(room.getThread('$root')).toBe(thread);
      expect(thread?.initialEventsFetched).toBe(true);
    }
    if (decrypting) {
      try {
        const loaded = room.getThread('$root')?.events ?? [];
        for (const id of ['$accepted', '$other']) {
          expect(
            loaded.find((candidate) => candidate.getId() === id)?.getDecryptionPromise()
          ).toBeInstanceOf(Promise);
        }
        expect(send).not.toHaveBeenCalled();
        await act(async () => finishDecryptions.get('$accepted')?.());
        expect(screen.getByText('Answered')).toBeTruthy();
      } finally {
        await act(async () => finishDecryptions.forEach((finish) => finish()));
      }
    }
    expect(send).toHaveBeenCalledTimes(sends ? 1 : 0);
    if (syncedWinner) expect(fetch).not.toHaveBeenCalled();
    else if (cold) {
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        roomId,
        '$root',
        null,
        null,
        expect.objectContaining({ recurse: true })
      );
    }
    if (sends)
      expect(send).toHaveBeenCalledWith(
        roomId,
        '$root',
        'm.reaction',
        { 'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$q', key: '❌' } },
        expect.any(String)
      );
    if (won || change === 'cold with winner' || cachedReply || decrypting || sends) {
      expect(screen.queryByRole('button', { name: 'Bad' })).toBeNull();
      expect(screen.getByText(sends ? 'Sent' : 'Answered')).toBeTruthy();
    } else {
      expect(screen.queryByText(/^Answered/)).toBeNull();
      expect(screen.getByRole('alert')).toBeTruthy();
    }
  }
);
