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
import type { GetReaderScrollWait } from '../useReaderScrollWait';

type LiveReplyMessageContentProps = ComponentProps<typeof RenderMessageContent> & {
  getReaderScrollWait?: GetReaderScrollWait;
  selectionScroller?: HTMLElement | null;
  /** The resolved replacement behind getContent, if any. */
  editedEvent?: MatrixEvent;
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

const selectedReply = (scroller: HTMLElement, replyId: string): boolean => {
  const selection = scroller.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return false;
  const range = selection.getRangeAt(0);
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-selection-event]')) {
    if (row.dataset.selectionEvent === replyId && range.intersectsNode(row)) return true;
  }
  return false;
};

/**
 * Message content of an agent reply with its live reply frames (MSC2477 ephemeral events) laid
 * over the durable edit while the reply streams. URL previews wait for the final edit: a live
 * frame's links are still being typed. In Classic, intermediate updates wait out reader scrolls.
 */
export function LiveReplyMessageContent({
  getReaderScrollWait,
  selectionScroller,
  editedEvent,
  ...props
}: LiveReplyMessageContentProps) {
  const { mEvent, getContent, urlPreview } = props;
  const mx = useMatrixClient();
  const durableContent = getContent<IContent>();
  const latest = useLiveReplyContent(mx, mEvent, durableContent, props.passive);
  const committed = useRef<LiveReplyContent & { identity: string; edit?: MatrixEvent }>(undefined);
  const [, repaint] = useReducer((revision: number) => revision + 1, 0);
  const roomId = mEvent?.getRoomId();
  const replyId = mEvent?.getId();
  const identity =
    (getReaderScrollWait || selectionScroller) && roomId && replyId && !mEvent?.isRedacted()
      ? `${roomId}\0${replyId}`
      : undefined;
  const before = committed.current;
  const rest = identity && before?.identity === identity ? getReaderScrollWait?.() : undefined;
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
  // Any revision of a selected agent reply can collapse the native range, including the first
  // edit after approval and the final edit if the displayed text is still from before approval.
  const holdSelection =
    selectionScroller &&
    replyId &&
    identity &&
    before?.identity === identity &&
    !samePresentation(before, latest) &&
    !isEditRedacted(mx, roomId, before.edit) &&
    selectedReply(selectionScroller, replyId);
  const held = hold || holdSelection ? before : undefined;
  const { content, live } = held ?? latest;
  const edit = held ? held.edit : editedEvent;
  const deferred = !!held && !samePresentation(held, latest);

  // Remember only committed presentation, not intermediate renders or store frames.
  useLayoutEffect(() => {
    committed.current = identity ? { identity, content, live, edit } : undefined;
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
  }, [identity, content, live, edit, hold, deferred]);
  useLayoutEffect(() => {
    if (!holdSelection || !selectionScroller || !replyId) return undefined;
    const doc = selectionScroller.ownerDocument;
    const resume = () => {
      if (!selectedReply(selectionScroller, replyId)) repaint();
    };
    doc.addEventListener('selectionchange', resume);
    return () => doc.removeEventListener('selectionchange', resume);
  }, [holdSelection, replyId, selectionScroller]);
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
