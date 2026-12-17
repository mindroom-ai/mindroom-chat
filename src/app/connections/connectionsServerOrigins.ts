import type { ClientConfig, ClientConfigAuthority } from '../config/useClientConfig';
import { isLoopbackOrigin, trustedServerOrigins } from '../computer/agentServer';
import { resolveComputerApiUrl } from '../computer/api';
import {
  resolveComputerServiceUrl,
  type ComputerServicePreference,
} from '../computer/computerServiceSettings';

type Computers = NonNullable<ClientConfig['mindroom']>['computers'];

function configuredConnectionsOrigins(
  computers: Computers,
  preference: ComputerServicePreference
): string[] {
  if (preference === '') return [];
  const saved = resolveComputerApiUrl(preference ?? undefined);
  return [...new Set([...(saved ? [saved] : []), ...(trustedServerOrigins(computers) ?? [])])];
}

const authorityComputers = (config: ClientConfigAuthority) =>
  typeof config === 'object' ? config.mindroom?.computers : undefined;

export const nativeConnectionsOrigins = (
  config: ClientConfigAuthority,
  preference: ComputerServicePreference
): string[] =>
  configuredConnectionsOrigins(authorityComputers(config), preference).filter(
    (origin) => origin.startsWith('https:') || isLoopbackOrigin(origin)
  );

export type BrowserConnectionsPolicy = 'handoff' | 'personal';

/** Personal entry points use the effective server, not the whole operator list. */
export function browserConnectionsPolicy(
  config: ClientConfigAuthority,
  preference: ComputerServicePreference,
  policy: BrowserConnectionsPolicy
) {
  const computers = authorityComputers(config);
  const effective = resolveComputerServiceUrl(preference, computers?.apiUrl);
  const configured =
    policy === 'handoff'
      ? configuredConnectionsOrigins(computers, preference)
      : effective
        ? [effective]
        : [];
  return {
    computers,
    effective,
    configured,
    discover: typeof config === 'object' && preference !== '' && configured.length === 0,
  };
}
