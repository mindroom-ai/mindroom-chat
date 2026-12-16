import { Suspense } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { isPluginEnabled, usePluginClientConfig } from './pluginConfig';
import { pluginFailure } from './pluginFailure';
import { registeredPlugins } from './registry';

/** Signed-in plugin contributions that belong to the account, not to a room or page. */
export function PluginAccountSlot({
  reportFailure,
}: {
  reportFailure: (error: ReturnType<typeof pluginFailure>, componentStack?: string | null) => void;
}) {
  const config = usePluginClientConfig();
  return registeredPlugins.flatMap(({ id, tag, accountSlot }) =>
    isPluginEnabled(config, id) && accountSlot
      ? accountSlot.map((Component, index) => (
          <ErrorBoundary
            key={`${tag}:${index}`}
            fallback={null}
            onError={(thrown: unknown, info) =>
              reportFailure(pluginFailure(tag, thrown), info.componentStack)
            }
          >
            <Suspense fallback={null}>
              <Component />
            </Suspense>
          </ErrorBoundary>
        ))
      : []
  );
}
