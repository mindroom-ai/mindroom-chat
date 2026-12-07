import { useEffect, useMemo, useState } from 'react';
import { clientSessions } from '../../computer/clientSessions';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { probeComposerAiStatus, type ComposerAiStatus } from './api';

export const useComposerAiServer = (roomId: string) => {
  const mx = useMatrixClient();
  const room = useRoomMindroomServer(mx, roomId);
  const computers = useComputerApiUrls();
  const url = room.pending ? undefined : (room.apiUrl ?? computers.urls[0]);
  const key = useMemo(
    () => (url ? { sessions: clientSessions(mx, url), roomId } : undefined),
    [mx, roomId, url]
  );
  const [result, setResult] = useState<{
    key: NonNullable<typeof key>;
    status: ComposerAiStatus;
  }>();
  useEffect(() => {
    if (!key) return undefined;
    const controller = new AbortController();
    void probeComposerAiStatus(key.sessions, key.roomId, controller.signal).then(
      (status) => {
        if (status && !controller.signal.aborted) setResult({ key, status });
      },
      () => undefined
    );
    return () => controller.abort();
  }, [key]);
  return result?.key === key && key ? result : undefined;
};
