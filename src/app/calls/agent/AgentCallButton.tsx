import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Box, Icon, Icons, Spinner, Text, color } from 'folds';
import { KitButton } from '../../ui/kit/Button';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { isTrustedMindroomResponder } from '../../matrix/protocol/agentTrustStore';
import { hasVoiceCallsPresence } from './agentCall';
import { usePresenceStatuses } from './agentPresence';
import { AGENT_CALL_ERROR_KEYS, useAgentCaller } from './agentCaller';

type AgentCallButtonProps = {
  /** The room the profile was opened from; a call started here remembers it as its origin. */
  roomId: string;
  userId: string;
  displayName?: string;
  /** The agent's presence status message, which advertises voice calls. */
  presenceStatus?: string;
  /** The call started, so the profile can close. */
  onStarted?: () => void;
};

/**
 * The profile's "Call" button for a voice-capable MindRoom agent. The call is about the room the
 * profile was opened from, and about its open thread when the profile was opened inside one.
 */
export function AgentCallButton({
  roomId,
  userId,
  displayName,
  presenceStatus,
  onStarted,
}: AgentCallButtonProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  useAgentTrustVersion(roomId);
  const [search] = useSearchParams();
  const statuses = usePresenceStatuses(mx, presenceStatus === undefined ? [userId] : []);
  const status = presenceStatus ?? statuses.get(userId);
  const { call, pending, error } = useAgentCaller();

  if (
    !isTrustedMindroomResponder(userId, mx.getUserId(), mx.getRoom?.(roomId)) ||
    !hasVoiceCallsPresence(status)
  ) {
    return null;
  }

  const start = async () => {
    const started = await call({
      agentUserId: userId,
      displayName,
      roomId,
      threadId: search.get('threadId') ?? undefined,
    });
    if (started) onStarted?.();
  };

  return (
    <Box direction="Column" gap="100">
      <KitButton
        fullWidth
        tone="success"
        disabled={pending}
        before={
          pending ? <Spinner size="100" variant="Success" /> : <Icon size="100" src={Icons.Phone} />
        }
        onClick={() => void start()}
      >
        <Text as="span" size="B300">
          {t('mindroomUi.calls.agentCallButton.call')}
        </Text>
      </KitButton>
      {error && (
        <Text size="T200" style={{ color: color.Critical.Main }} role="alert">
          {t(AGENT_CALL_ERROR_KEYS[error])}
        </Text>
      )}
    </Box>
  );
}
