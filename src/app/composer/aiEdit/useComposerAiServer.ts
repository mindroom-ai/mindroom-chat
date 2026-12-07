import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { clientSessions } from '../../computer/clientSessions';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  invalidateComposerAiStatus,
  markComposerAiMissing,
  probeComposerAiStatus,
  readComposerAiStatusExpiry,
  readComposerAiMissingUntil,
  STATUS_TTL,
  TRANSIENT_STATUS_TTL,
  watchComposerAiMissing,
  type ComposerAiStatus,
} from './api';

export const useComposerAiServer = (roomId: string) => {
  const mx = useMatrixClient();
  const room = useRoomMindroomServer(mx, roomId);
  const computers = useComputerApiUrls();
  // Instance fallback is for rooms without an agent, never an agent room without a usable route.
  const url =
    room.pending || room.unavailable
      ? undefined
      : (room.apiUrl ?? (room.hasAgent ? undefined : computers.urls[0]));
  const scope = room.apiUrl ? roomId : undefined;
  const key = useMemo(
    () => (url ? { sessions: clientSessions(mx, url), roomId: scope } : undefined),
    [mx, scope, url]
  );
  const sessions = key?.sessions;
  const subscribe = useCallback(
    (notify: () => void) => (sessions ? watchComposerAiMissing(sessions, notify) : () => {}),
    [sessions]
  );
  const snapshot = useCallback(
    () => (sessions ? readComposerAiMissingUntil(sessions) : 0),
    [sessions]
  );
  const missingUntil = useSyncExternalStore(subscribe, snapshot);
  const [result, setResult] = useState<{
    key: NonNullable<typeof key>;
    status: ComposerAiStatus;
    missingUntil: number;
  }>();
  const [revision, recheck] = useState(0);
  const revalidate = useCallback(() => {
    if (!key) return;
    invalidateComposerAiStatus(key.sessions, key.roomId);
    setResult(undefined);
    recheck((current) => current + 1);
  }, [key]);
  const markMissing = useCallback(() => {
    if (sessions) markComposerAiMissing(sessions);
  }, [sessions]);
  useEffect(() => {
    if (!key) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = TRANSIENT_STATUS_TTL;
    const retry = () => {
      if (controller.signal.aborted) return;
      setResult(undefined);
      timer = setTimeout(probe, delay);
      delay = Math.min(delay * 2, 30_000);
    };
    const probe = () => {
      void probeComposerAiStatus(key.sessions, key.roomId, controller.signal).then((status) => {
        if (controller.signal.aborted) return;
        if (status === undefined) {
          retry();
          return;
        }
        setResult(status ? { key, status, missingUntil } : undefined);
        delay = TRANSIENT_STATUS_TTL;
        const expires = readComposerAiStatusExpiry(key.sessions, key.roomId);
        timer = setTimeout(
          probe,
          expires === undefined ? STATUS_TTL : Math.max(0, expires - Date.now())
        );
      }, retry);
    };
    const wait = missingUntil - Date.now();
    if (wait > 0) timer = setTimeout(probe, wait);
    else probe();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, missingUntil, revision]);
  if (!key) return undefined;
  const status =
    result?.key === key && result.missingUntil === missingUntil ? result.status : undefined;
  // Availability can turn off without the composer changing servers or destinations.
  return { key, status, revalidate, markMissing };
};
