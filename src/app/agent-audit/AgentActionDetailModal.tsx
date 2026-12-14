import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Text } from 'folds';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';
import { revealDirectionControls } from '../ui/directional';
import { PageHeader } from '../ui/page/Page';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { SheetFooter, SheetTitleBar } from '../ui/DialogChrome.css';
import { Modal500 } from '../ui/Modal500';
import { AgentActionStatusBadge } from './AgentActionStatusBadge';
import { agentAuditErrorKey } from './agentAuditApi';
import { isRedactedAction } from './agentActionTimeline';
import { useAgentActionJump } from './useAgentActionJump';
import { useAgentActionDetail } from './useAgentAudit';
import type { AgentAction } from './agentAuditTypes';
import * as css from './agentAudit.css';

type Props = {
  action: AgentAction;
  opener: HTMLElement;
  close: () => void;
  formatTime: (timestamp: string) => string;
  transport: Parameters<typeof useAgentActionDetail>[0];
  userId: string | null;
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
  transport,
  userId,
}: Props) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const jump = useAgentActionJump();
  const {
    data: detail,
    error,
    isPending,
    isPaused,
  } = useAgentActionDetail(transport, userId, action.action_id);
  const record = detail ?? action;
  const room = useJoinedRoom(
    mx,
    isRedactedAction(record) ? undefined : (record.room_id ?? undefined)
  );
  const identifier = (value: string | null) =>
    value == null ? null : <bdi>{revealDirectionControls(value)}</bdi>;
  const fields: [string, ReactNode][] = [
    [t('featureUi.agentAudit.agent'), identifier(record.agent_name)],
    [t('featureUi.agentAudit.category'), t(`featureUi.agentAudit.categories.${record.category}`)],
    [
      t('featureUi.agentAudit.status'),
      <AgentActionStatusBadge key="status" status={record.status} />,
    ],
    [t('featureUi.agentAudit.room'), identifier(record.room_id)],
    [t('featureUi.agentAudit.tool'), identifier(record.tool_name)],
    [t('featureUi.agentAudit.time'), formatTime(record.timestamp)],
    [t('featureUi.agentAudit.requester'), identifier(record.requester_user_id)],
    [t('featureUi.agentAudit.source'), identifier(record.source_kind)],
    [t('featureUi.agentAudit.timeline.actionId'), identifier(record.action_id)],
    [t('featureUi.agentAudit.timeline.threadId'), identifier(record.thread_id)],
    [t('featureUi.agentAudit.timeline.eventId'), identifier(record.event_id)],
    [
      t('featureUi.agentAudit.duration'),
      detail?.duration_ms == null
        ? null
        : t('featureUi.agentAudit.milliseconds', { value: detail.duration_ms }),
    ],
  ];
  return (
    <Modal500 requestClose={close} opener={opener} fillPhoneScreen>
      <PageHeader className={SheetTitleBar}>
        <Text as="h2" size="H4" className={css.DetailTitle}>
          {t('featureUi.agentAudit.detail')}
        </Text>
        <DialogCloseButton label={t('featureUi.agentAudit.close')} onClick={close} />
      </PageHeader>
      <SheetScrollArea tabIndex={0}>
        <div className={css.Detail}>
          <Text as="p" size="T400">
            {record.summary}
          </Text>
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
          {error ? (
            <p role="alert" className={css.Error}>
              {t(agentAuditErrorKey(error))}
            </p>
          ) : isPaused ? (
            <p role="status">{t('featureUi.agentAudit.network')}</p>
          ) : (
            isPending && <p role="status">{t('featureUi.agentAudit.loadingDetail')}</p>
          )}
          {detail && (
            <>
              <DetailPreview
                label={t('featureUi.agentAudit.result')}
                value={detail.redacted_result_preview}
              />
              <DetailPreview
                label={t('featureUi.agentAudit.error')}
                value={detail.redacted_error_preview}
              />
              <DetailPreview
                label={t('featureUi.agentAudit.metadata')}
                value={JSON.stringify(detail.metadata, null, 2)}
              />
            </>
          )}
        </div>
      </SheetScrollArea>
      {room && (
        <div className={SheetFooter}>
          <Button
            type="button"
            variant="Secondary"
            fill="Soft"
            radii="300"
            onClick={() => jump(record, close)}
          >
            <Text size="B400">{t('featureUi.agentAudit.jump')}</Text>
          </Button>
        </div>
      )}
    </Modal500>
  );
}
