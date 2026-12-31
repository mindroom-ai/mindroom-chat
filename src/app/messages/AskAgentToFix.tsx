import { useContext, useEffectEvent, useLayoutEffect, useState } from 'react';
import { IconArrowBackUp } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { type MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  isEventOrderedAfter,
} from '../matrix/room';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isTrustedMindroomResponder } from '../matrix/protocol/agentTrustStore';
import { isMemberJoinedOrUnloaded } from '../matrix/protocol/roomAgentTrust';
import { isIncompleteAgentReply } from '../matrix/protocol/aiRun';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../matrix/protocol/longText';
import { sanitizeText } from '../rich-text/sanitize';
import { KitButton } from '../ui/kit/Button';
import { ToolCallMessageContext, type ToolCallMessage } from './agent-run/toolCallStatus';
import {
  buildTargetedAgentMessage,
  canSendRoomMessage,
  sendMatrixMessageOrDiscardEcho,
} from './targetedAgentMessage';
import { SEND_UNDO_DELAY_MS } from './undoCountdown';
import { CountdownTrack } from './UndoCountdown.css';
import * as css from './AskAgentToFix.css';

function liveTarget(mx: MatrixClient, message: ToolCallMessage) {
  const { roomId, eventId, sender, threadId, editedEvent, editTimelineSet } = message;
  if (
    isClientDeactivated(mx) ||
    !roomId ||
    !eventId?.startsWith('$') ||
    !sender ||
    message.passive ||
    message.readOnly ||
    message.streaming ||
    message.incompleteAgentReply ||
    message.partialContent
  )
    return undefined;
  const room = mx.getRoom(roomId);
  const viewer = mx.getUserId();
  if (
    !room ||
    !viewer ||
    viewer === sender ||
    !canSendRoomMessage(room, viewer) ||
    !isTrustedMindroomResponder(sender, viewer, room) ||
    !isMemberJoinedOrUnloaded(room, sender)
  )
    return undefined;
  const event = room.findEventById(eventId);
  const revisionId = editedEvent?.getId();
  if (
    !event ||
    event.isRedacted() ||
    event.getSender() !== sender ||
    editedEvent?.isRedacted() ||
    (revisionId && isKnownRedactedEventId(room, revisionId))
  )
    return undefined;
  // Resolve with the same relation set as the row, not the SDK's possibly older applied edit.
  const latestEdit = getEditedEvent(eventId, event, editTimelineSet);
  if (
    latestEdit?.getId() !== revisionId ||
    getPendingEdits(eventId, event, editTimelineSet).some(
      (pending) => !latestEdit || isEventOrderedAfter(pending, latestEdit)
    ) ||
    isIncompleteAgentReply(getLatestMessageContent(event, latestEdit))
  )
    return undefined;
  return { mx, room, eventId, threadId, sender, revisionId };
}

const fixAppendix = (source: string, diagnostic: string, summary: string) => {
  let longestRun = 2;
  for (const [run] of `${source}\n${diagnostic}`.matchAll(/`+/g))
    longestRun = Math.max(longestRun, run.length);
  const fence = '`'.repeat(longestRun + 1);
  // Both representations quote the source and diagnostic as inert text.
  return {
    text: `\n\n${summary}\n${fence}\n${source}\n${fence}\n\n${fence}\n${diagnostic}\n${fence}`,
    html: `<details><summary>${sanitizeText(summary)}</summary><pre><code>${sanitizeText(source)}</code></pre><pre>${sanitizeText(diagnostic)}</pre></details>`,
  };
};

const FIX_LABEL = {
  idle: 'messageCodeBlock.askToFix',
  pending: 'mindroomUi.canvas.undo',
  sending: 'messageCodeBlock.fixSending',
  requested: 'messageCodeBlock.fixRequested',
  failed: 'mindroomUi.messages.runError.actions.retry',
  tooLarge: 'messageCodeBlock.askToFix',
} as const;

type AskAgentToFixProps = {
  source: string;
  diagnostic: string;
  prompt: string;
  summary: string;
  tooLargeMessage: string;
};

function FixAction({
  readTarget,
  source,
  diagnostic,
  prompt,
  summary,
  tooLargeMessage,
}: AskAgentToFixProps & { readTarget: () => ReturnType<typeof liveTarget> }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<keyof typeof FIX_LABEL>('idle');
  const send = useEffectEvent(async () => {
    const target = readTarget();
    if (!target) return setStatus('idle');
    if (source.length > MAX_EVENT_CONTENT_BYTES) return setStatus('tooLarge');
    const { mx, room, sender, eventId, threadId } = target;
    const content = buildTargetedAgentMessage(room, sender, prompt, {
      replyEventId: eventId,
      threadId,
      appendix: fixAppendix(source, diagnostic, summary),
    });
    if (contentBytes(content) > MAX_EVENT_CONTENT_BYTES) return setStatus('tooLarge');
    setStatus('sending');
    try {
      await sendMatrixMessageOrDiscardEcho(mx, room, content);
      setStatus('requested');
    } catch {
      setStatus('failed');
    }
  });
  // The key remounts this action on revision or input changes; cleanup must run before a send can fire.
  useLayoutEffect(() => {
    if (status === 'requested') {
      const timer = window.setTimeout(() => setStatus('idle'), SEND_UNDO_DELAY_MS);
      return () => window.clearTimeout(timer);
    }
    if (status !== 'pending') return undefined;
    const timer = window.setTimeout(() => {
      void send();
    }, SEND_UNDO_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  const waiting = status === 'pending';
  const disabled = status === 'sending' || status === 'requested' || status === 'tooLarge';
  return (
    <>
      {waiting && (
        <span
          className={CountdownTrack}
          style={{ animationDuration: `${SEND_UNDO_DELAY_MS}ms` }}
          aria-hidden
        />
      )}
      <KitButton
        size="sm"
        fill="None"
        className={css.FixAction}
        aria-disabled={disabled || undefined}
        before={status === 'idle' ? <IconArrowBackUp size={16} aria-hidden /> : undefined}
        onClick={(event) => {
          if (waiting) setStatus('idle');
          else if (!disabled && readTarget()) {
            event.currentTarget.focus({ preventScroll: true });
            setStatus('pending');
          }
        }}
        onKeyDown={(event) => {
          if (!waiting || event.key !== 'Escape' || event.currentTarget !== document.activeElement)
            return;
          event.preventDefault();
          event.stopPropagation();
          setStatus('idle');
        }}
      >
        <span aria-live="polite">{t(FIX_LABEL[status])}</span>
      </KitButton>
      {(status === 'failed' || status === 'tooLarge') && (
        <span role="alert" className={css.FixAlert}>
          {status === 'failed' ? t('mindroomUi.messages.runError.sendFailed') : tooLargeMessage}
        </span>
      )}
    </>
  );
}

/** Mount in a positioned, wrapping row and only for a failure the agent can repair. */
export function AskAgentToFix(props: AskAgentToFixProps) {
  const mx = useOptionalMatrixClient();
  const message = useContext(ToolCallMessageContext);
  const readTarget = () => (mx && message ? liveTarget(mx, message) : undefined);
  const target = readTarget();
  if (!target) return null;
  return (
    <FixAction
      key={JSON.stringify([
        target.room.roomId,
        target.eventId,
        target.threadId,
        target.sender,
        target.revisionId,
        props.source,
        props.diagnostic,
      ])}
      readTarget={readTarget}
      {...props}
    />
  );
}
