import { useCallback } from 'react';
import type { ConnectionsView } from '../routes/pathUtils';
import { useOpenDestination } from './destinationNavigator';

/** In-app portal navigation always uses an explicit safe view, including Overview. */
export function useOpenConnections() {
  const open = useOpenDestination();
  return useCallback(
    (
      view: ConnectionsView = 'overview',
      params?: { server?: string; agent?: string },
      replace = false
    ) => {
      open({
        destination: `connections/${view}`,
        replace,
        params: Object.fromEntries(
          Object.entries(params ?? {}).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        ),
      });
    },
    [open]
  );
}
