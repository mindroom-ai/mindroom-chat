import { useCallback, useLayoutEffect, useReducer, useRef, type ComponentProps } from 'react';
import type { IContent, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  useLiveReplyContent,
  type LiveReplyContent,
} from '../../messages/live/useLiveReplyContent';
import { readReplyPhase } from '../../matrix/protocol/aiRun';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { confirmedEventId } from '../../event-store/threads/threadRouteUtils';
import type { GetReaderScrollWait } from '../useReaderScrollWait';

type LiveReplyMessageContentProps = ComponentProps<typeof RenderMessageContent> & {
  getReaderScrollWait?: GetReaderScrollWait;
};

const isEditRedacted = (
  mx: MatrixClient,
  roomId: string | undefined,
  edit: MatrixEvent | undefined
): boolean => {
  if (edit?.isRedacted()) return true;
  const id = edit?.getId();
  const room = id && roomId ? mx.getRoom(roomId) : null;
  return !!room && !!id && isKnownRedactedEventId(room, id);
};

// Resolving a durable edit may produce a new outer content object without changing the message.
const samePresentation = (before: LiveReplyContent, latest: LiveReplyContent): boolean => {
  if (before.live !== latest.live) return false;
  if (before.content === latest.content) return true;
  const keys = Object.keys(before.content);
  return (
    keys.length === Object.keys(latest.content).length &&
    keys.every((key) => Object.is(before.content[key], latest.content[key]))
  );
};

/**
 * Message content of an agent reply with its live reply frames (MSC2477 ephemeral events) laid
 * over the durable edit while the reply streams. URL previews wait for the final edit: a live
 * frame's links are still being typed. In Classic, intermediate updates wait out reader scrolls.
 */
export function LiveReplyMessageContent({
  getReaderScrollWait,
  editedEvent,
  ...props
}: LiveReplyMessageContentProps) {
  const { mEvent, getContent, urlPreview } = props;
  const mx = useMatrixClient();
  const durableContent = getContent<IContent>();
  const latest = useLiveReplyContent(mx, mEvent, durableContent, props.passive);
  const committed = useRef<
    LiveReplyContent & {
      client: MatrixClient;
      identity: string;
      edit?: MatrixEvent;
      effectiveEventId: string | undefined;
    }
  >(undefined);
  const [, repaint] = useReducer((revision: number) => revision + 1, 0);
  const roomId = mEvent?.getRoomId();
  const replyId = mEvent?.getId();
  const identity =
    getReaderScrollWait && roomId && replyId && !mEvent?.isRedacted()
      ? `${roomId}\0${replyId}\0${props.threadId ?? ''}`
      : undefined;
  const before = committed.current;
  const rest =
    identity && before?.identity === identity && before.client === mx
      ? getReaderScrollWait?.()
      : undefined;
  const hold =
    rest &&
    before &&
    readReplyPhase(before.content) === 'live' &&
    readReplyPhase(durableContent) === 'live' &&
    readReplyPhase(latest.content) === 'live' &&
    isTrustedMindroomAgent(mEvent?.getSender(), mx.getUserId(), roomId) &&
    !isEditRedacted(mx, roomId, before.edit)
      ? rest
      : undefined;
  const held = hold ? before : undefined;
  const { content, live, ephemeral } = held ?? latest;
  const edit = held ? held.edit : editedEvent;
  const confirmedId =
    !ephemeral && !isEditRedacted(mx, roomId ?? props.roomId, edit)
      ? confirmedEventId(edit ?? mEvent)
      : undefined;
  // A retained checkpoint cannot acquire a different ID or keep one that is no longer valid.
  const effectiveEventId = !held || held.effectiveEventId === confirmedId ? confirmedId : undefined;
  const deferred = !!held && !samePresentation(held, latest);

  // Remember only committed presentation, not intermediate renders or store frames.
  useLayoutEffect(() => {
    committed.current = identity
      ? { client: mx, identity, content, live, ephemeral, edit, effectiveEventId }
      : undefined;
    if (!hold) return;
    let current = true;
    void hold.rest.then(() => {
      if (!current) return;
      if (deferred) hold.preserveLiveEnd();
      repaint();
    });
    return () => {
      current = false;
    };
  }, [mx, identity, content, live, ephemeral, edit, effectiveEventId, hold, deferred]);
  const getLiveContent = useCallback(() => content, [content]) as <T>() => T;

  return (
    <RenderMessageContent
      {...props}
      msgType={typeof content.msgtype === 'string' ? content.msgtype : props.msgType}
      getContent={getLiveContent}
      urlPreview={urlPreview && !live}
      effectiveEventId={effectiveEventId}
      editedEvent={edit}
    />
  );
}
