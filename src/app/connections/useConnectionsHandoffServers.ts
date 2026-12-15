import { useClientConfig } from '../config/useClientConfig';
import { trustedServerOrigins } from '../computer/agentServer';
import { resolveComputerApiUrl } from '../computer/api';
import { useComputerServicePreference } from '../computer/computerServiceSettings';
import { useAgentServerDiscovery } from '../computer/useAgentServers';

/** The account's saved server and every deployment-trusted server, or binding-gated discovery. */
export function useConnectionsHandoffServers() {
  const [preference] = useComputerServicePreference();
  const computers = useClientConfig().mindroom?.computers;
  const personal = resolveComputerApiUrl(preference ?? undefined);
  const disabled = preference === '';
  const trusted = disabled
    ? []
    : [...new Set([...(personal ? [personal] : []), ...(trustedServerOrigins(computers) ?? [])])];
  const discovery = useAgentServerDiscovery(!disabled && trusted.length === 0);
  return trusted.length > 0
    ? { urls: trusted, discovered: false }
    : { urls: discovery.urls, discovered: true };
}
