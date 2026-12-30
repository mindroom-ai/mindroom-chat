import {
  type ReactNode,
  useContext,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import { IconArrowBackUp, IconSitemap } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { type MatrixClient } from 'matrix-js-sdk';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isTrustedMindroomResponder } from '../../matrix/protocol/agentTrustStore';
import { isMemberJoinedOrUnloaded } from '../../matrix/protocol/roomAgentTrust';
import { isIncompleteAgentReply } from '../../matrix/protocol/aiRun';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { MarginSpaced } from '../../rich-text/CustomHtml.css';
import { sanitizeText } from '../../rich-text/sanitize';
import { KitButton } from '../../ui/kit/Button';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { Surface } from '../../ui/styles/MessageDisclosure.css';
import { ToolCallMessageContext, type ToolCallMessage } from '../agent-run/toolCallStatus';
import {
  buildTargetedAgentMessage,
  canSendRoomMessage,
  sendMatrixMessageOrDiscardEcho,
} from '../targetedAgentMessage';
import { SEND_UNDO_DELAY_MS } from '../undoCountdown';
import { CountdownTrack } from '../UndoCountdown.css';
import { MAX_ERROR_DETAIL, MermaidSyntaxError } from './lazyMermaid';
import * as css from './MermaidBlock.css';

function liveTarget(mx: MatrixClient, message: ToolCallMessage) {
  const { roomId, eventId, sender, threadId, editedEvent, editTimelineSet } = message;
  if (
    !roomId ||
    !eventId?.startsWith('$') ||
    !sender ||
    message.passive ||
    message.readOnly ||
    message.streaming ||
    message.incompleteAgentReply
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
    isIncompleteAgentReply(getLatestMessageContent(event, latestEdit))
  )
    return undefined;
  return { mx, room, eventId, threadId, sender, revisionId };
}

const fixAppendix = (source: string, parser: string, summary: string) => {
  let longestRun = 2;
  for (const [run] of `${source}\n${parser}`.matchAll(/`+/g))
    longestRun = Math.max(longestRun, run.length);
  const fence = '`'.repeat(longestRun + 1);
  // Both representations quote the data, never render the broken diagram again.
  return {
    text: `\n\n${summary}\n${fence}\n${source}\n${fence}\n\n${fence}\n${parser}\n${fence}`,
    html: `<details><summary>${sanitizeText(summary)}</summary><pre><code>${sanitizeText(source)}</code></pre><pre>${sanitizeText(parser)}</pre></details>`,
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

function MermaidFixAction({
  readTarget,
  source,
  detail,
}: {
  readTarget: () => ReturnType<typeof liveTarget>;
  source: string;
  detail: string;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<keyof typeof FIX_LABEL>('idle');
  const send = useEffectEvent(async () => {
    const target = readTarget();
    if (!target) return setStatus('idle');
    if (source.length > MAX_EVENT_CONTENT_BYTES) return setStatus('tooLarge');
    const { mx, room, sender, eventId, threadId } = target;
    const content = buildTargetedAgentMessage(room, sender, t('messageCodeBlock.fixPrompt'), {
      replyEventId: eventId,
      threadId,
      appendix: fixAppendix(source, detail, t('messageCodeBlock.fixContext')),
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
  // The key remounts this action on revision/source changes; cleanup must run before a send can fire.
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
          {t(
            status === 'failed'
              ? 'mindroomUi.messages.runError.sendFailed'
              : 'messageCodeBlock.fixTooLarge'
          )}
        </span>
      )}
    </>
  );
}

export function MermaidUnavailable({
  source,
  error,
  children,
}: {
  source: string;
  error: unknown;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const mx = useOptionalMatrixClient();
  const message = useContext(ToolCallMessageContext);
  const [open, setOpen] = useState(false);
  const id = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDetailsElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, drawerRef);
  const syntax = error instanceof MermaidSyntaxError ? error : undefined;
  const rawDetail = error instanceof Error ? error.message.slice(0, MAX_ERROR_DETAIL) : undefined;
  // The renderer trims leading whitespace; the shown and sent source does not.
  const line =
    syntax?.line === undefined
      ? undefined
      : syntax.line +
        source.slice(0, source.length - source.trimStart().length).split('\n').length -
        1;
  const readTarget = () => (syntax && mx && message ? liveTarget(mx, message) : undefined);
  const target = readTarget();
  return (
    <div className={classNames(Surface, MarginSpaced)}>
      <div className={css.FailedHeader} data-find-ignore="true">
        {/* eslint-disable-next-line mindroom/no-raw-button -- This sibling disclosure reuses the Quiet Glass disclosure header. */}
        <button
          type="button"
          ref={toggleRef}
          className={css.FailedToggle}
          aria-expanded={open}
          aria-controls={id}
          data-message-disclosure-toggle=""
          onClick={() => {
            if (!open) armReveal();
            setOpen(!open);
          }}
        >
          <IconSitemap size={16} aria-hidden />
          <span className={css.FailedLabel}>{t('messageCodeBlock.diagramUnavailable')}</span>
          <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
        </button>
        {target && syntax && (
          <MermaidFixAction
            key={JSON.stringify([
              target.room.roomId,
              target.eventId,
              target.threadId,
              target.sender,
              target.revisionId,
              source,
              syntax.message,
            ])}
            readTarget={readTarget}
            source={source}
            detail={syntax.message}
          />
        )}
      </div>
      {/* Find can open a native drawer before measuring a source match inside it. */}
      <details
        ref={drawerRef}
        id={id}
        open={open}
        onToggle={(event) => {
          if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
        }}
      >
        <summary hidden />
        <div className={css.FailedBody}>
          <p data-find-ignore="true">
            {syntax
              ? line === undefined
                ? t('messageCodeBlock.diagramSyntax')
                : t('messageCodeBlock.diagramSyntaxLine', { line })
              : t('messageCodeBlock.diagramRenderFailed')}
          </p>
          {children}
          {rawDetail && (
            <details data-find-ignore="true">
              <summary>{t('mindroomUi.messages.runError.technicalDetails')}</summary>
              <pre className={css.ParserDetail} dir="auto">
                {rawDetail}
              </pre>
            </details>
          )}
        </div>
      </details>
    </div>
  );
}
