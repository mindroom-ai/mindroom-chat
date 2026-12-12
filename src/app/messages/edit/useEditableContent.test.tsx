// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { useEditableContent } from './useEditableContent';

vi.mock('../../matrix/hooks/useMatrixClient', () => {
  const client = {};
  return { useMatrixClient: () => client };
});

it('opens a detached caption editor on the latest readable thread edit', async () => {
  const sender = '@alice:example.org';
  const caption = new MatrixEvent({
    event_id: '$caption',
    sender,
    type: 'm.room.message',
    origin_server_ts: 1,
    content: {
      msgtype: 'm.text',
      body: 'Original',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  });
  const edit = new MatrixEvent({
    event_id: '$edit',
    sender,
    type: 'm.room.message',
    origin_server_ts: 2,
    content: {
      'm.new_content': { msgtype: 'm.text', body: 'Already edited' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$caption' },
    },
  });
  const room = {
    getTimelineForEvent: () => null,
    getThread: () => ({
      timelineSet: {
        relations: { getChildEventsForEvent: () => ({ getRelations: () => [edit] }) },
      },
    }),
  } as unknown as Room;
  const { result } = renderHook(() => useEditableContent(room, caption));
  await waitFor(() => expect(result.current.content?.body).toBe('Already edited'));
});
