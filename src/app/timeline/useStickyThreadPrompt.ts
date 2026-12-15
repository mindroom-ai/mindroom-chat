import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EventType, MsgType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { getReplyPreviewText } from '../event-store/threads/threadMessagePreview';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { coalesceOnNextFrame } from '../lib/nextPaint';
import { roomTrustContextFor } from '../matrix/protocol/agentTrustStore';
import { trimReplyFromBody } from '../matrix/room';
import { revealDirectionControls } from '../ui/directional';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import type { TimelineListLedger } from './TimelineViewport';
import { isTurnAnswer, isTurnWake, startsTurn } from './useThreadTurnFolds';
import { readVirtualizerHoldOffset } from './virtualizerPort';

export const stickyPromptBody = ({
  msgtype,
  body,
  formatted_body: html,
}: Record<string, unknown>) => {
  if (msgtype !== MsgType.Text || typeof body !== 'string') return undefined;
  const text = trimReplyFromBody(body.replace(/\r\n/g, '\n'));
  // Fail closed on leftover quotes and on spoilers, whose plaintext fallback may expose them.
  if (/^\s*>|\|\|/.test(text) || (typeof html === 'string' && /data-mx-spoiler/i.test(html)))
    return undefined;
  return text;
};

type Prompt = { id: string; index: number; text: string };
type TurnRows = {
  room: Room;
  viewerId?: string;
  events: readonly MatrixEvent[];
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  isHidden: (event: MatrixEvent) => boolean;
  isQuietMarker: (event: MatrixEvent) => boolean;
  wakeBreaksBefore: () => ReadonlySet<string> | undefined;
};

/** Index the visible answer rows once per history revision, including unfinished turns. */
export const indexStickyPrompts = ({
  room,
  viewerId,
  events,
  getContent,
  isHidden,
  isQuietMarker,
  wakeBreaksBefore,
}: TurnRows) => {
  const byAnswer = new Map<string, Prompt>();
  if (!viewerId) return byAnswer;
  const wakes = wakeBreaksBefore();
  let prompt: Prompt | undefined;
  events.forEach((event, index) => {
    const id = event.getId();
    const roomFor = roomTrustContextFor(event.getRoomId(), room);
    if (id && wakes?.has(id)) prompt = undefined;
    if (startsTurn(event, viewerId, roomFor)) {
      prompt = undefined;
      if (
        !id ||
        event.getSender() !== viewerId ||
        event.isRedacted() ||
        isTurnWake(event) ||
        event.getType() !== EventType.RoomMessage ||
        isHidden(event) ||
        isQuietMarker(event)
      )
        return;
      const body = stickyPromptBody(getContent(event));
      const text = body && getReplyPreviewText(room, { body });
      if (text) prompt = { id, index, text: revealDirectionControls(text) };
    } else if (event.getType() === EventType.RoomEncrypted || event.isDecryptionFailure()) {
      // Until it decrypts, it might be another person's prompt.
      prompt = undefined;
    } else if (
      prompt &&
      id &&
      !isRowlessTimelineEvent(event) &&
      !isHidden(event) &&
      isTurnAnswer(event, getContent, isQuietMarker, viewerId, roomFor)
    ) {
      byAnswer.set(id, prompt);
    }
  });
  return byAnswer;
};

export const useStickyThreadPrompt = ({
  enabled,
  room,
  viewerId,
  events,
  getContent,
  isHidden,
  isQuietMarker,
  wakeBreaksBefore,
  list,
  scrollElement,
  indexOffset,
  trustVersion,
}: TurnRows & {
  enabled: boolean;
  list: TimelineListLedger;
  scrollElement: HTMLDivElement | null;
  indexOffset: number;
  trustVersion: number;
}) => {
  const byAnswer = useMemo(() => {
    void trustVersion;
    return enabled
      ? indexStickyPrompts({
          room,
          viewerId,
          events,
          getContent,
          isHidden,
          isQuietMarker,
          wakeBreaksBefore,
        })
      : undefined;
  }, [
    enabled,
    room,
    viewerId,
    events,
    getContent,
    isHidden,
    isQuietMarker,
    wakeBreaksBefore,
    trustVersion,
  ]);
  const [shown, setShown] = useState<Prompt>();
  const previous = useRef<Prompt>(undefined);
  const refresh = () => {
    const inner = list.ledger.virtualInnerRef.current;
    let next: Prompt | undefined;
    if (scrollElement?.clientHeight && inner && byAnswer?.size) {
      const { top, bottom } = readableScrollBounds(scrollElement);
      const { elementsCache, measurementsCache } = list.virtualizer;
      let first: { id: string; start: number } | undefined;
      // Only mounted tiles, not the history. A human row or a turn break at the edge is not an answer.
      for (const [id, tile] of elementsCache) {
        if (typeof id !== 'string' || !inner.contains(tile)) continue;
        const rect = tile.getBoundingClientRect();
        if (
          rect.bottom > top &&
          rect.top < bottom &&
          rect.height > 0 &&
          (!first || rect.top < first.start)
        )
          first = { id, start: rect.top };
      }
      const prompt = first && byAnswer.get(first.id);
      if (prompt) {
        const tile = elementsCache.get(prompt.id);
        const row = tile && inner.contains(tile) ? getEventElementById(tile, prompt.id) : null;
        const item = measurementsCache[prompt.index + indexOffset];
        const end =
          row?.getBoundingClientRect().bottom ??
          (item?.key === prompt.id
            ? inner.getBoundingClientRect().top -
              readVirtualizerHoldOffset(list.virtualizer) +
              item.end
            : Infinity);
        if (end <= top) next = prompt;
      }
    }
    if (previous.current !== next) {
      previous.current = next;
      setShown(next);
    }
  };
  const refreshRef = useLatestRef(refresh);
  const watching = !!byAnswer?.size;
  useLayoutEffect(() => {
    if (!watching || !scrollElement) return undefined;
    const { schedule, cancel } = coalesceOnNextFrame(() => refreshRef.current());
    scrollElement.addEventListener('scroll', schedule, { passive: true });
    return () => {
      scrollElement.removeEventListener('scroll', schedule);
      cancel();
    };
  }, [watching, scrollElement, refreshRef]);
  useLayoutEffect(refresh);
  return enabled ? shown : undefined;
};
