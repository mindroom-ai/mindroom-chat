import { vi } from 'vitest';
import { MindroomTransport } from '../../../computer/mindroomTransport';
import type { ReminderPublic } from '../api';

export const reminder: ReminderPublic = {
  reminder_id: 'rem-1',
  room_id: '!room:example.org',
  event_id: '$event',
  thread_root_id: null,
  due_at: '2026-12-12T20:45:00.000000Z',
  note: 'Follow up',
  status: 'pending',
};

export function matrixRoute(key = 'matrix-peer:room', directOrigin?: string) {
  const send =
    vi.fn<(path: string, init?: Parameters<MindroomTransport['send']>[1]) => Promise<Response>>();
  return { route: new MindroomTransport(key, directOrigin, undefined, { send }), send };
}
