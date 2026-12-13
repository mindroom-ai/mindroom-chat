import { Fragment, Suspense } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import {
  enabledCallTranscriptActions,
  type CallTranscriptActionProps,
} from '../../plugins/callTranscriptActions';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { pluginFailure } from '../../plugins/pluginFailure';
import { registeredPlugins } from '../../plugins/registry';

/** Only mounted by an open call card after it validates the complete transcript. */
export function CallTranscriptActions({
  room,
  transcript,
  eventId,
  sender,
}: CallTranscriptActionProps & { eventId?: string; sender?: string }) {
  const config = usePluginClientConfig();
  const actions = enabledCallTranscriptActions(registeredPlugins, config);
  if (actions.length === 0) return null;

  // Reset action and error state on a changed transcript, not on a reparse of the same content.
  return (
    <Fragment key={JSON.stringify([room.roomId, eventId, sender, transcript])}>
      {actions.map(({ key, tag, Component }) => (
        <ErrorBoundary
          key={key}
          fallback={null}
          onError={(thrown: unknown, info) => {
            // eslint-disable-next-line no-console
            console.error(`[plugin ${tag}] failed to render a call transcript action`, thrown);
            reportBoundaryError(pluginFailure(tag, thrown), info.componentStack);
          }}
        >
          <Suspense fallback={null}>
            <Component room={room} transcript={transcript} />
          </Suspense>
        </ErrorBoundary>
      ))}
    </Fragment>
  );
}
