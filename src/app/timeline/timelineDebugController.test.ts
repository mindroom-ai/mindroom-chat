import React, { useEffect } from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTimelineDebugTrace, logTimelineDebug } from '../diagnostics/timelineDebug';
import { useRoomTimelineDebugTraceId } from './timelineDebugController';

vi.mock('../diagnostics/timelineDebug', () => ({
  createTimelineDebugTrace: vi.fn(),
  logTimelineDebug: vi.fn(),
}));

const TraceHarness = ({ eventId, roomId }: { eventId: string; roomId: string }) => {
  const traceId = useRoomTimelineDebugTraceId(roomId, eventId);
  useEffect(() => {
    logCommit(traceId);
  });
  return null;
};

const logCommit = vi.fn();

describe('timelineDebugController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the room trace id stable across permalink targets and logs route init phases', async () => {
    const roomId = '!room:example.org';
    const traceId = 'room-open-trace';
    vi.mocked(createTimelineDebugTrace).mockReturnValue(traceId);
    let view!: ReturnType<typeof create>;
    await act(async () => {
      view = create(React.createElement(TraceHarness, { roomId, eventId: '$first' }));
    });
    await act(async () =>
      view.update(React.createElement(TraceHarness, { roomId, eventId: '$second' }))
    );
    expect(createTimelineDebugTrace).toHaveBeenCalledExactlyOnceWith('room-open', roomId);
    expect(logCommit.mock.calls).toEqual([[traceId], [traceId]]);
    expect(vi.mocked(logTimelineDebug).mock.calls).toEqual([
      [traceId, 'init', { eventId: '$first', roomId, threadId: undefined }],
      [traceId, 'init', { eventId: '$second', roomId, threadId: undefined }],
    ]);
    await act(async () => view.unmount());
  });
});
