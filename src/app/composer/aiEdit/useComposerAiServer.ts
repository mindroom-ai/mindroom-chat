import { useCallback, useEffect, useMemo, useState } from 'react';
import { directMindroomTransport } from '../../computer/mindroomTransport';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  invalidateComposerAiStatus,
  probeComposerAiStatus,
  TRANSIENT_STATUS_TTL,
  type ComposerAiStatus,
} from './api';

export const useComposerAiServer = (roomId: string) => {
  const mx = useMatrixClient();
  const room = useRoomMindroomServer(mx, roomId);
  const computers = useComputerApiUrls();
  // Instance fallback is for rooms without an agent, never an agent room without a usable route.
  const sessions =
    room.pending || (room.unavailable && !room.transport)
      ? undefined
      : (room.transport ??
        (room.hasAgent ? undefined : directMindroomTransport(mx, computers.urls[0])));
  const scope = room.transport ? roomId : undefined;
  const key = useMemo(
    () => (sessions ? { sessions, roomId: scope } : undefined),
    [sessions, scope]
  );
  const [result, setResult] = useState<{
    key: NonNullable<typeof key>;
    status: ComposerAiStatus;
  }>();
  const [revision, recheck] = useState(0);
  const revalidate = useCallback(() => {
    if (!key) return;
    invalidateComposerAiStatus(key.sessions, key.roomId);
    setResult(undefined);
    recheck((current) => current + 1);
  }, [key]);
  useEffect(() => {
    if (!key) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = TRANSIENT_STATUS_TTL;
    const probe = () => {
      void probeComposerAiStatus(key.sessions, key.roomId, controller.signal).then(
        (status) => {
          if (controller.signal.aborted) return;
          if (status === undefined) {
            timer = setTimeout(probe, delay);
            delay = Math.min(delay * 2, 30_000);
          } else {
            setResult(status ? { key, status } : undefined);
          }
        },
        () => undefined
      );
    };
    probe();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, revision]);
  if (!key) return undefined;
  return { key, status: result?.key === key ? result.status : undefined, revalidate };
};
