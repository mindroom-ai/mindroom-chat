import { useAuthoritativeClientConfig } from '../config/useClientConfig';
import { useComputerServicePreference } from '../computer/computerServiceSettings';
import { useAgentServerDiscovery } from '../computer/useAgentServers';
import {
  browserConnectionsPolicy,
  type BrowserConnectionsPolicy,
} from './connectionsServerOrigins';

/** Configured servers or binding-gated discovery, with no discovery from cached policy. */
export function useConnectionsHandoffServers(
  enabled = true,
  policy: BrowserConnectionsPolicy = 'handoff'
) {
  const [preference] = useComputerServicePreference();
  const config = useAuthoritativeClientConfig();
  const { effective, computers, configured, discover } = browserConnectionsPolicy(
    config,
    preference,
    policy
  );
  const discovery = useAgentServerDiscovery(enabled && discover, { computers });
  const trusted = enabled && configured.length > 0;
  return {
    urls: trusted ? configured : discovery.urls,
    discovered: !trusted,
    effective,
    pending: config === 'pending' || discovery.pending,
    retry: typeof config === 'function' ? config : undefined,
  };
}
