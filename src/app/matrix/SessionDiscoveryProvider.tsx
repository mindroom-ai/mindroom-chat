import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePageResume } from '../lib/hooks/usePageResume';
import { createMatrixFetchFn } from './client/matrixClientFactory';
import { autoDiscovery, type AutoDiscoveryInfo } from './cs-api';
import {
  AutoDiscoveryInfoProvider,
  DiscoveredHomeserverBaseUrl,
} from './hooks/useAutoDiscoveryInfo';
import { useMatrixClient } from './hooks/useMatrixClient';

/** The signed-in server name's well-known, independently of the base URL the client is using. */
export function SessionDiscoveryProvider({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const serverName = mx.getDomain();
  const [answer, setAnswer] = useState<{
    serverName: string;
    info: AutoDiscoveryInfo | undefined;
  }>();
  const discovery = answer?.serverName === serverName ? answer : undefined;
  useEffect(() => {
    if (!serverName || discovery) return undefined;
    let cancelled = false;
    void autoDiscovery(createMatrixFetchFn(fetch), serverName).then(([, info]) => {
      if (!cancelled) setAnswer({ serverName, info });
    });
    return () => {
      cancelled = true;
    };
  }, [serverName, discovery]);
  const retryDiscovery = useCallback(() => {
    // Reopen a failed check, but leave a verified answer or a request in progress alone.
    setAnswer((last) => (last?.serverName === serverName && !last.info ? undefined : last));
  }, [serverName]);
  usePageResume(retryDiscovery);

  const wellKnown = discovery?.info;
  const baseUrl =
    serverName && !discovery ? undefined : (wellKnown?.['m.homeserver'].base_url ?? null);
  // Keep the signed-in context's actual homeserver separate from the discovery result.
  const info = useMemo(
    () => ({ ...wellKnown, 'm.homeserver': { base_url: mx.baseUrl } }),
    [wellKnown, mx.baseUrl]
  );
  return (
    <DiscoveredHomeserverBaseUrl value={baseUrl}>
      <AutoDiscoveryInfoProvider value={info}>{children}</AutoDiscoveryInfoProvider>
    </DiscoveredHomeserverBaseUrl>
  );
}
