import type { MatrixEvent } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { getPendingEdits } from '../../matrix/room';
import { Message, type MessageProps } from '../../messages/Message';
import { MessageRowBoundary } from '../../messages/content/MessageRowBoundary';
import { pluginFailure } from '../../plugins/pluginFailure';
import type { PluginMessageGroup } from '../pluginMessageGroups';
import type { TimelineMessageRow } from './types';

const failedGroups = new Set<string>();

export const renderPluginMessageGroupRow = ({
  row,
  group: { members, Component, tag, contentKey },
  readOnly,
  chrome,
  renderedEvents,
  renderMember,
}: {
  row: TimelineMessageRow;
  group: PluginMessageGroup;
  readOnly?: boolean;
  chrome: Pick<
    MessageProps,
    | 'room'
    | 'messageLayout'
    | 'messageSpacing'
    | 'hour24Clock'
    | 'dateFormatString'
    | 'onUserClick'
    | 'onUsernameClick'
    | 'reply'
  >;
  renderedEvents: MatrixEvent[];
  renderMember: (row: TimelineMessageRow, tail: boolean) => ReactNode;
}) => {
  for (const { event, pluginEvent, timelineSet } of members) {
    renderedEvents.push(event, ...getPendingEdits(pluginEvent.eventId, event, timelineSet));
  }
  const events = members.map(({ pluginEvent }) => pluginEvent);
  return (
    <ErrorBoundary
      key={row.eventId}
      resetKeys={[Component, contentKey]}
      onError={(error: unknown, info) => {
        if (!failedGroups.has(tag)) {
          failedGroups.add(tag);
          // eslint-disable-next-line no-console
          console.error(
            `[plugin ${tag}] failed to render a message group; its rows show individually`,
            error
          );
        }
        reportBoundaryError(pluginFailure(tag, error), info.componentStack);
      }}
      fallbackRender={() =>
        members.map(({ event, pluginEvent: { eventId } }, i) => (
          <MessageRowBoundary
            key={eventId}
            render={() =>
              renderMember(
                {
                  ...row,
                  event,
                  eventId,
                  collapse: i > 0 || row.collapse,
                  previousEventId: i === 0 ? row.previousEventId : undefined,
                },
                i > 0
              )
            }
          />
        ))
      }
    >
      <Message
        {...chrome}
        groupedEventIds={events.map(({ eventId }) => eventId)}
        hideMidTurnChips={readOnly}
        mEvent={row.event}
        collapse={row.collapse}
        highlight={row.highlighted}
        data-message-id={row.eventId}
        data-message-item={row.index}
      >
        <Component events={events} />
      </Message>
    </ErrorBoundary>
  );
};
