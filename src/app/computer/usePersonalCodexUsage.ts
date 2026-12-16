import { useEffect, useState } from 'react';
import { STATUS_READ_TIMEOUTS } from '../lib/mindroomHttp';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { parsePersonalCodexUsage, type PersonalCodexUsage } from '../usage/personalCodexUsage';
import type { PersonalCodexServer } from './PersonalCodexAvailability';

type Read = {
  server: PersonalCodexServer;
  report?: PersonalCodexUsage;
  loading: boolean;
  failed?: boolean;
};
// Only while the server says it is pending: 2, 4, 8, 16 seconds, then ten 30-second waits.
const MAX_PENDING_RETRIES = 14;

export function usePersonalCodexUsage(server: PersonalCodexServer | undefined) {
  const mx = useMatrixClient();
  const [read, setRead] = useState<Read>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!server || isClientDeactivated(mx)) return undefined;
    const { route, targetKey } = server;
    const controller = new AbortController();
    const { signal } = controller;
    const valid = () => !signal.aborted && !isClientDeactivated(mx);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      controller.abort();
      clearTimeout(timer);
    };
    const unbind = onClientDeactivate(mx, stop);
    const load = async (attempt: number) => {
      try {
        const body = await route.request<unknown>(
          '/api/client/codex-usage',
          { method: 'GET', ...STATUS_READ_TIMEOUTS, targetKey, signal },
          valid
        );
        if (!valid()) return;
        const report = parsePersonalCodexUsage(body);
        if (!report) throw new Error('Invalid personal Codex usage');
        const loading = report.pending && attempt < MAX_PENDING_RETRIES;
        setRead({ server, report, loading });
        if (loading)
          timer = setTimeout(() => void load(attempt + 1), Math.min(2_000 * 2 ** attempt, 30_000));
      } catch {
        if (valid())
          setRead((previous) => ({
            server,
            report: previous?.server === server ? previous.report : undefined,
            loading: false,
            failed: true,
          }));
      }
    };
    setRead((previous) => ({
      server,
      report: previous?.server === server ? previous.report : undefined,
      loading: true,
    }));
    void load(0);
    return () => {
      unbind();
      stop();
    };
  }, [mx, server, revision]);
  return {
    ...(read && read.server === server && !isClientDeactivated(mx) ? read : { loading: !!server }),
    refresh: () => setRevision((value) => value + 1),
  };
}
