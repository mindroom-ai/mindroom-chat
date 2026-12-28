import { Suspense, useCallback, useState, type ReactNode } from 'react';

export type RoomActionDialog = (close: () => void) => ReactNode;

type OpenDialog = { render: RoomActionDialog; scope?: string };

/** Keeps an action's dialog mounted after its menu closes. Render `dialog` beside the trigger. */
export const useRoomActionDialog = (scope?: string) => {
  const [open, setOpen] = useState<OpenDialog>();
  const showDialog = useCallback((render: RoomActionDialog) => setOpen({ render, scope }), [scope]);
  if (open && open.scope !== scope) setOpen(undefined);
  const close = () => setOpen((current) => (current === open ? undefined : current));
  const dialog = open?.scope === scope && open && (
    <Suspense fallback={null}>{open.render(close)}</Suspense>
  );
  return { dialog, showDialog };
};
