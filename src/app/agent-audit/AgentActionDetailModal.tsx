import { Button, Text } from 'folds';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { PageHeader } from '../ui/page/Page';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { SheetFooter, SheetTitleBar } from '../ui/DialogChrome.css';
import { Modal500 } from '../ui/Modal500';
import { agentAuditErrorMessage } from './agentAuditApi';
import { useAgentActionDetail } from './useAgentAudit';
import type { AgentAction } from './agentAuditTypes';
import { auditStrings as s, categoryLabels, statusLabels } from './strings';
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
  const mx = useMatrixClient();
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThreadDirect } = useRoomNavigate();
  const {
    data: detail,
    error,
    isPending,
    isPaused,
  } = useAgentActionDetail(transport, userId, action.action_id);
  const record = detail ?? action;
  const { room_id: roomId, thread_id: threadId, event_id: eventId } = record;
  const room = useJoinedRoom(mx, roomId ?? undefined);
  const jump = () => {
    if (!roomId || !isJoinedRoom(mx.getRoom(roomId))) return;
    close();
    if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId ?? undefined);
    else if (eventId) navigateRoomFocusEvent(roomId, eventId);
    else navigateRoom(roomId);
  };
  const fields = [
    [s.agent, record.agent_name],
    [s.category, categoryLabels[record.category]],
    [s.status, statusLabels[record.status]],
    [s.room, room?.name || roomId],
    [s.tool, record.tool_name],
    [s.time, formatTime(record.timestamp)],
    [s.requester, record.requester_user_id],
    [s.source, record.source_kind],
    [s.duration, detail?.duration_ms == null ? null : s.milliseconds(detail.duration_ms)],
  ];
  return (
    <Modal500 requestClose={close} opener={opener} fillPhoneScreen>
      <PageHeader className={SheetTitleBar}>
        <Text as="h2" size="H4" className={css.DetailTitle}>
          {s.detail}
        </Text>
        <DialogCloseButton label={s.close} onClick={close} />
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
          <DetailPreview label={s.args} value={record.redacted_args_preview} />
          {error ? (
            <p role="alert" className={css.Error}>
              {agentAuditErrorMessage(error)}
            </p>
          ) : isPaused ? (
            <p role="status">{s.network}</p>
          ) : (
            isPending && <p role="status">{s.loadingDetail}</p>
          )}
          {detail && (
            <>
              <DetailPreview label={s.result} value={detail.redacted_result_preview} />
              <DetailPreview label={s.error} value={detail.redacted_error_preview} />
              <DetailPreview label={s.metadata} value={JSON.stringify(detail.metadata, null, 2)} />
            </>
          )}
        </div>
      </SheetScrollArea>
      {room && (
        <div className={SheetFooter}>
          <Button type="button" variant="Secondary" fill="Soft" radii="300" onClick={jump}>
            <Text size="B400">{s.jump}</Text>
          </Button>
        </div>
      )}
    </Modal500>
  );
}
