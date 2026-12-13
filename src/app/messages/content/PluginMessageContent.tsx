import type { ReactElement, ReactNode } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { Box } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { FALLBACK_MIMETYPE } from '../../lib/mimeTypes';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { pluginFailure } from '../../plugins/pluginFailure';
import type { MatchedRenderer, PluginEvent } from '../../plugins/messageRenderers';
import { AttachmentCopyLinkButton } from '../MessageCopyLinkItem';
import { FileDownloadButton } from './FileHeader';
import { readFileName, readMediaSource } from './MsgTypeRenderers';

/** A client plugin's rendering of a message; if it fails, `fallback` (core's) shows instead. */
export function PluginMessageContent({
  tag,
  renderer: { Component },
  event,
  fallback,
  wrapBody,
  groupedAttachment,
  mEvent,
}: MatchedRenderer & {
  event: PluginEvent;
  fallback: ReactElement;
  groupedAttachment?: boolean;
  mEvent?: MatrixEvent;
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
      {groupedAttachment && (
        <GroupedPluginAttachmentActions content={event.content} mEvent={mEvent} />
      )}
    </ErrorBoundary>
  );
}

/** A plugin supplies the body, but grouped members still need the host's actions. */
function GroupedPluginAttachmentActions({
  content,
  mEvent,
}: {
  content: PluginEvent['content'];
  mEvent?: MatrixEvent;
}) {
  const owner = getEventAttachmentOwner(mEvent);
  const filename = readFileName(content) ?? '';
  const source = readMediaSource(content);
  return (
    <Box alignItems="Center" gap="100">
      <AttachmentCopyLinkButton owner={owner} name={filename} />
      {source && (
        <FileDownloadButton
          {...source}
          owner={owner}
          filename={filename}
          mimeType={FALLBACK_MIMETYPE}
        />
      )}
    </Box>
  );
}
