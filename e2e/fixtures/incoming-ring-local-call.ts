import { activeCallAtom, type ActiveCall } from '../../src/app/calls/callStore';
import type { CallPhase } from '../../src/app/calls/RoomCall';
import { appJotaiStore as store } from '../../src/app/lib/state/jotaiStore';

/** Exercise the local call lifecycle without starting the RTC engine or using media. */
export const connectAndLeave = (roomId: string) => {
  const subscriptions = new Set<() => void>();
  let phase: CallPhase = 'connecting';
  const call = {
    room: { roomId },
    getState: () => ({ phase }),
    subscribe: (listener: () => void) => {
      subscriptions.add(listener);
      return () => subscriptions.delete(listener);
    },
  } as unknown as ActiveCall['call'];
  store.set(activeCallAtom, { call, kind: 'room' });
  phase = 'connected';
  subscriptions.forEach((listener) => listener());
  store.set(activeCallAtom, undefined);
};
