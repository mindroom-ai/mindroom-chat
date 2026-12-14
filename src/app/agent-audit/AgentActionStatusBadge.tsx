import { Badge, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  isPendingApprovalAction,
  type AgentAction,
  type AgentActionStatus,
} from './agentAuditTypes';

const statusVariant = {
  completed: 'Success',
  approved: 'Success',
  denied: 'Warning',
  expired: 'Secondary',
  failed: 'Critical',
  running: 'Warning',
} as const satisfies Record<AgentActionStatus, string>;

export function AgentActionStatusBadge({
  action,
  quietCompleted,
}: {
  action: AgentAction;
  quietCompleted?: boolean;
}) {
  const { t } = useTranslation();
  const { status } = action;
  const label = isPendingApprovalAction(action)
    ? t('featureUi.reminders.statuses.pending')
    : t(`featureUi.agentAudit.statuses.${status}`);
  if (quietCompleted && status === 'completed')
    return <span className="visually-hidden">{label}</span>;
  return (
    <Badge variant={statusVariant[status]} fill="Soft" radii="300">
      <Text size="L400">{label}</Text>
    </Badge>
  );
}
