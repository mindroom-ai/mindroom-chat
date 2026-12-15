import type { IEvent, MatrixClient, Room } from 'matrix-js-sdk';

type HistoryObserver = (
  room: Room,
  events: readonly Partial<IEvent>[],
  signal: AbortSignal
) => void;

// The already-started history recorder is the only sink. This bridge retains no events.
const observers = new WeakMap<MatrixClient, HistoryObserver>();

export const observeReconciledHistory = (mx: MatrixClient, observe: HistoryObserver) => {
  observers.set(mx, observe);
  return () => {
    if (observers.get(mx) === observe) observers.delete(mx);
  };
};

export const publishReconciledHistory = (
  mx: MatrixClient,
  room: Room,
  events: readonly Partial<IEvent>[],
  signal: AbortSignal
) => observers.get(mx)?.(room, events, signal);
