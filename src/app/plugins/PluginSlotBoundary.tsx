import { Suspense, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { pluginFailure } from './pluginFailure';

export type ReportFailure = (
  error: ReturnType<typeof pluginFailure>,
  componentStack?: string | null
) => void;

export function PluginSlotBoundary({
  tag,
  children,
  fallback = null,
  resetKeys,
  reportFailure,
}: {
  tag: string;
  children: ReactNode;
  fallback?: ReactNode;
  resetKeys?: unknown[];
  reportFailure: ReportFailure;
}) {
  return (
    <ErrorBoundary
      fallback={fallback}
      resetKeys={resetKeys}
      onError={(thrown: unknown, info) =>
        reportFailure(pluginFailure(tag, thrown), info.componentStack)
      }
    >
      <Suspense fallback={fallback}>{children}</Suspense>
    </ErrorBoundary>
  );
}
