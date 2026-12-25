import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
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
} from '../test-utils/RoomTimeline.test.shared';
import * as repository from '../../event-store/cache/eventRepository';
import * as edits from '../../event-store/cache/eventCacheEditUtils';
import { resetCacheStoreForTesting, saveCachedThreadSummaries } from '../../event-store/cache/db';
import {
  clearThreadSummarySharedState,
  getThreadSummaryStateSnapshot,
  storeThreadSummaryInState,
  useThreadSummaryStateMap,
} from '../../event-store/threads/threadSummaryState';
import type { ThreadRecord } from '../../event-store/threads/types';
import { deferred } from '../../threads/open/test-utils/deferred';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

const roomId = '!titles:example.org';
const { sessionId, scheduler } = harnessSyncEngine;
const summaries = () => getThreadSummaryStateSnapshot(sessionId, roomId);
importBeforeTests(() => import('../RoomTimeline'));
const resume = vi.hoisted(() => new Set<() => void>());
vi.mock('../../lib/hooks/usePageResume', async () => {
  const { useEffect } = await import('react');
  return {
    usePageResume(callback: () => void) {
      useEffect(() => {
        resume.add(callback);
        return () => {
          resume.delete(callback);
        };
      }, [callback]);
    },
  };
});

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
  const roots = ids.map((id, i) =>
    makeEvent(id, { isThreadRoot: id !== '$standalone', ts: ids.length - i })
  );
  const room = makeRoom({ roomId, liveEvents: roots });
  roots.forEach((root) => {
    const id = root.getId();
    if (id === '$standalone') return;
    const relation = { rel_type: RelationType.Thread, event_id: id };
    room.createThread(id, root, [
      makeEvent(`${id}-tail`, { roomId, ts: 30, threadRootId: id, relation, encrypted }),
    ]);
  });
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(encrypted);
  matrixClientMock.decryptEventIfNeeded.mockImplementation(async (event: MatrixEvent) => {
    const { ciphertext, session_id, ...relation } = event.getWireContent();
    if (session_id === 'waiting' || session_id === 'older' || event.getRoomId() !== roomId) return;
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
  resume.clear();
  resetCacheStoreForTesting();
  globalThis.indexedDB = new IDBFactory();
  matrixClientMock.fetchRelations.mockReset();
  clearThreadSummarySharedState(sessionId);
  vi.restoreAllMocks();
});

it('shows an encrypted title behind the synced tail on first opening Compact', async () => {
  const persist = vi.spyOn(repository, 'persistRoomChunkWithPreferLive');
  const fetch = matrixClientMock.fetchRelations;
  fetch.mockResolvedValueOnce({ chunk: [wire('$later', '$root')], next_batch: 'older' });
  fetch.mockResolvedValueOnce({
    chunk: [wire('$nearby', '$root'), wire('$notice', '$root', 'Release notes')],
    next_batch: 'unused',
  });
  const { view, title } = await showCompact(['$root']);
  try {
    await idle();
    expect(title('$root')).toBe('Release notes');
    expect(fetch.mock.calls.map(([, , relation, , opts]) => [relation, opts])).toEqual([
      [RelationType.Thread, expect.objectContaining({ dir: Direction.Backward, recurse: false })],
      [RelationType.Thread, expect.objectContaining({ from: 'older', recurse: false })],
    ]);
    expect(saveCachedThreadSummaries).toHaveBeenCalled();
    expect(persist.mock.calls.map(([{ chunk }]) => chunk.map((row) => row.event_id))).toEqual([
      ['$notice'],
    ]);
  } finally {
    act(() => view.unmount());
  }
});

const idle = () =>
  act(async () => vi.waitFor(() => expect(scheduler.pendingJobs()).toHaveLength(0)));

it('ignores a redacted notice, uses the surviving edited title, and retries only the failed read', async () => {
  // The timeline harness normally serializes only event.event, dropping applied edits.
  const real = await vi.importActual<typeof edits>('../../event-store/cache/eventCacheEditUtils');
  vi.spyOn(edits, 'serializeEventsForCache').mockImplementation(real.serializeEventsForCache);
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
  const ids = ['$edited', '$untitled', '$retry', '$standalone'];
  const first = await showCompact(ids);
  await idle();
  expect(first.title('$edited')).toBe('Revised');
  expect(summaries().get('$edited')?.replacingEventId).toBe('$edit');
  await act(async () => {
    storeThreadSummaryInState(sessionId, roomId, '$edited', {
      summaryText: 'Synced revision',
      eventTs: 100,
    });
  });
  await idle();
  await act(async () => {
    storeThreadSummaryInState(sessionId, roomId, '$edited', {
      summaryText: 'Next synced revision',
      eventTs: 101,
    });
  });
  await idle();
  expect(fetch.mock.calls.map(([, id]) => id)).toEqual(ids.slice(0, 3));
  await act(async () => {
    resume.forEach((callback) => callback());
  });
  await idle();
  const direct = () =>
    fetch.mock.calls.filter(([, , type]) => type === RelationType.Thread).map(([, id]) => id);
  expect(direct()).toEqual([...ids.slice(0, 3), '$retry']);
  act(() => first.view.unmount());

  fetch.mockResolvedValueOnce({ chunk: [wire('$recovered', '$retry', 'Recovered')] });
  fetch.mockResolvedValue({ chunk: [] });
  const back = await showCompact(ids);
  await idle();
  expect(back.title('$retry')).toBe('Recovered');
  expect(direct()).toEqual([...ids.slice(0, 3), '$retry', '$retry']);
  act(() => back.view.unmount());
});

it('continues queued title reads when a thread replaces the Compact list', async () => {
  const first = deferred<{ chunk: IEvent[] }>();
  const fetch = matrixClientMock.fetchRelations;
  fetch.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ chunk: [] });
  const pending = wire('$notice', '$third', 'Also found');
  pending.content.session_id = 'waiting';
  fetch.mockResolvedValueOnce({ chunk: [pending] });
  const { view } = await showCompact(['$first', '$second', '$third']);
  try {
    expect(fetch).toHaveBeenCalledTimes(1);
    const open = view.root.findByType(compactPlaceholderType).props.onThreadClick as (
      id: string
    ) => void;
    act(() => open('$first'));
    expect(view.root.findAllByType(compactPlaceholderType)).toHaveLength(0);
    first.resolve({ chunk: [] });
    await idle();
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    first.resolve({ chunk: [] });
    act(() => view.unmount());
  }
});

const unlock = async (id: string) => {
  const copy = matrixClientMock.decryptEventIfNeeded.mock.calls.find(
    ([row]) => row.getId() === id
  )![0];
  await act(async () => {
    copy.event.content = { ...copy.getWireContent(), session_id: undefined };
    await matrixClientMock.decryptEventIfNeeded(copy);
    copy.emit(MatrixEventEvent.Decrypted, copy);
  });
  await idle();
};

it('re-reads after a late key without reviving a notice redacted in the meantime', async () => {
  const fetch = matrixClientMock.fetchRelations;
  const pending = wire('$notice', '$root', 'Deleted');
  pending.content.session_id = 'waiting';
  const fallback = wire('$older', '$root', 'Older title');
  fetch.mockResolvedValueOnce({
    chunk: [pending, fallback],
    next_batch: 'do-not-page-without-key',
  });
  const { view } = await showCompact(['$root']);
  await idle();
  expect(summaries().get('$root')?.summaryText).toBe('Older title');
  // The server redacts the notice while this device still lacks its room key.
  const removed = {
    ...pending,
    unsigned: { redacted_because: { ...wire('$redaction', '$root'), type: 'm.room.redaction' } },
  };
  fetch.mockResolvedValueOnce({ chunk: [removed, fallback] });
  await unlock('$notice');
  expect(summaries().get('$root')?.summaryText).toBe('Older title');
  expect(pending.content.session_id).toBe('waiting');
  expect(fetch.mock.calls.map(([, , , , options]) => options.from)).toEqual([undefined, undefined]);
  act(() => view.unmount());
});

it('ignores a late key for an older row but rereads once for the winning notice edit', async () => {
  const fetch = matrixClientMock.fetchRelations;
  const notice = wire('$notice', '$root', 'Original');
  const edit = wire('$edit', '$notice', 'Edited', true);
  const older = wire('$older', '$root', 'Older');
  older.content.session_id = 'older';
  edit.content.session_id = 'waiting';
  notice.unsigned = { 'm.relations': { 'm.replace': edit } };
  fetch.mockResolvedValue({ chunk: [notice, older] });
  const { view, title } = await showCompact(['$root']);
  try {
    await idle();
    expect(title('$root')).toBe('Original');
    await unlock('$older');
    expect(fetch).toHaveBeenCalledTimes(1);
    edit.content.session_id = undefined;
    await unlock('$edit');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(title('$root')).toBe('Edited');
  } finally {
    act(() => view.unmount());
  }
});

it('does not request titles for a plain room', async () => {
  const { view } = await showCompact(['$plain'], false);
  await idle();
  expect(matrixClientMock.fetchRelations).not.toHaveBeenCalled();
  act(() => view.unmount());
});

it('stops after five pages even when the server has more replies', async () => {
  const fetch = matrixClientMock.fetchRelations;
  let page = 0;
  fetch.mockImplementation(async () => ({ chunk: [], next_batch: `next-${++page}` }));
  const { view } = await showCompact(['$root']);
  await idle();
  expect(fetch).toHaveBeenCalledTimes(5);
  act(() => view.unmount());
});
