// @vitest-environment jsdom
import { act, cleanup, waitFor } from '@testing-library/react';
import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { runShortcut } from '../../shortcuts/useShortcut';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { resetPendingThreadTagsForTests } from '../tags/threadTagPending';
import { hasEffectiveResolvedTag } from '../tags/useMutateThreadTags';
import {
  ALL_THREADS_TEST_USER_ID as ME,
  makeSpaceThreadEntry,
  SPACE_THREADS_TEST_NOW as NOW,
} from './allThreads.test.shared';
import { renderAllThreadsList } from './test-utils/renderAllThreadsList';

const ROOM = '!room:example.org';
const DEPARTURE = '[data-resolve-return-departure]';
const PLAYING = '[data-resolve-return-playing]';

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.restoreAllMocks();
});

function setup() {
  const motion = standInForListMotion();
  const rect = motion.rects.getMockImplementation()!;
  const viewSelector = '[data-space-threads-list]';
  motion.rects.mockImplementation(function (this: HTMLElement) {
    return this.matches(viewSelector) || this.querySelector(`:scope > ${viewSelector}`)
      ? new DOMRect(0, 0, 300, 600)
      : rect.call(this);
  });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const room = new Room(ROOM, mx, ME, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: EventType.RoomCreate,
      state_key: '',
      sender: ME,
      room_id: ROOM,
      content: { room_version: '11', creator: ME },
    }),
  ]);
  const entries = ['$a', '$b', '$c'].map((rootId) => {
    room.getUnfilteredTimelineSet().addLiveEvent(
      new MatrixEvent({
        type: EventType.RoomMessage,
        event_id: rootId,
        room_id: ROOM,
        sender: ME,
        origin_server_ts: NOW,
        content: { msgtype: 'm.text', body: `Thread ${rootId}` },
      }),
      { addToState: false }
    );
    return makeSpaceThreadEntry({ roomId: ROOM, threadRootId: rootId });
  });
  const page = renderAllThreadsList({ mx, rooms: [room], entries, initialPath: '/threads/' });
  const project = () => {
    const projected = entries.map((entry) =>
      makeSpaceThreadEntry({
        ...entry,
        isResolved: hasEffectiveResolvedTag(room, entry.threadRootId),
      })
    );
    page.rerenderProps({
      entryByKey: new Map(projected.map((entry) => [entry.key, entry])),
      entryKeys: projected.filter(({ isResolved }) => !isResolved).map(({ key }) => key),
    });
  };
  const card = (rootId: string) =>
    page.shellOf(ROOM, rootId).querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
  return { ...page, motion, mx, card, project };
}

it('folds only the latest departing shortcut card, without taking focus or waiting to write', async () => {
  const page = setup();
  const send = vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  const resolve = () => {
    act(() => {
      expect(runShortcut('resolveThread', new KeyboardEvent('keydown'))).toBe(true);
    });
    page.project();
  };
  const playing = () => page.container.querySelector(PLAYING);
  page.card('$a').focus();
  resolve();
  expect(send).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(page.card('$b'));
  await waitFor(() => expect(playing()?.textContent).toContain('Summary $a'));
  resolve();
  expect(send).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(page.card('$c'));
  await waitFor(() => expect(playing()?.textContent).toContain('Summary $b'));
  expect(page.motion.left()).toEqual([playing()]);
  expect(page.container.querySelectorAll(DEPARTURE)).toHaveLength(1);
  expect(page.onOpenThread).not.toHaveBeenCalled();
});
