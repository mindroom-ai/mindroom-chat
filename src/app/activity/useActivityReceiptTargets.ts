import { useEffect, useLayoutEffect, useRef } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isEventId, isRoomId } from '../lib/matrixIds';
import { onClientDeactivate } from '../matrix/client/closeClient';
import { acknowledgedThreadReceiptEventIds } from '../matrix/receiptReadTs';
import { recoverThreadReceiptTarget } from '../matrix/recoverThreadReceiptTarget';
import type { ActivityRow } from './activityRows';

type Target = { room: Room; threadId: string; eventId: string; tried?: boolean };

/** One read at a time for the mounted list, with one attempt per target while it stays visible. */
export const useActivityReceiptTargets = (mx: MatrixClient, rows: readonly ActivityRow[]) => {
  const visible = useRef(new Map<string, Target>());
  const resume = useRef<() => Promise<void>>(undefined);
  const userId = mx.getUserId();

  // Commit eligibility before a pending response can start another read or save a fact.
  useLayoutEffect(() => {
    const next = new Map<string, Target>();
    if (userId) {
      for (const row of rows) {
        if (row.type !== 'thread' || !row.unread) continue;
        const { roomId, threadRootId: threadId } = row.entry;
        if (!isRoomId(roomId) || !isEventId(threadId)) continue;
        const room = mx.getRoom(roomId);
        if (!room) continue;
        for (const eventId of acknowledgedThreadReceiptEventIds(room, userId, threadId)) {
          if (!isEventId(eventId)) continue;
          const key = `${userId}\n${roomId}\n${threadId}\n${eventId}`;
          const previous = visible.current.get(key);
          next.set(key, previous?.room === room ? previous : { room, threadId, eventId });
        }
      }
    }
    visible.current = next;
  }, [mx, rows, userId]);

  useLayoutEffect(() => {
    if (!userId) return undefined;
    const lifetime = new AbortController();
    const stop = onClientDeactivate(mx, () => lifetime.abort());
    let running = false;
    resume.current = async () => {
      if (running) return;
      running = true;
      try {
        while (!lifetime.signal.aborted) {
          const batch = visible.current;
          for (const [key, target] of batch) {
            if (batch !== visible.current || lifetime.signal.aborted) break;
            if (target.tried) continue;
            target.tried = true;
            const { room, threadId, eventId } = target;
            await recoverThreadReceiptTarget(
              room,
              userId,
              threadId,
              eventId,
              lifetime.signal,
              () => visible.current.get(key) === target
            );
          }
          if (batch === visible.current) break;
        }
      } finally {
        running = false;
      }
    };
    return () => {
      stop();
      lifetime.abort();
      visible.current.clear();
      resume.current = undefined;
    };
  }, [mx, userId]);

  useEffect(() => {
    void resume.current?.();
  }, [mx, rows, userId]);
};
