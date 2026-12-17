// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, RelationType, Room, type IEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { createInitializedThreadForRoot } from '../event-store/sdk/threadBootstrapSdk';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { buildCrossRoomThreadIndexEntry } from '../threads/cross-room/crossRoomThreadIndex';
import { readThreadSignals } from '../threads/cross-room/threadSignals';
import { ActivityRowItem } from './ActivityRowItem';
import { buildActivityRows } from './activityRows';

afterEach(cleanup);

it.each([false, true])(
  'labels only the actual answer (winner arrived before click: %s)',
  async (won) => {
    const viewer = '@alice:example.org';
    const agent = '@mindroom_code:example.org';
    const roomId = '!questions:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    const room = new Room(roomId, mx, viewer, { timelineSupport: true });
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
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
    const thread = createInitializedThreadForRoot(room, root);
    thread.addEvents(
      [
        event('$q', -2000, {
          content: {
            msgtype: 'm.text',
            body: 'Which report?',
            'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
            'io.mindroom.interactive': {
              question_text: 'Which report?',
              options: { '✅': 'Good', '1': 'Good', '❌': 'Bad', '2': 'Bad' },
            },
          },
        }),
      ],
      false
    );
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
    if (won) {
      await room.addLiveEvents(
        [
          event('$accepted', -1000, {
            type: 'io.mindroom.interactive_answer',
            content: {
              version: 1,
              revision_event_id: '$q',
              selection_key: '1',
              answerer_user_id: '@bob:example.org',
              'io.mindroom.suppress_push': true,
              'm.relates_to': { rel_type: RelationType.Reference, event_id: '$q' },
            },
          }),
        ],
        { addToState: false }
      );
    }
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Bad' })));
    expect(send).toHaveBeenCalledTimes(won ? 0 : 1);
    expect(screen.queryByRole('button', { name: 'Bad' })).toBeNull();
    expect(screen.getByText(won ? 'Answered' : 'Answered: Bad')).toBeTruthy();
  }
);
