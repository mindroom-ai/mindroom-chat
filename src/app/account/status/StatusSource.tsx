import { useTranslation } from 'react-i18next';
import { formatEndTime } from '../../lib/time';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { parseMatrixToRoomEvent } from '../../matrix/matrix-to';
import { useMentionClickHandler } from '../../messages/useMentionClickHandler';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { useAgentProfile } from '../../subagents/AgentAvatar';
import { IsolatedText, isolateInSentence } from '../../ui/directional';
import { InlineAction } from '../../ui/kit/InlineAction';
import type { PersonalStatus } from './api';

/** The agent that set the status, as the room it was set from knows it, and that message. */
export const useStatusSource = ({ set_by_agent, source_url }: PersonalStatus) => {
  const mx = useMatrixClient();
  const message = source_url ? parseMatrixToRoomEvent(source_url) : undefined;
  const userId = set_by_agent ?? '';
  const name = getMxIdLocalPart(userId)?.replace(/^mindroom_/, '') ?? userId;
  return { agent: useAgentProfile(mx.getRoom(message?.roomIdOrAlias), name, userId), message };
};

type StatusSourceProps = {
  status: PersonalStatus;
  text: 'setAt' | 'setBy';
  className?: string;
  onOpen?: () => void;
};

/** Which agent set the status and when: a link to the message it was set from, where one is known. */
export function StatusSource({ status, text, className, onOpen }: StatusSourceProps) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const { agent, message } = useStatusSource(status);
  const openMessage = useMentionClickHandler(message?.roomIdOrAlias ?? '');
  const name = isolateInSentence(agent.name);
  const time = formatEndTime(Date.parse(status.set_at), hour24Clock, i18n.language);
  const label = <IsolatedText text={t(`featureUi.personalStatus.${text}`, { name, time })} />;
  if (!message) return label;
  return (
    <InlineAction
      className={className}
      aria-label={t('featureUi.personalStatus.openSource', { name: agent.name })}
      data-mention-id={message.roomIdOrAlias}
      data-mention-event-id={message.eventId}
      data-mention-via={message.viaServers?.join(',')}
      onClick={(event) => {
        onOpen?.();
        openMessage(event);
      }}
    >
      {label}
    </InlineAction>
  );
}
