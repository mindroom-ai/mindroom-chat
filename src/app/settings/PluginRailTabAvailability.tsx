import { Suspense, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../bug-reports/error-reporting/errorReporting';
import { pluginFailure } from '../plugins/pluginFailure';
import type { PluginRailTabState, RegisteredRailTab } from '../plugins/railTabs';

type RenderAvailability = (available: boolean) => ReactNode;

function ReadAvailability({
  useTabState,
  children,
}: {
  useTabState: () => PluginRailTabState;
  children: RenderAvailability;
}) {
  return children(useTabState()?.visible !== false);
}

/** Mount the registered hook for one keyed tab while customizing, not while indexing search. */
export function PluginRailTabAvailability({
  tab,
  children,
}: {
  tab: RegisteredRailTab;
  children: RenderAvailability;
}) {
  if (!tab.useState) return children(true);
  const unavailable = children(false);
  return (
    <ErrorBoundary
      fallback={unavailable}
      onError={(thrown: unknown, { componentStack }) =>
        reportBoundaryError(pluginFailure(tab.tag, thrown), componentStack)
      }
    >
      <Suspense fallback={unavailable}>
        <ReadAvailability useTabState={tab.useState}>{children}</ReadAvailability>
      </Suspense>
    </ErrorBoundary>
  );
}
