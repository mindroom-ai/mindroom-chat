import {
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon, Icons } from 'folds';
import { IconArrowBackUp, IconSitemap } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { type MatrixClient } from 'matrix-js-sdk';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isTrustedMindroomResponder } from '../../matrix/protocol/agentTrustStore';
import { isMemberJoinedOrUnloaded } from '../../matrix/protocol/roomAgentTrust';
import { isIncompleteAgentReply } from '../../matrix/protocol/aiRun';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { sanitizeText } from '../../rich-text/sanitize';
import { KitButton } from '../../ui/kit/Button';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import {
  buildTargetedAgentMessage,
  canSendRoomMessage,
  sendMatrixMessageOrDiscardEcho,
} from '../targetedAgentMessage';
import { SEND_UNDO_DELAY_MS, useUndoCountdown } from '../useUndoCountdown';
import { CountdownTrack } from '../UndoCountdown.css';
import { MermaidSyntaxError } from './lazyMermaid';
import * as css from './MermaidBlock.css';

type Target = { roomId: string; eventId: string; threadId?: string; sender: string };

function liveTarget(mx: MatrixClient, { roomId, eventId, sender }: Target) {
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
  if (
    !event ||
    event.isRedacted() ||
    event.getSender() !== sender ||
    isIncompleteAgentReply(event.getContent())
  )
    return undefined;
  return { room, event };
}

const fixAppendix = (source: string, detail: string, line: number | undefined, summary: string) => {
  const parser = line ? `Line ${line}: ${detail}` : detail;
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

type FixStatus = 'idle' | 'pending' | 'sending' | 'requested' | 'failed' | 'tooLarge';

function MermaidFixAction({
  mx,
  roomId,
  eventId,
  threadId,
  sender,
  source,
  error,
  line,
}: Target & {
  mx: MatrixClient;
  source: string;
  error: MermaidSyntaxError;
  line?: number;
}) {
  const { t } = useTranslation();
  const target = liveTarget(mx, { roomId, eventId, sender });
  const eligible = target !== undefined;
  const snapshot = useMemo(
    () => ({ mx, roomId, eventId, threadId, sender, source, error, line, eligible }),
    [mx, roomId, eventId, threadId, sender, source, error, line, eligible]
  );
  const [result, setResult] = useState<{ snapshot: typeof snapshot; status: FixStatus }>();
  const status = result?.snapshot === snapshot ? result.status : 'idle';
  const { start, cancel } = useUndoCountdown();
  useLayoutEffect(() => cancel, [cancel, snapshot]);
  useEffect(() => {
    if (status !== 'pending') return undefined;
    // A pointer click need not focus the button (notably in WebKit).
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      cancel();
      setResult(undefined);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [cancel, status]);
  useEffect(() => {
    if (status !== 'requested') return undefined;
    const timer = window.setTimeout(() => setResult(undefined), SEND_UNDO_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [status, snapshot]);

  if (!target) return null;
  const setStatus = (status: FixStatus) => setResult({ snapshot, status });
  const undo = () => {
    cancel();
    setStatus('idle');
  };
  const ask = () => {
    const revisionId = target.event.replacingEventId();
    setStatus('pending');
    start(() => {
      const next = liveTarget(mx, snapshot);
      if (!next || next.event.replacingEventId() !== revisionId) {
        setStatus('idle');
        return;
      }
      if (source.length > MAX_EVENT_CONTENT_BYTES) {
        setStatus('tooLarge');
        return;
      }
      const content = buildTargetedAgentMessage(
        next.room,
        sender,
        t('messageCodeBlock.fixPrompt'),
        {
          replyEventId: eventId,
          threadId,
          appendix: fixAppendix(source, error.message, line, t('messageCodeBlock.fixContext')),
        }
      );
      if (contentBytes(content) > MAX_EVENT_CONTENT_BYTES) {
        setStatus('tooLarge');
        return;
      }
      setStatus('sending');
      const finish = (status: FixStatus) =>
        setResult((current) => (current?.snapshot === snapshot ? { snapshot, status } : current));
      void sendMatrixMessageOrDiscardEcho(mx, next.room, content).then(
        () => finish('requested'),
        () => finish('failed')
      );
    });
  };
  const waiting = status === 'pending';
  const busy = status === 'sending' || status === 'requested';
  return (
    <>
      <KitButton
        size="sm"
        className={css.FixAction}
        aria-disabled={busy || status === 'tooLarge' || undefined}
        before={status === 'idle' ? <IconArrowBackUp size={16} aria-hidden /> : undefined}
        onClick={waiting ? undo : busy || status === 'tooLarge' ? undefined : ask}
        onKeyDown={(event) => {
          if (!waiting || event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          undo();
        }}
      >
        {waiting && (
          <span
            className={CountdownTrack}
            style={{ animationDuration: `${SEND_UNDO_DELAY_MS}ms` }}
            aria-hidden
          />
        )}
        <span aria-live="polite">
          {waiting
            ? t('mindroomUi.canvas.undo')
            : status === 'sending'
              ? t('messageCodeBlock.fixSending')
              : status === 'requested'
                ? t('messageCodeBlock.fixRequested')
                : status === 'failed'
                  ? t('mindroomUi.messages.runError.actions.retry')
                  : t('messageCodeBlock.askToFix')}
        </span>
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
  const rawDetail = error instanceof Error ? error.message.slice(0, 600) : undefined;
  // The renderer trims leading whitespace; the shown and sent source does not.
  const line =
    syntax?.line === undefined
      ? undefined
      : syntax.line +
        source.slice(0, source.length - source.trimStart().length).split('\n').length -
        1;
  const eligible =
    syntax &&
    mx &&
    message?.roomId &&
    message.eventId?.startsWith('$') &&
    message.sender &&
    !message.passive &&
    !message.readOnly &&
    !message.streaming &&
    !message.incompleteAgentReply;
  return (
    <div className={css.FailedSurface}>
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
        {eligible && (
          <MermaidFixAction
            mx={mx}
            roomId={message.roomId!}
            eventId={message.eventId!}
            threadId={message.threadId}
            sender={message.sender!}
            source={source}
            error={syntax}
            line={line}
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
