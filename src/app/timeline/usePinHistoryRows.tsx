import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { getMxIdServer } from '../lib/matrixIds';
import {
  hasPinPredecessor,
  historicalPinsByRow,
  includeHiddenPinAnchors,
  isPinnedState,
  pinUpdateTargets,
} from '../event-store/timeline/roomPinHistory';
import type { TimelineEventEntry } from '../event-store/timeline/roomTimelineEvents';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import {
  IMPORT_HISTORY_EVENT,
  isImportSetup,
  readImportHistory,
} from '../matrix/protocol/importHistory';
import { PinHistoryCard, PinHistoryTime } from '../messages/pins/PinHistoryCard';
import { TimelineDisclosure } from './TimelineDisclosure';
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
  enabled: boolean,
  isPinThreadHidden: (id: string) => boolean
): ReadonlySet<string> => {
  const hidden = new Set<string>();
  for (const event of rows) {
    const id = event.getId();
    if (!id || event.getRoomId() !== roomId) continue;
    if (isPinnedState(event)) {
      const batch = history?.pin_batches.has(id);
      if (
        !enabled ||
        (batch ? !showHidden : pinUpdateTargets(event).every((target) => isPinThreadHidden(target)))
      )
        hidden.add(id);
    } else if (!showHidden && history && isImportSetup(roomId, event, history)) hidden.add(id);
  }
  return hidden.size ? hidden : EMPTY_IDS;
};

const PIN_HEIGHT = 48;

const isNeutralPinBatch = (
  roomId: string,
  homeServer: string | undefined,
  event: MatrixEvent,
  history: History,
  ids: string[]
) => {
  if (!ids.length) return false;
  const key = 'io.mindroom.import_pin_batch';
  const nonce: unknown = event.getContent()[key];
  // Ordinary pin writes copy the field; only a fresh nonce signals an import write.
  if (
    typeof nonce === 'string' &&
    /^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(nonce) &&
    event.getUnsigned().prev_content?.[key] !== nonce
  )
    return true;
  if (hasPinPredecessor(event)) return false;
  const sender = event.getSender();
  // Federation backfill can drop all predecessor fields. Only same-homeserver writes are
  // presumed to be native first writes; an absent unsigned predecessor is not proof otherwise.
  if (!homeServer || getMxIdServer(sender) !== homeServer) return true;
  return (
    !!sender &&
    !!history?.creators.has(sender) &&
    event.getRoomId() === roomId &&
    ids.every((id) => history.historicalTargets.has(id))
  );
};

function PinBatch({ at, children }: { at: number; children?: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <TimelineDisclosure
        label={
          <>
            {t('mindroomUi.messages.pinHistory.pinListUpdated')}
            <span aria-hidden> · </span>
            <PinHistoryTime at={at} />
          </>
        }
        open={open}
        onToggle={children ? () => setOpen(!open) : undefined}
      />
      {open && children}
    </>
  );
}

export function usePinHistoryRows({
  room,
  viewerId,
  history,
  classic,
  chronological,
  entries,
  linkedTimelines,
  ignored,
  hiddenHistory,
  isPinThreadHidden,
  isHiddenBeforeFolding,
  groupedTailIds,
  renderMessage,
}: {
  room: Room;
  viewerId: string | undefined;
  history: History;
  classic: boolean;
  chronological: boolean;
  entries: TimelineEventEntry[];
  linkedTimelines: EventTimeline[];
  ignored: ReadonlySet<string>;
  hiddenHistory: ReadonlySet<string>;
  isPinThreadHidden: (id: string, threadRootId?: string) => boolean;
  isHiddenBeforeFolding: (event: MatrixEvent) => boolean;
  groupedTailIds?: ReadonlySet<string>;
  renderMessage: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode;
}) {
  const homeServer = getMxIdServer(viewerId);
  const byRow = useMemo(() => {
    const pins = history?.pins.filter(
      ({ after, target }) =>
        !hiddenHistory.has(after) && !isPinThreadHidden(after) && !isPinThreadHidden(target)
    );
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
    hiddenHistory,
    isPinThreadHidden,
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
            linkedTimelines={linkedTimelines}
            isPinThreadHidden={isPinThreadHidden}
          />
        )),
    [byRow, ignored, isPinThreadHidden, linkedTimelines, room]
  );
  const pinBatchType = useCallback(
    (event: MatrixEvent, targets: string[]) => {
      if (event.getRoomId() === room.roomId && history?.pin_batches.has(event.getId() ?? ''))
        return 'imported';
      // Visibility cannot change how the original update is attributed.
      return isNeutralPinBatch(room.roomId, homeServer, event, history, targets)
        ? 'expandable'
        : undefined;
    },
    [history, homeServer, room.roomId]
  );
  const isPinBatch = useCallback(
    (event: MatrixEvent) =>
      chronological && isPinnedState(event) && !!pinBatchType(event, pinUpdateTargets(event)),
    [chronological, pinBatchType]
  );
  const renderEvent = useCallback(
    (row: TimelineMessageRow, data: TimelineMessageData) => {
      const { event, eventId } = row;
      if (!chronological || !isPinnedState(event)) return renderMessage(row, data);
      const targets = pinUpdateTargets(event);
      const batch = pinBatchType(event, targets);
      if (batch === 'imported') {
        // The batch is inspectable in Show hidden events, without duplicating its notices.
        return (
          <div data-message-id={eventId} data-message-item={row.index}>
            <PinBatch at={event.getTs()} />
          </div>
        );
      }
      const neutral = batch === 'expandable';
      const cards = targets
        .filter((target) => !isPinThreadHidden(target))
        .map((target) => (
          <PinHistoryCard
            key={target}
            room={room}
            actor={neutral ? undefined : (event.getSender() ?? null)}
            at={neutral ? undefined : event.getTs()}
            target={target}
            ignored={ignored}
            linkedTimelines={linkedTimelines}
            isPinThreadHidden={isPinThreadHidden}
          />
        ));
      if (!cards.length) return null;
      return (
        <div data-message-id={eventId} data-message-item={row.index}>
          {neutral ? <PinBatch at={event.getTs()}>{cards}</PinBatch> : cards}
        </div>
      );
    },
    [chronological, ignored, isPinThreadHidden, linkedTimelines, pinBatchType, renderMessage, room]
  );
  const extraHeight = useCallback(
    (event: MatrixEvent) => {
      const id = event.getId() ?? '';
      const targets = isPinnedState(event) ? pinUpdateTargets(event) : [];
      const rendered =
        targets.length && !pinBatchType(event, targets)
          ? targets.filter((target) => !isPinThreadHidden(target)).length
          : 0;
      return PIN_HEIGHT * ((byRow?.get(id)?.length ?? 0) + rendered);
    },
    [byRow, isPinThreadHidden, pinBatchType]
  );
  const hasContentAfterRoomRow = useMemo(
    () => byRow && ((event: MatrixEvent) => byRow.has(event.getId())),
    [byRow]
  );
  return { renderEvent, renderAfterRoomRow, hasContentAfterRoomRow, isPinBatch, extraHeight };
}
