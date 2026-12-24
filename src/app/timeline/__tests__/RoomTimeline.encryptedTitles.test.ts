import React from 'react';
import { act } from 'react-test-renderer';
import { Direction, MatrixEvent, RelationType, type IEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import {
  compactPlaceholderType,
  create,
  createControlledRoomTimelineHarness,
  harnessSyncEngine,
  makeEvent,
  makeRoom,
  matrixClientMock,
  waitForCondition,
} from '../test-utils/RoomTimeline.test.shared';
import { saveCachedThreadSummaries, saveThreadEventsToCache } from '../../event-store/cache/db';
import {
  clearThreadSummarySharedState,
  getThreadSummaryStateSnapshot,
  useThreadSummaryStateMap,
} from '../../event-store/threads/threadSummaryState';
import type { ThreadRecord } from '../../event-store/threads/types';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

const roomId = '!titles:example.org';
const { sessionId, scheduler } = harnessSyncEngine;
const summaries = () => getThreadSummaryStateSnapshot(sessionId, roomId);
importBeforeTests(() => import('../RoomTimeline'));

const wire = (id: string, root: string, title?: string, edit?: string): IEvent => ({
  event_id: id,
  room_id: roomId,
  type: 'm.room.encrypted',
  sender: '@helper:example.org',
  origin_server_ts: edit ? 20 : 10,
  content: {
    ciphertext: title ?? '',
    'm.relates_to': { rel_type: edit ? RelationType.Replace : RelationType.Thread, event_id: root },
  },
  unsigned: {},
});

const showCompact = async (ids: string[], encrypted = true) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Controlled = createControlledRoomTimelineHarness(RoomTimeline as never);
  const roots = ids.map((id, i) => makeEvent(id, { isThreadRoot: true, ts: ids.length - i }));
  const room = makeRoom({ roomId, liveEvents: roots });
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(encrypted);
  matrixClientMock.decryptEventIfNeeded.mockImplementation(async (event: MatrixEvent) => {
    const { ciphertext, ...relation } = event.getWireContent();
    const message = ciphertext
      ? {
          msgtype: 'm.notice',
          body: ciphertext,
          'io.mindroom.thread_summary': { version: 1, summary: ciphertext },
        }
      : { msgtype: 'm.text', body: 'Later reply' };
    Object.assign(event, {
      clearEvent: { type: 'm.room.message', content: { ...message, 'm.new_content': message, ...relation } },
    });
  });
  function List() {
    const summaryMap = useThreadSummaryStateMap({ roomId, sessionId });
    return React.createElement(Controlled, { room, summaryMap, initialViewMode: 'compact' });
  }
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(List));
  });
  const title = (root: string) => {
    const cards = view.root.findByType(compactPlaceholderType).props.threadRecordMap as ReadonlyMap<
      string,
      ThreadRecord
    >;
    return cards.get(root)?.presentation.summaryInfo?.summaryText;
  };
  return { view, title };
};

afterEach(() => {
  scheduler.abortAll();
  clearThreadSummarySharedState(sessionId);
  vi.restoreAllMocks();
});

it('shows an encrypted title behind the synced tail on first opening Compact', async () => {
  const fetch = matrixClientMock.fetchRelations;
  fetch.mockResolvedValueOnce({ chunk: [wire('$later', '$root')], next_batch: 'older' });
  fetch.mockResolvedValueOnce({ chunk: [wire('$notice', '$root', 'Release notes')], next_batch: 'unused' });
  const { view, title } = await showCompact(['$root']);
  try {
    await act(async () => waitForCondition(() => summaries().has('$root')));
    expect(title('$root')).toBe('Release notes');
    expect(fetch.mock.calls.map(([, , relation, , opts]) => [relation, opts])).toEqual([
      [RelationType.Thread, expect.objectContaining({ dir: Direction.Backward, recurse: false })],
      [RelationType.Thread, expect.objectContaining({ from: 'older', recurse: false })],
    ]);
    expect(saveCachedThreadSummaries).toHaveBeenCalled();
    expect(saveThreadEventsToCache).not.toHaveBeenCalled();
  } finally {
    act(() => view.unmount());
  }
});
