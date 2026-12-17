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
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { aggregateSyncedQuestionAnswers } from '../matrix/client/clientSyncPolicy';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { buildCrossRoomThreadIndexEntry } from '../threads/cross-room/crossRoomThreadIndex';
import { readThreadSignals } from '../threads/cross-room/threadSignals';
import { ActivityRowItem } from './ActivityRowItem';
import { buildActivityRows } from './activityRows';

afterEach(cleanup);

it.each(['unchanged', 'answered', 'edited and answered', 'reordered', 'deleted'])(
  'labels only the actual answer when the mounted question is %s',
  async (change) => {
    const viewer = '@alice:example.org';
    const agent = '@mindroom_code:example.org';
    const roomId = '!questions:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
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
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    room.createThread('$root', root, [], false);
    const sync = async (incoming: MatrixEvent) => {
      await room.addLiveEvents([incoming], { addToState: false });
      mx.emit(ClientEvent.Event, incoming);
    };
    const prompt = (options: Record<string, string>) => ({
      msgtype: 'm.text',
      body: 'Which report?',
      'io.mindroom.interactive': { question_text: 'Which report?', options },
    });
    await sync(
      event('$q', -2000, {
        content: {
          ...prompt({ '✅': 'Good', '1': 'Good', '❌': 'Bad', '2': 'Bad' }),
          'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
        },
      })
    );
    expect(room.findEventById('$q')).toBeDefined();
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
    const won = change === 'answered' || change === 'edited and answered';
    if (edit) {
      const options: Record<string, string> =
        change === 'reordered'
          ? { '✅': 'Good', '2': 'Good', '❌': 'Bad', '1': 'Bad' }
          : { '✅': 'Good', '1': 'Good', '❌': 'Bad', '2': 'Bad', '➖': 'Mixed', '3': 'Mixed' };
      await sync(
        event('$edit', -1500, {
          content: {
            ...prompt(options),
            'm.new_content': prompt(options),
            'm.relates_to': { rel_type: RelationType.Replace, event_id: '$q' },
          },
        })
      );
    }
    if (won) {
      await sync(
        event('$accepted', -1000, {
          type: 'io.mindroom.interactive_answer',
          content: {
            version: 1,
            revision_event_id: edit ? '$edit' : '$q',
            selection_key: edit ? '3' : '1',
            answerer_user_id: '@bob:example.org',
            'io.mindroom.suppress_push': true,
            'm.relates_to': { rel_type: RelationType.Reference, event_id: '$q' },
          },
        })
      );
      expect(readThreadSignals(room, '$root', viewer, now).pendingQuestion).toBeUndefined();
    }
    if (change === 'deleted') {
      await sync(
        event('$redaction', -1000, { type: 'm.room.redaction', redacts: '$q', content: {} })
      );
      expect(room.findEventById('$q')?.isRedacted()).toBe(true);
    }
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Bad' })));
    expect(send).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    if (change === 'unchanged')
      expect(send).toHaveBeenCalledWith(
        roomId,
        '$root',
        'm.reaction',
        { 'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$q', key: '❌' } },
        expect.any(String)
      );
    if (won || change === 'unchanged') {
      expect(screen.queryByRole('button', { name: 'Bad' })).toBeNull();
      expect(screen.getByText(won ? 'Answered' : 'Answered: Bad')).toBeTruthy();
    } else {
      expect(screen.queryByText(/^Answered/)).toBeNull();
      expect(screen.getByRole('alert')).toBeTruthy();
    }
  }
);
