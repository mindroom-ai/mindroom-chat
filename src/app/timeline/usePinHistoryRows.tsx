import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  addedPinIds,
  historicalPinsByRow,
  includeHiddenPinAnchors,
  isPinnedState,
} from '../event-store/timeline/roomPinHistory';
import type { TimelineEventEntry } from '../event-store/timeline/roomTimelineEvents';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import {
  IMPORT_HISTORY_EVENT,
  isImportSetup,
  readImportHistory,
} from '../matrix/protocol/importHistory';
import { PinHistoryCard } from '../messages/pins/PinHistoryCard';
import { Time } from '../messages/Time';
import { settingsAtom } from '../preferences/settings';
import { useSetting } from '../preferences/useSetting';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';

type History = ReturnType<typeof useImportHistory>;
const EMPTY_IDS: ReadonlySet<string> = new Set();

export const useImportHistory = (room: Room, enabled: boolean, ignored: ReadonlySet<string>) => {
  const stateKey = enabled ? '' : null;
  const event = useStateEvent(room, IMPORT_HISTORY_EVENT, stateKey);
  const create = useStateEvent(room, 'm.room.create', stateKey);
  const redacted = event?.isRedacted();
  return useMemo(() => {
    const history = redacted ? undefined : readImportHistory(room.roomId, event, create);
    if (!history) return undefined;
    return {
      ...history,
      creator: create?.getSender(),
      historicalTargets: new Set(history.pins.map(({ target }) => target)),
      pins: ignored.size
        ? history.pins.filter(({ actor }) => actor === null || !ignored.has(actor))
        : history.pins,
    };
  }, [room.roomId, event, create, redacted, ignored]);
};

export const hiddenRoomHistoryIds = (
  roomId: string,
  rows: readonly MatrixEvent[],
  history: History,
  showHidden: boolean,
  enabled: boolean
): ReadonlySet<string> => {
  if (enabled && !history && !showHidden) return EMPTY_IDS;
  const hidden = new Set<string>();
  for (const event of rows) {
    const id = event.getId();
    if (!id || event.getRoomId() !== roomId) continue;
    if (isPinnedState(event)) {
      const batch = history?.pin_batches.has(id);
      if (!enabled || (batch ? !showHidden : addedPinIds(event).length === 0)) hidden.add(id);
    } else if (!showHidden && history && isImportSetup(roomId, event, history)) hidden.add(id);
  }
  return hidden;
};

const PIN_HEIGHT = 48;

const mayBeLegacyBatch = (roomId: string, event: MatrixEvent, history: History, ids: string[]) => {
  if (!history?.creator || event.getRoomId() !== roomId || event.getSender() !== history.creator)
    return false;
  const { prev_content, replaces_state, prev_sender } = event.getUnsigned();
  return (
    prev_content === undefined &&
    replaces_state === undefined &&
    prev_sender === undefined &&
    ids.length > 0 &&
    ids.every((id) => history.historicalTargets.has(id))
  );
};

function LegacyPinBatch({ at, children }: { at: number; children: ReactNode }) {
  const { t } = useTranslation();
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary style={{ cursor: 'pointer' }}>
        <Text as="span" size="T200" priority="300">
          {t('mindroomUi.messages.pinHistory.pinListUpdated')}
        </Text>{' '}
        <Time ts={at} hour24Clock={hour24Clock} dateFormatString={dateFormatString || undefined} />
      </summary>
      {open && children}
    </details>
  );
}

export function usePinHistoryRows({
  room,
  history,
  classic,
  chronological,
  entries,
  linkedTimelines,
  ignored,
  isSuppressedPinAnchor,
  isHiddenBeforeFolding,
  groupedTailIds,
  renderMessage,
}: {
  room: Room;
  history: History;
  classic: boolean;
  chronological: boolean;
  entries: TimelineEventEntry[];
  linkedTimelines: EventTimeline[];
  ignored: ReadonlySet<string>;
  isSuppressedPinAnchor: (id: string) => boolean;
  isHiddenBeforeFolding: (event: MatrixEvent) => boolean;
  groupedTailIds?: ReadonlySet<string>;
  renderMessage: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode;
}) {
  const { t } = useTranslation();
  const byRow = useMemo(() => {
    const pins = history?.pins.filter(({ after }) => !isSuppressedPinAnchor(after));
    if (!pins?.length) return undefined;
    const canUseHiddenAnchor = (event: MatrixEvent) =>
      event.isRedacted() || ignored.has(event.getSender() ?? '');
    return historicalPinsByRow(
      room.roomId,
      includeHiddenPinAnchors(
        linkedTimelines,
        entries,
        new Set(pins.map((pin) => pin.after)),
        classic,
        canUseHiddenAnchor
      ),
      pins,
      classic,
      (event) =>
        isHiddenBeforeFolding(event) ||
        isRowlessTimelineEvent(event) ||
        !!groupedTailIds?.has(event.getId() ?? ''),
      canUseHiddenAnchor
    );
  }, [
    room.roomId,
    linkedTimelines,
    entries,
    history,
    classic,
    ignored,
    isSuppressedPinAnchor,
    isHiddenBeforeFolding,
    groupedTailIds,
  ]);
  const renderAfterRoomRow = useCallback(
    (id?: string) =>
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
      if (event.getRoomId() === room.roomId && history?.pin_batches.has(eventId)) {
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
      const targets = addedPinIds(event);
      const legacy = mayBeLegacyBatch(room.roomId, event, history, targets);
      const cards = targets.map((target) => (
        <PinHistoryCard
          key={target}
          room={room}
          actor={legacy ? null : (event.getSender() ?? null)}
          at={event.getTs()}
          target={target}
          ignored={ignored}
        />
      ));
      return (
        <div data-message-id={eventId} data-message-item={row.index}>
          {legacy ? <LegacyPinBatch at={event.getTs()}>{cards}</LegacyPinBatch> : cards}
        </div>
      );
    },
    [chronological, history, ignored, renderMessage, room, t]
  );
  const extraHeight = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId() ?? '';
      const targets =
        isPinnedState(event) && !history?.pin_batches.has(id) ? addedPinIds(event) : [];
      const rendered = mayBeLegacyBatch(room.roomId, event, history, targets) ? 0 : targets.length;
      return PIN_HEIGHT * ((byRow?.get(id)?.length ?? 0) + rendered);
    },
    [byRow, history, room.roomId]
  );
  return { renderEvent, renderAfterRoomRow, extraHeight };
}
