import { useCallback, useEffect, useMemo, useState } from 'react';
import { clientSessions } from '../../computer/clientSessions';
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
  const url = room.pending ? undefined : (room.apiUrl ?? computers.urls[0]);
  const scope = room.apiUrl ? roomId : undefined;
  const key = useMemo(
    () => (url ? { sessions: clientSessions(mx, url), roomId: scope } : undefined),
    [mx, scope, url]
  );
  const [result, setResult] = useState<{
    key: NonNullable<typeof key>;
    status: ComposerAiStatus;
  }>();
  const [revision, recheck] = useState(0);
  const refresh = useCallback(() => {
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
    const retry = () => {
      if (controller.signal.aborted) return;
      timer = setTimeout(probe, delay);
      delay = Math.min(delay * 2, 30_000);
    };
    const probe = () => {
      void probeComposerAiStatus(key.sessions, key.roomId, controller.signal).then((status) => {
        if (controller.signal.aborted) return;
        if (status === undefined) retry();
        else if (status) setResult({ key, status });
      }, retry);
    };
    probe();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, revision]);
  return useMemo(
    () => (result?.key === key && result ? { ...result, refresh } : undefined),
    [key, refresh, result]
  );
};
