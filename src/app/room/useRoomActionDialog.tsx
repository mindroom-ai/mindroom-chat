import { Suspense, useCallback, useState, type ReactNode } from 'react';

export type RoomActionDialog = (close: () => void) => ReactNode;

/** Keeps an action's dialog mounted after its menu closes. Render `dialog` beside the trigger. */
export const useRoomActionDialog = () => {
  const [render, setRender] = useState<RoomActionDialog>();
  const close = useCallback(() => setRender(undefined), []);
  const showDialog = useCallback((dialog: RoomActionDialog) => setRender(() => dialog), []);
  const dialog = render && <Suspense fallback={null}>{render(close)}</Suspense>;
  return { dialog, showDialog };
};
