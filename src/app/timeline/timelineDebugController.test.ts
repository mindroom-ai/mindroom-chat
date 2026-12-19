import React, { useEffect } from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRoomTimelineDebugTraceId } from './timelineDebugController';

const debugMock = vi.hoisted(() => ({
  calls: [] as Array<[string | undefined, string, Record<string, unknown> | undefined]>,
}));

vi.mock('../diagnostics/timelineDebug', () => ({
  createTimelineDebugTrace: vi.fn(
    (scope: string, roomId: string, threadId?: string) => `${scope}:${roomId}:${threadId ?? ''}`
  ),
  logTimelineDebug: vi.fn(
    (traceId: string | undefined, phase: string, payload?: Record<string, unknown>) => {
      debugMock.calls.push([traceId, phase, payload]);
    }
  ),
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
    debugMock.calls = [];
    logCommit.mockClear();
  });

  it('keeps the room trace id stable across permalink targets and logs route init phases', async () => {
    const roomId = '!room:example.org';
    let view!: ReturnType<typeof create>;
    await act(async () => {
      view = create(React.createElement(TraceHarness, { roomId, eventId: '$first' }));
    });
    await act(async () =>
      view.update(React.createElement(TraceHarness, { roomId, eventId: '$second' }))
    );
    expect(logCommit.mock.calls).toEqual([
      ['room-open:!room:example.org:'],
      ['room-open:!room:example.org:'],
    ]);
    expect(debugMock.calls).toEqual(
      ['$first', '$second'].map((eventId) => [
        'room-open:!room:example.org:',
        'init',
        { eventId, roomId, threadId: undefined },
      ])
    );
    await act(async () => view.unmount());
  });
});
