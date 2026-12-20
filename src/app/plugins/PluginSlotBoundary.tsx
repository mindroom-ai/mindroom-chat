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
  reportFailure,
}: {
  tag: string;
  children: ReactNode;
  fallback?: ReactNode;
  reportFailure: ReportFailure;
}) {
  return (
    <ErrorBoundary
      fallback={fallback}
      onError={(thrown: unknown, info) =>
        reportFailure(pluginFailure(tag, thrown), info.componentStack)
      }
    >
      <Suspense fallback={fallback}>{children}</Suspense>
    </ErrorBoundary>
  );
}
