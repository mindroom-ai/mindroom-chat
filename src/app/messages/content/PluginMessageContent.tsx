import type { ReactElement, ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { pluginFailure } from '../../plugins/pluginFailure';
import type { MatchedRenderer, PluginEvent } from '../../plugins/messageRenderers';

/** A client plugin's rendering of a message; if it fails, `fallback` (core's) shows instead. */
export function PluginMessageContent({
  tag,
  renderer: { Component },
  event,
  fallback,
  wrapBody,
  fallbackActions,
}: MatchedRenderer & {
  event: PluginEvent;
  fallback: ReactElement;
  fallbackActions?: ReactNode;
  wrapBody?: (body: ReactNode) => ReactNode;
}) {
  const body = <Component event={event} />;
  return (
    <ErrorBoundary
      fallbackRender={() => fallback}
      // After a failure the plugin tries again once another renderer or other content comes along,
      // as a reply streams in, not each time the timeline draws the same message again.
      resetKeys={[Component, JSON.stringify(event.content)]}
      onError={(thrown: unknown, info) => {
        // eslint-disable-next-line no-console
        console.error(`[plugin ${tag}] failed to render a message; core renders it`, thrown);
        reportBoundaryError(pluginFailure(tag, thrown), info.componentStack);
      }}
    >
      {wrapBody ? wrapBody(body) : body}
      {fallbackActions}
    </ErrorBoundary>
  );
}
