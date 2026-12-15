import { useCallback, useMemo, type ReactNode } from 'react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  addedPinIds,
  historicalPinsByRow,
  isPinnedState,
} from '../event-store/timeline/roomPinHistory';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import {
  IMPORT_HISTORY_EVENT,
  isImportSetup,
  readImportHistory,
} from '../matrix/protocol/importHistory';
import { PinHistoryCard } from '../messages/pins/PinHistoryCard';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';

type History = ReturnType<typeof readImportHistory>;
const EMPTY_IDS: ReadonlySet<string> = new Set();

export const useImportHistory = (room: Room, enabled: boolean): History => {
  const stateKey = enabled ? '' : null;
  const event = useStateEvent(room, IMPORT_HISTORY_EVENT, stateKey);
  const create = useStateEvent(room, 'm.room.create', stateKey);
  const redacted = event?.isRedacted();
  return useMemo(
    () => (redacted ? undefined : readImportHistory(room.roomId, event, create)),
    [room.roomId, event, create, redacted]
  );
};

export const hiddenRoomHistoryIds = (
  roomId: string,
  rows: readonly MatrixEvent[],
  history: History,
  showHidden: boolean,
  enabled: boolean
): ReadonlySet<string> => {
  if (enabled && (!history || showHidden)) return EMPTY_IDS;
  const hidden = new Set<string>();
  for (const event of rows) {
    const id = event.getId();
    if (!id || event.getRoomId() !== roomId) continue;
    if (isPinnedState(event) && (!enabled || history?.pin_batches.has(id))) hidden.add(id);
    else if (history && isImportSetup(roomId, event, history)) hidden.add(id);
  }
  return hidden;
};

const PIN_HEIGHT = 48;

export function usePinHistoryRows({
  room,
  history,
  classic,
  chronological,
  rows,
  ignored,
  isHiddenBeforeFolding,
  groupedTailIds,
  renderMessage,
}: {
  room: Room;
  history: History;
  classic: boolean;
  chronological: boolean;
  rows: MatrixEvent[];
  ignored: ReadonlySet<string>;
  isHiddenBeforeFolding: (event: MatrixEvent) => boolean;
  groupedTailIds?: ReadonlySet<string>;
  renderMessage: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode;
}) {
  const { t } = useTranslation();
  const byRow = useMemo(
    () =>
      history?.pins.length
        ? historicalPinsByRow(
            room.roomId,
            rows,
            history.pins,
            classic,
            (event) => isHiddenBeforeFolding(event) || !!groupedTailIds?.has(event.getId() ?? '')
          )
        : undefined,
    [room.roomId, rows, history, classic, isHiddenBeforeFolding, groupedTailIds]
  );
  const renderAfterRoomRow = useCallback(
    (id: string) =>
      byRow
        ?.get(id)
        ?.map((pin) => (
          <PinHistoryCard
            key={pin.id}
            room={room}
            actor={pin.actor}
            at={pin.at}
            target={pin.target}
            ignored={ignored}
          />
        )),
    [byRow, ignored, room]
  );
  const renderEvent = useCallback(
    (row: TimelineMessageRow, data: TimelineMessageData) => {
      const { event, eventId } = row;
      if (!chronological || !isPinnedState(event)) return renderMessage(row, data);
      if (history?.pin_batches.has(eventId)) {
        // The batch is inspectable in Show hidden events, without duplicating its notices.
        return (
          <Text
            as="div"
            data-message-id={eventId}
            data-message-item={row.index}
            size="T200"
            priority="300"
          >
            {t('mindroomUi.messages.pinHistory.pinListUpdated')}
          </Text>
        );
      }
      return (
        <div data-message-id={eventId} data-message-item={row.index}>
          {addedPinIds(event).map((target) => (
            <PinHistoryCard
              key={target}
              room={room}
              actor={event.getSender() ?? null}
              at={event.getTs()}
              target={target}
              ignored={ignored}
            />
          ))}
        </div>
      );
    },
    [chronological, history, ignored, renderMessage, room, t]
  );
  const extraHeight = useCallback(
    (event: MatrixEvent) =>
      PIN_HEIGHT *
      ((byRow?.get(event.getId() ?? '')?.length ?? 0) +
        (isPinnedState(event) && !history?.pin_batches.has(event.getId() ?? '')
          ? addedPinIds(event).length
          : 0)),
    [byRow, history]
  );
  return { renderEvent, renderAfterRoomRow, extraHeight };
}
