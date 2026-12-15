import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { markOverlayDismissed } from '../lib/overlayFocus';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';
import { revealDirectionControls } from '../ui/directional';
import { PageHeader } from '../ui/page/Page';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { SheetFooter, SheetTitleBar } from '../ui/DialogChrome.css';
import { KitButton } from '../ui/kit/Button';
import { Modal500 } from '../ui/Modal500';
import { AgentActionStatusBadge } from './AgentActionStatusBadge';
import { agentAuditErrorKey } from './agentAuditApi';
import { actionHeadline } from './agentActionTimelineModel';
import { useAgentActionJump, type hasRedactedActionTarget } from './useAgentActionJump';
import type { useAgentActionDetail } from './useAgentAudit';
import { visibleActionRoomId, type AgentAction } from './agentAuditTypes';
import * as css from './agentAudit.css';

type Props = {
  action: AgentAction;
  opener: HTMLElement;
  close: () => void;
  formatTime: (timestamp: string) => string;
  query: Pick<ReturnType<typeof useAgentActionDetail>, 'data' | 'error' | 'isPending' | 'isPaused'>;
  isTargetRedacted: typeof hasRedactedActionTarget;
};

function DetailPreview({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    value != null && (
      <section className={css.Preview}>
        <Text as="h3" size="L400">
          {label}
        </Text>
        <pre className={css.Code}>
          <code>{value}</code>
        </pre>
      </section>
    )
  );
}

export function AgentActionDetailModal({
  action,
  opener,
  close,
  formatTime,
  query: { data: detail, error, isPending, isPaused },
  isTargetRedacted,
}: Props) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const jump = useAgentActionJump(isTargetRedacted);
  const closer = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    markOverlayDismissed(closer.current);
    close();
  };
  const record = detail ?? action;
  const room = useJoinedRoom(mx, visibleActionRoomId(record) ?? undefined);
  const identifier = (value: string | null) =>
    value == null ? null : <bdi>{revealDirectionControls(value)}</bdi>;
  const headline = actionHeadline(record, 1, t);
  const fields: [string, ReactNode][] = [
    [t('featureUi.agentAudit.agent'), identifier(record.agent_name)],
    [t('featureUi.agentAudit.status'), <AgentActionStatusBadge key="status" action={record} />],
    [t('featureUi.agentAudit.time'), formatTime(record.timestamp)],
    [t('featureUi.agentAudit.category'), t(`featureUi.agentAudit.categories.${record.category}`)],
    [
      t('featureUi.agentAudit.duration'),
      detail?.duration_ms == null
        ? null
        : t('featureUi.agentAudit.milliseconds', { value: detail.duration_ms }),
    ],
    [t('threadActions.summary'), headline === record.summary ? null : identifier(record.summary)],
    [t('featureUi.agentAudit.recordedStatus'), <code key="raw-status">{record.status}</code>],
    [t('featureUi.agentAudit.tool'), identifier(record.tool_name)],
    [t('featureUi.agentAudit.source'), identifier(record.source_kind)],
    [t('featureUi.agentAudit.timeline.roomId'), identifier(record.room_id)],
    [t('featureUi.agentAudit.requester'), identifier(record.requester_user_id)],
    [t('featureUi.agentAudit.timeline.actionId'), identifier(record.action_id)],
    [t('featureUi.agentAudit.timeline.threadId'), identifier(record.thread_id)],
    [t('featureUi.agentAudit.timeline.eventId'), identifier(record.event_id)],
  ];
  return (
    <Modal500 requestClose={dismiss} opener={opener} fillPhoneScreen>
      <PageHeader className={SheetTitleBar}>
        <Text as="h2" size="H4" className={css.DetailTitle}>
          {t('featureUi.agentAudit.detail')}
        </Text>
        <DialogCloseButton ref={closer} label={t('featureUi.agentAudit.close')} onClick={dismiss} />
      </PageHeader>
      <SheetScrollArea tabIndex={0}>
        <div className={css.Detail}>
          <div className={css.ActionText}>
            <Text as="h3" size="T400">
              <bdi>{headline}</bdi>
            </Text>
            {!error && room?.name && <p className={css.Context}>{identifier(room.name)}</p>}
          </div>
          <DetailPreview
            label={t('featureUi.agentAudit.error')}
            value={detail?.redacted_error_preview}
          />
          {error ? (
            <p role="alert" className={css.Error}>
              {t(agentAuditErrorKey(error))}
            </p>
          ) : isPaused ? (
            <p role="status">{t('featureUi.agentAudit.network')}</p>
          ) : (
            isPending && <p role="status">{t('featureUi.agentAudit.loadingDetail')}</p>
          )}
          <dl className={css.DetailFields}>
            {fields.map(
              ([label, value]) =>
                value != null && (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                )
            )}
          </dl>
          <DetailPreview
            label={t('featureUi.agentAudit.args')}
            value={record.redacted_args_preview}
          />
          {detail && (
            <>
              <DetailPreview
                label={t('featureUi.agentAudit.result')}
                value={detail.redacted_result_preview}
              />
              {Object.keys(detail.metadata).length > 0 && (
                <DetailPreview
                  label={t('featureUi.agentAudit.metadata')}
                  value={JSON.stringify(detail.metadata, null, 2)}
                />
              )}
            </>
          )}
        </div>
      </SheetScrollArea>
      {room && !isTargetRedacted(record, room) && (
        <div className={SheetFooter}>
          <KitButton className={css.WrapButton} onClick={() => jump(record, close)}>
            {t(record.thread_id ? 'threadActions.open' : 'featureUi.agentAudit.jump')}
          </KitButton>
        </div>
      )}
    </Modal500>
  );
}
