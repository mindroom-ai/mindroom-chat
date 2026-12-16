import { memo, Suspense, type ReactNode, useLayoutEffect, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../bug-reports/error-reporting/errorReporting';
import { pluginFailure } from '../plugins/pluginFailure';
import type { PluginRailTabState, RegisteredRailTab } from '../plugins/railTabs';

const ReadAvailability = memo(function ReadAvailability({
  useTabState,
  setAvailable,
}: {
  useTabState: () => PluginRailTabState;
  setAvailable: (available: boolean) => void;
}) {
  const available = useTabState()?.visible !== false;
  useLayoutEffect(() => {
    if (!available) return undefined;
    setAvailable(true);
    // Suspense cleans up layout effects when it hides the probe.
    return () => setAvailable(false);
  }, [available, setAvailable]);
  return null;
});

/** Isolate the plugin hook without replacing the host control on suspension or error. */
export function PluginRailTabAvailability({
  tab,
  children,
}: {
  tab: RegisteredRailTab;
  children: (available: boolean) => ReactNode;
}) {
  const [available, setAvailable] = useState(!tab.useState);
  return (
    <>
      {tab.useState && (
        <ErrorBoundary
          fallback={null}
          onError={(thrown: unknown, { componentStack }) =>
            reportBoundaryError(pluginFailure(tab.tag, thrown), componentStack)
          }
        >
          <Suspense fallback={null}>
            <ReadAvailability useTabState={tab.useState} setAvailable={setAvailable} />
          </Suspense>
        </ErrorBoundary>
      )}
      {children(available)}
    </>
  );
}
