import { useCallback, useLayoutEffect, useReducer, useRef, type ComponentProps } from 'react';
import type { IContent } from 'matrix-js-sdk';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  useLiveReplyContent,
  type LiveReplyContent,
} from '../../messages/live/useLiveReplyContent';
import { readReplyPhase } from '../../matrix/protocol/aiRun';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import type { GetReaderScrollWait } from '../useReaderScrollWait';

type LiveReplyMessageContentProps = ComponentProps<typeof RenderMessageContent> & {
  getReaderScrollWait?: GetReaderScrollWait;
};

/**
 * Message content of an agent reply with its live reply frames (MSC2477 ephemeral events) laid
 * over the durable edit while the reply streams. URL previews wait for the final edit: a live
 * frame's links are still being typed. In Classic, intermediate updates wait out reader scrolls.
 */
export function LiveReplyMessageContent({
  getReaderScrollWait,
  ...props
}: LiveReplyMessageContentProps) {
  const { mEvent, getContent, urlPreview } = props;
  const mx = useMatrixClient();
  const durableContent = getContent<IContent>();
  const latest = useLiveReplyContent(mx, mEvent, durableContent, props.passive);
  const committed = useRef<(LiveReplyContent & { identity: string }) | undefined>(undefined);
  const [, repaint] = useReducer((revision: number) => revision + 1, 0);
  const roomId = mEvent?.getRoomId();
  const replyId = mEvent?.getId();
  const identity =
    getReaderScrollWait && roomId && replyId && !mEvent?.isRedacted()
      ? `${roomId}\0${replyId}`
      : undefined;
  const before = committed.current;
  const rest = identity && before?.identity === identity ? getReaderScrollWait?.() : undefined;
  const hold =
    rest &&
    readReplyPhase(durableContent) === 'live' &&
    readReplyPhase(latest.content) === 'live' &&
    isTrustedMindroomAgent(mEvent?.getSender(), mx.getUserId(), roomId)
      ? rest
      : undefined;
  const { content, live } = hold && before ? before : latest;

  // Remember only committed presentation, not intermediate renders or store frames.
  useLayoutEffect(() => {
    committed.current = identity ? { identity, content, live } : undefined;
    if (!hold) return;
    let current = true;
    void hold.then(() => {
      if (current) repaint();
    });
    return () => {
      current = false;
    };
  }, [identity, content, live, hold]);
  const getLiveContent = useCallback(() => content, [content]) as <T>() => T;

  return (
    <RenderMessageContent
      {...props}
      msgType={typeof content.msgtype === 'string' ? content.msgtype : props.msgType}
      getContent={getLiveContent}
      urlPreview={urlPreview && !live}
    />
  );
}
