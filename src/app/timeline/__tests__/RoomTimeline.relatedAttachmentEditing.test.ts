import React from 'react';
import { ReactEditor } from 'slate-react';
import { expect, it, vi } from 'vitest';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  act,
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeTimeline,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

vi.mock('../../plugins/relatedAttachments', () => {
  const keys = ['org.example.source_id'];
  return { useRelatedAttachmentKeys: () => keys };
});

importBeforeTests(async () => {
  vi.doUnmock('../../messages/content/MsgTypeRenderers');
  await import('../RoomTimeline');
});

it.each(['room', 'thread'])(
  'edits only the latest related image in the %s composer',
  async (surface) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { useKeyDown } = await import('../../lib/hooks/useKeyDown');
    const { Message } = await import('../../messages/Message');
    const { RenderMessageContent } = await import('../../messages/content/RenderMessageContent');
    const threadId = surface === 'thread' ? '$root' : undefined;
    const related = (id: string, content: Record<string, unknown>) =>
      Object.assign(
        makeEvent(id, {
          ts: 1_000,
          threadRootId: threadId,
          content: {
            'org.example.source_id': 'survey',
            ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
            ...content,
          },
        }),
        { isState: () => false }
      );
    const image = { msgtype: 'm.image', url: 'mxc://example.org/photo' };
    const answer = related('$answer', { msgtype: 'm.text', body: 'Survey results' });
    const chart = related('$chart', { ...image, body: 'chart.png' });
    const detail = related('$detail', { ...image, body: 'detail.png' });
    const replies = [answer, chart, detail];
    const root = makeEvent('$root', { isThreadRoot: true });
    const room = makeRoom({ liveEvents: threadId ? [root] : replies });
    Object.assign(room.getUnfilteredTimelineSet(), {
      getTimelines: () => [room.getLiveTimeline()],
    });
    if (threadId) {
      Object.assign(room.createThread(threadId, root, replies), {
        liveTimeline: makeTimeline(replies),
      });
      const events = [root, ...replies];
      threadRenderStateMock.threadEvents = events;
      threadRenderStateMock.threadEventIndexMapRef.current = new Map(
        events.map((event, index) => [event.getId(), index])
      );
    }
    const focus = vi.spyOn(ReactEditor, 'isFocused').mockReturnValue(true);
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let view!: ReturnType<typeof create>;
    try {
      await act(async () => {
        view = create(React.createElement(Harness, { room, threadId, initialViewMode: 'classic' }));
        await flushAsyncWork();
      });
      const rows = () => view.root.findAllByType(Message);
      const attached = () =>
        rows()
          .find((node) => node.props['data-message-id'] === '$answer')!
          .findAllByType(RenderMessageContent)
          .map((node) => node.props.eventId);
      expect(attached()).toEqual(['$answer', '$chart', '$detail']);
      expect(rows().some((node) => node.props['data-message-id'] === '$detail')).toBe(false);

      const key = { key: 'ArrowUp', preventDefault: vi.fn() } as unknown as KeyboardEvent;
      act(() => vi.mocked(useKeyDown).mock.lastCall![1](key));
      expect(key.preventDefault).toHaveBeenCalledOnce();
      expect(
        rows()
          .filter((node) => node.props.edit)
          .map((node) => node.props.mEvent)
      ).toEqual([detail]);
      expect(attached()).toEqual(['$answer', '$chart']);
    } finally {
      act(() => view?.unmount());
      focus.mockRestore();
    }
  }
);
