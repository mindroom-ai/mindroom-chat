import { useMemo } from 'react';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { isRecord } from '../lib/isRecord';
import { isEventId, isUserId } from '../lib/matrixIds';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { collectMessageEdits } from '../matrix/room';
import { revealDirectionControls } from '../ui/directional';
import { trustsMessageSender } from './messageSenderTrust';
import { isPluginEnabled } from './pluginConfig';
import { registeredPlugins } from './registry';

/** Original server data only. Neither content object includes edits or mutable room state. */
export type HistoricalActivityEvent = Readonly<{
  eventId: string;
  roomId: string;
  sender: string;
  type: 'm.room.message';
  originServerTs: number;
  content: Readonly<Record<string, unknown>>;
  roomCreate: Readonly<{
    originServerTs: number;
    content: Readonly<Record<string, unknown>>;
  }>;
}>;

type Reader = (event: MatrixEvent) => string | undefined;
const validTs = (ts: unknown): ts is number =>
  typeof ts === 'number' && Number.isSafeInteger(ts) && Math.abs(ts) <= 8.64e15;

/** Returns a per-row reader only when a plugin opts in and room creation data is available. */
export const useHistoricalActivity = (
  room: Room,
  timelineSet: EventTimelineSet,
  viewerId: string | undefined,
  config: ClientConfig | undefined
): Reader | undefined => {
  const matchers = useMemo(
    () =>
      registeredPlugins.flatMap(({ id, matchHistoricalActivity }) =>
        matchHistoricalActivity && isPluginEnabled(config, id) ? [matchHistoricalActivity] : []
      ),
    [config]
  );
  const create = useStateEvent(room, 'm.room.create', matchers.length && viewerId ? '' : null);
  const redacted = create?.isRedacted();
  return useMemo(() => {
    if (!viewerId || !create || redacted || create.status != null) return undefined;
    const roomId = room.roomId;
    const createTs = create.event.origin_server_ts;
    const createContent: unknown = create.event.content;
    if (
      !isEventId(create.getId()) ||
      create.getRoomId() !== roomId ||
      create.getType() !== 'm.room.create' ||
      create.getStateKey() !== '' ||
      !validTs(createTs) ||
      !isRecord(createContent)
    )
      return undefined;
    const roomCreate = { originServerTs: createTs, content: createContent };
    return (event: MatrixEvent) => {
      const eventId = event.getId();
      const ts = event.event.origin_server_ts;
      const sender = event.getSender();
      if (
        event.getType() !== 'm.room.message' ||
        !validTs(ts) ||
        ts >= createTs ||
        event.getRoomId() !== roomId ||
        !isEventId(eventId) ||
        event.status != null ||
        !sender ||
        !isUserId(sender) ||
        !trustsMessageSender('server', sender, viewerId) ||
        event.getStateKey() !== undefined ||
        event.isEncrypted() ||
        event.isRedacted()
      )
        return undefined;
      // The SDK content guard can drop a malformed relation; even that makes this row ineligible.
      const content: unknown = event.event.content;
      if (
        !isRecord(content) ||
        content.msgtype !== 'm.text' ||
        typeof content.body !== 'string' ||
        !content.body.trim() ||
        ['format', 'formatted_body', 'm.relates_to', 'm.new_content'].some((key) =>
          Object.hasOwn(content, key)
        ) ||
        event.replacingEvent() ||
        collectMessageEdits(eventId, event, timelineSet, getSyncedEdit(eventId)).length
      )
        return undefined;
      const { body } = content;
      for (const match of matchers) {
        try {
          if (
            match({
              eventId,
              roomId,
              sender,
              type: 'm.room.message',
              originServerTs: ts,
              content,
              roomCreate,
            }) === true
          )
            return revealDirectionControls(body);
        } catch {
          // A plugin that cannot classify this event leaves it alone.
        }
      }
      return undefined;
    };
  }, [create, redacted, room.roomId, timelineSet, matchers, viewerId]);
};
