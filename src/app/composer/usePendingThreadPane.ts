import { atom, useAtomValue, useStore } from 'jotai';
import { useContext, useLayoutEffect, useMemo, useRef } from 'react';
import { UNSAFE_LocationContext } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { getActiveSession } from '../matrix/session/sessions';
import { captureAccountGuard } from './capture/liveCapture';

/** A selection belongs to a visible surface, not a Matrix thread or a history entry. */
export const usePendingThreadPane = (
  mx: MatrixClient,
  scope: string,
  enabled: boolean,
  onRoot: (roomId: string, eventId: string) => boolean
) => {
  const store = useStore();
  const locationKey = useContext(UNSAFE_LocationContext)?.location.key;
  const selection = useMemo(
    () => atom<{ id: string; visible: () => boolean }>(),
    // Reset the pane selection when the client, surface, route, or enabled state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mx, scope, locationKey, enabled]
  );
  const activeSelection = useRef<typeof selection | undefined>(undefined);
  const onRootRef = useLatestRef(onRoot);
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    activeSelection.current = selection;
    return () => {
      activeSelection.current = undefined;
      store.set(selection, undefined);
    };
  }, [enabled, selection, store]);

  const actions = useMemo(() => {
    const dismiss = (id: string) => {
      if (store.get(selection)?.id === id) store.set(selection, undefined);
    };
    return {
      dismiss,
      isSelected: (id: string) => {
        const current = store.get(selection);
        return current?.id === id && current.visible();
      },
      open: (id: string) => {
        if (activeSelection.current !== selection) return false;
        const sameAccount = captureAccountGuard(store);
        const sessionId = getActiveSession()?.sessionId;
        const href = window.location.href;
        const historyKey: unknown = window.history.state?.key;
        store.set(selection, {
          id,
          visible: () =>
            activeSelection.current === selection &&
            sameAccount() &&
            getActiveSession()?.sessionId === sessionId &&
            window.location.href === href &&
            window.history.state?.key === historyKey,
        });
        return true;
      },
      promote: (id: string, roomId: string, eventId: string) => {
        const current = store.get(selection);
        if (current?.id !== id || !current.visible() || !isConfirmedMatrixEventId(eventId))
          return false;
        dismiss(id);
        return onRootRef.current(roomId, eventId);
      },
    };
  }, [onRootRef, selection, store]);
  return { id: useAtomValue(selection)?.id, actions };
};
