import React from 'react';
import { Direction, MatrixEvent, MatrixEventEvent, RelationType, type IEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import {
  act,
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
import { deferred } from '../../threads/open/test-utils/deferred';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

const roomId = '!titles:example.org';
const { sessionId, scheduler } = harnessSyncEngine;
const summaries = () => getThreadSummaryStateSnapshot(sessionId, roomId);
importBeforeTests(() => import('../RoomTimeline'));

const wire = (id: string, root: string, title?: string, edit = false): IEvent => ({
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
  const syncedTail = makeEvent('$later', { roomId, ts: 30, threadRootId: ids[0], encrypted });
  const room = makeRoom({ roomId, liveEvents: [...roots, syncedTail] });
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(encrypted);
  matrixClientMock.decryptEventIfNeeded.mockImplementation(async (event: MatrixEvent) => {
    const { ciphertext, session_id, ...relation } = event.getWireContent();
    if (session_id === 'waiting' || event.getRoomId() !== roomId) return;
    const message = ciphertext
      ? {
          msgtype: 'm.notice',
          body: ciphertext,
          'io.mindroom.thread_summary': { version: 1, summary: ciphertext },
        }
      : { msgtype: 'm.text', body: 'Later reply' };
    Object.assign(event, {
      clearEvent: {
        type: 'm.room.message',
        content: { ...message, 'm.new_content': message, ...relation },
      },
    });
  });
  function List() {
    const [opened, open] = React.useState<string>();
    const summaryMap = useThreadSummaryStateMap({ roomId, sessionId });
    return opened
      ? React.createElement('p', null, opened)
      : React.createElement(Controlled, {
          room,
          summaryMap,
          initialViewMode: 'compact',
          extraProps: { onOpenThread: open },
        });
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
  fetch.mockResolvedValueOnce({
    chunk: [wire('$notice', '$root', 'Release notes')],
    next_batch: 'unused',
  });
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

const idle = () => act(async () => waitForCondition(() => scheduler.pendingJobs().length === 0));

it('ignores a redacted notice, uses the surviving edited title, and retries only the failed read', async () => {
  const notice = wire('$notice', '$edited', 'Original');
  const edit = { ...wire('$edit', '$notice', 'Revised', true), room_id: undefined };
  notice.unsigned = { 'm.relations': { 'm.replace': edit } };
  const redacted = wire('$deleted', '$edited', 'Deleted');
  redacted.unsigned = {
    redacted_because: { ...wire('$redaction', '$edited'), type: 'm.room.redaction' },
  };
  const fetch = matrixClientMock.fetchRelations;
  fetch.mockResolvedValueOnce({ chunk: [redacted, notice] });
  fetch.mockResolvedValueOnce({ chunk: [] });
  fetch.mockRejectedValue(new Error('network unavailable'));
  const ids = ['$edited', '$untitled', '$retry'];
  const first = await showCompact(ids);
  await idle();
  expect(first.title('$edited')).toBe('Revised');
  expect(summaries().get('$edited')?.replacingEventId).toBe('$edit');
  expect(fetch.mock.calls.slice(0, ids.length).map(([, id]) => id)).toEqual(ids);
  const failedAttempts = fetch.mock.calls.length - ids.length;
  act(() => first.view.unmount());

  fetch.mockResolvedValueOnce({ chunk: [wire('$recovered', '$retry', 'Recovered')] });
  fetch.mockResolvedValue({ chunk: [] });
  const back = await showCompact(ids);
  await idle();
  expect(back.title('$retry')).toBe('Recovered');
  expect(fetch.mock.calls.map(([, id]) => id)).toEqual([
    ...ids,
    ...Array<string>(failedAttempts + 1).fill('$retry'),
  ]);
  act(() => back.view.unmount());
});

it('continues queued title reads when a thread replaces the Compact list', async () => {
  const first = deferred<{ chunk: IEvent[] }>();
  const fetch = matrixClientMock.fetchRelations;
  fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(first.promise);
  const pending = wire('$notice', '$third', 'Also found');
  pending.content.session_id = 'waiting';
  fetch.mockResolvedValueOnce({ chunk: [pending] });
  const { view } = await showCompact(['$first', '$second', '$third']);
  expect(fetch).toHaveBeenCalledTimes(2);
  const open = view.root.findByType(compactPlaceholderType).props.onThreadClick as (
    id: string
  ) => void;
  act(() => open('$first'));
  expect(view.root.findAllByType(compactPlaceholderType)).toHaveLength(0);
  first.resolve({ chunk: [] });
  await idle();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(summaries().has('$third')).toBe(false);
  const copy = matrixClientMock.decryptEventIfNeeded.mock.calls.find(
    ([row]) => row.getId() === '$notice'
  )![0];
  await act(async () => {
    delete copy.getWireContent().session_id;
    await matrixClientMock.decryptEventIfNeeded(copy);
    copy.emit(MatrixEventEvent.Decrypted, copy);
  });
  expect(summaries().get('$third')?.summaryText).toBe('Also found');
  expect(pending.content.session_id).toBe('waiting');
  expect(fetch).toHaveBeenCalledTimes(3);
  act(() => view.unmount());
});

it('does not request titles for a plain room', async () => {
  const { view } = await showCompact(['$plain'], false);
  await idle();
  expect(matrixClientMock.fetchRelations).not.toHaveBeenCalled();
  act(() => view.unmount());
});
