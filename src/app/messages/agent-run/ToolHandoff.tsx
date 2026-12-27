import { useContext, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { useAgentMindroomServer } from '../../computer/useAgentMindroomServer';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import {
  parseBackgroundJobDetails,
  type BackgroundJobDetails,
} from '../../computer/backgroundJobDetails';
import { STATUS_READ_TIMEOUTS } from '../../lib/mindroomHttp';
import { useJoinedRoom } from '../../matrix/hooks/useJoinedRoom';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { KitButton } from '../../ui/kit/Button';
import { ActivityResult } from '../../ui/ThreadActivity';
import * as css from '../../ui/ThreadActivity.css';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { revealDirectionControls } from '../../ui/directional';
import { ToolCallMessageContext, type ToolCallMessage } from './toolCallStatus';

type JobScope = NonNullable<ToolCallMessage['jobScope']>;

type JobRead = { transport: MindroomTransport; path: string };

function JobDetails({ transport, path, jobId }: JobRead & { jobId: string }) {
  const { t } = useTranslation();
  const [answer, setAnswer] = useState<{ details?: BackgroundJobDetails }>();
  useEffect(() => {
    const controller = new AbortController();
    void transport
      .request<unknown>(path, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        ...STATUS_READ_TIMEOUTS,
      })
      .then(
        (value) => parseBackgroundJobDetails(value, jobId),
        () => undefined
      )
      .then((details) => {
        if (!controller.signal.aborted) setAnswer({ details });
      });
    return () => controller.abort();
  }, [transport, path, jobId]);
  const details = answer?.details;
  return (
    <>
      <div role="status" className={css.RowText}>
        {!answer
          ? t('mindroomUi.messages.mindroomHtmlBlocks.loadingToolDetails')
          : details
            ? t('mindroomUi.backgroundJobs.shellJobStatus', {
                status:
                  details.status === 'cancel_requested'
                    ? t('featureUi.reminders.cancelling')
                    : t(`mindroomUi.subagents.${details.status}`),
              })
            : t('mindroomUi.backgroundJobs.shellJobUnavailable')}
      </div>
      {details?.preview && <ActivityResult text={revealDirectionControls(details.preview)} />}
      {details?.truncated && (
        <div className={css.RowText}>{t('mindroomUi.backgroundJobs.shellJobPreviewTruncated')}</div>
      )}
    </>
  );
}

function InspectJob({ mx, scope, jobId }: { mx: MatrixClient; scope: JobScope; jobId: string }) {
  const { t } = useTranslation();
  const { roomId, sender, threadId } = scope;
  const joined = useJoinedRoom(mx, roomId);
  const { transport, pending } = useAgentMindroomServer(mx, roomId, sender, {
    trust: 'room',
    senderHttpsOnly: true,
  });
  if (pending || !transport || !joined) {
    return (
      <div role="status" className={css.RowText}>
        {pending
          ? t('mindroomUi.messages.mindroomHtmlBlocks.loadingToolDetails')
          : t('mindroomUi.backgroundJobs.shellJobUnavailable')}
      </div>
    );
  }
  const query = new URLSearchParams({ sender_id: sender });
  if (threadId) query.set('thread_id', threadId);
  const path = `/api/rooms/${encodeURIComponent(roomId)}/background-jobs/${jobId}?${query}`;
  return <JobDetails key={transport.key} transport={transport} path={path} jobId={jobId} />;
}

function HandoffDisclosure({
  mx,
  scope,
  jobId,
  label,
}: {
  mx: MatrixClient;
  scope: JobScope;
  jobId: string;
  label: string;
}) {
  const panelId = useId();
  const [openedBy, setOpenedBy] = useState<MatrixClient>();
  if (openedBy && openedBy !== mx) setOpenedBy(undefined);
  const open = openedBy === mx;
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const reveal = useRevealOnOpen(open, button, panel);
  return (
    <>
      <div>
        <KitButton
          ref={button}
          size="sm"
          aria-expanded={open}
          aria-controls={panelId}
          data-message-disclosure-toggle=""
          onClick={() => {
            if (!open) reveal();
            setOpenedBy(open ? undefined : mx);
          }}
        >
          {label}
        </KitButton>
      </div>
      <div ref={panel} id={panelId} hidden={!open} data-shell-job-details="">
        {open && <InspectJob mx={mx} scope={scope} jobId={jobId} />}
      </div>
    </>
  );
}

/** The historical line stays the same however the owning job goes on to settle. */
export function ToolHandoff({ jobId }: { jobId: string }) {
  const { t } = useTranslation();
  const mx = useOptionalMatrixClient();
  const scope = useContext(ToolCallMessageContext)?.jobScope;
  const label = t('mindroomUi.backgroundJobs.continuedInBackground');
  return mx && scope ? (
    <HandoffDisclosure
      key={JSON.stringify([mx.getUserId(), scope, jobId])}
      mx={mx}
      scope={scope}
      jobId={jobId}
      label={label}
    />
  ) : (
    <span className={css.RowText}>{label}</span>
  );
}
