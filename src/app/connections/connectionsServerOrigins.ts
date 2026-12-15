import type { ClientConfig } from '../config/useClientConfig';
import { trustedServerOrigins } from '../computer/agentServer';
import { resolveComputerApiUrl } from '../computer/api';
import type { ComputerServicePreference } from '../computer/computerServiceSettings';

export function configuredConnectionsOrigins(
  computers: NonNullable<ClientConfig['mindroom']>['computers'],
  preference: ComputerServicePreference
): string[] {
  if (preference === '') return [];
  const saved = resolveComputerApiUrl(preference ?? undefined);
  return [...new Set([...(saved ? [saved] : []), ...(trustedServerOrigins(computers) ?? [])])];
}
