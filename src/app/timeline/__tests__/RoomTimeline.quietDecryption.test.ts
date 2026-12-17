import React from 'react';
import { MatrixEvent, MatrixEventEvent } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  makeEvent,
  makeRoom,
  matrixClientMock,
  roomTimelineVirtualizerState,
} from '../test-utils/RoomTimeline.test.shared';

vi.mock('../../matrix/protocol/agentTrustStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/protocol/agentTrustStore')>()),
  isTrustedMindroomAgent: (sender: string) => sender === '@mindroom_fixture:example.org',
}));
vi.mock('../SilentRunLiveCard', () => ({
  SilentRunLiveCard: () => React.createElement('button', { 'aria-label': 'Working' }),
}));

it('folds an already loaded thread reply when its decryption key arrives', async () => {
  vi.doUnmock('../useThreadRenderState');
  const { RoomTimeline } = await import('../RoomTimeline');
  const root = Object.assign(makeEvent('$root', { isThreadRoot: true, ts: 1 }), {
    on: vi.fn(),
    removeListener: vi.fn(),
  });
  const room = makeRoom({ liveEvents: [root] });
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const flags = {
    'io.mindroom.stream_status': 'streaming',
    'io.mindroom.quiet_progress': true,
    'io.mindroom.suppress_push': true,
  };
  const draft = new MatrixEvent({
    event_id: '$draft',
    room_id: room.roomId,
    origin_server_ts: 2,
    sender: '@mindroom_fixture:example.org',
    type: 'm.room.encrypted',
    content: { ciphertext: 'opaque', ...relation, ...flags },
  });
  Object.assign(room.createThread('$root', root, [draft as unknown as typeof root]), {
    initialEventsFetched: true,
  });
  roomTimelineVirtualizerState.virtualIndexes = [0, 1];
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  let renderer: ReturnType<typeof create> | undefined;
  try {
    await act(async () => {
      renderer = create(React.createElement(Harness, { room, threadId: '$root' }));
      await flushAsyncWork();
    });
    expect(getRenderedEventIds(renderer!)).toContain('$draft');
    await act(async () => {
      await draft.attemptDecryption({
        decryptEvent: async () => ({
          clearEvent: {
            type: 'm.room.message',
            content: { msgtype: 'm.notice', body: 'Private progress', ...relation, ...flags },
          },
        }),
      } as never);
      for (const [name, listener] of matrixClientMock.on.mock.calls.slice()) {
        if (name === MatrixEventEvent.Decrypted) (listener as (event: MatrixEvent) => void)(draft);
      }
      await flushAsyncWork();
    });
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Working' })).toHaveLength(1);
    expect(getRenderedEventIds(renderer!)).not.toContain('$draft');
  } finally {
    act(() => renderer?.unmount());
  }
});
