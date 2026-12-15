import { useClientConfig } from '../config/useClientConfig';
import { useComputerServicePreference } from '../computer/computerServiceSettings';
import { useAgentServerDiscovery } from '../computer/useAgentServers';
import { configuredConnectionsOrigins } from './connectionsServerOrigins';

/** The account's saved server and every deployment-trusted server, or binding-gated discovery. */
export function useConnectionsHandoffServers(enabled = true) {
  const [preference] = useComputerServicePreference();
  const computers = useClientConfig().mindroom?.computers;
  const trusted = enabled ? configuredConnectionsOrigins(computers, preference) : [];
  const discovery = useAgentServerDiscovery(enabled && preference !== '' && trusted.length === 0);
  return trusted.length > 0
    ? { urls: trusted, discovered: false }
    : { urls: discovery.urls, discovered: true };
}
