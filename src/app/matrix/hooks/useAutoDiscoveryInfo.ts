import { createContext, useContext } from 'react';
import type { AutoDiscoveryInfo } from '../cs-api';

const AutoDiscoveryInfoContext = createContext<AutoDiscoveryInfo | null>(null);

export const AutoDiscoveryInfoProvider = AutoDiscoveryInfoContext;

/** The signed-in server name's discovered base URL, undefined while loading, null if unavailable. */
export const DiscoveredHomeserverBaseUrl = createContext<string | null | undefined>(null);

/** The homeserver's `/.well-known/matrix/client` document. */
export function useAutoDiscoveryInfo(): AutoDiscoveryInfo {
  const info = useContext(AutoDiscoveryInfoContext);
  if (!info) throw new Error('Auto discovery info is not provided!');
  return info;
}
