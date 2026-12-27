import { type ComponentProps, type ReactNode } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { RenderMessageContent } from '../content/RenderMessageContent';
import { getToolApprovalRenderContent } from '../../matrix/protocol/toolApproval';

type ContentProps = ComponentProps<typeof RenderMessageContent>;

/** Parsing and media settings come straight from the message renderer; the pin menu owns the rest. */
type PinnedToolApprovalRenderOptions = Pick<
  ContentProps,
  'htmlReactParserOptions' | 'linkifyOpts' | 'mediaAutoLoad' | 'outlineAttachment' | 'urlPreview'
> & {
  roomId: string;
  displayName: string;
  eventId?: string;
  /** Latest edit of the approval (the backend edits it as the request is decided). */
  editedEvent?: MatrixEvent;
};

/**
 * A pinned approval request through the message renderer, so it shows the same card as in the
 * timeline and answers the request in the approval's room and thread. A relation-only edit (an
 * encrypted pin whose edit was found by relation) carries the decided status in `m.new_content`,
 * which is merged onto the original request.
 */
export const renderPinnedToolApprovalEvent = (
  event: MatrixEvent,
  { displayName, editedEvent, eventId, ...options }: PinnedToolApprovalRenderOptions
): ReactNode => {
  const content = getToolApprovalRenderContent(
    event.getOriginalContent(),
    editedEvent?.getContent()
  );

  return (
    <RenderMessageContent
      displayName={displayName}
      msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
      eventType={event.getType()}
      ts={event.getTs()}
      getContent={(() => content) as <T>() => T}
      mediaAutoLoad={options.mediaAutoLoad}
      urlPreview={options.urlPreview}
      htmlReactParserOptions={options.htmlReactParserOptions}
      linkifyOpts={options.linkifyOpts}
      outlineAttachment={options.outlineAttachment}
      mEvent={event}
      roomId={options.roomId}
      eventId={eventId ?? event.getId()}
      threadId={event.threadRootId}
    />
  );
};
