import { useContext, type ReactElement, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { PasteAttachmentsContext } from '../pasteAttachments';
import { PasteAttachmentContent } from './PasteAttachmentContent';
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
  const pastes = useContext(PasteAttachmentsContext);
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
      {/* A successful caption replacement removes its inline previews. Retained rows stay separate. */}
      {pastes &&
        [...pastes.pastes.values()].map(({ event: file, attachment }) => {
          const id = file.getId();
          return id && pastes.hiddenEventIds.has(id) ? (
            <PasteAttachmentContent
              key={id}
              owner={getEventAttachmentOwner(file)}
              attachment={attachment}
            />
          ) : null;
        })}
    </ErrorBoundary>
  );
}
