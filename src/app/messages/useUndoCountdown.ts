import { useCallback, useLayoutEffect, useRef } from 'react';

export const SEND_UNDO_DELAY_MS = 2500;

/** Starts one undoable send and cancels it if the owning UI goes away. */
export function useUndoCountdown() {
  const timer = useRef<number | undefined>(undefined);
  const cancel = useCallback(() => window.clearTimeout(timer.current), []);
  useLayoutEffect(() => cancel, [cancel]);
  const start = useCallback(
    (send: () => void) => {
      cancel();
      timer.current = window.setTimeout(send, SEND_UNDO_DELAY_MS);
      return cancel;
    },
    [cancel]
  );
  return { start, cancel };
}
