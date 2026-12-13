import { Badge, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { AgentActionStatus } from './agentAuditTypes';

const statusVariant = {
  completed: 'Success',
  approved: 'Success',
  denied: 'Warning',
  expired: 'Secondary',
  failed: 'Critical',
  running: 'Warning',
} as const satisfies Record<AgentActionStatus, string>;

export function AgentActionStatusBadge({ status }: { status: AgentActionStatus }) {
  const { t } = useTranslation();
  return (
    <Badge variant={statusVariant[status]} fill="Soft" radii="300">
      <Text size="L400">{t(`featureUi.agentAudit.statuses.${status}`)}</Text>
    </Badge>
  );
}
