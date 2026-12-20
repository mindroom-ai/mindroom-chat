import type { ReactNode } from 'react';
import { readAgentNotice, type AgentWakeNotice } from '../matrix/protocol/agentNotices';
import { SnoozeEndedMarker } from './SnoozeEndedMarker';
import { SkillReviewMarker } from './SkillReviewMarker';
import { CompactionNoticeSeam } from './agent-run/CompactionSeam';
import { TriggerWakeMarker } from './TriggerWakeMarker';
import { TodoPokeMarker } from './TodoPokeMarker';

export const renderWakeNoticeMarker = (
  notice: AgentWakeNotice,
  originTs: number | undefined,
  roomId?: string,
  senderDisplayName?: string,
  senderId?: string
): ReactNode =>
  notice.kind === 'trigger-wake' ? (
    <TriggerWakeMarker wake={notice.wake} ts={originTs} roomId={roomId} />
  ) : (
    <TodoPokeMarker
      poke={notice.poke}
      ts={originTs}
      senderDisplayName={senderDisplayName}
      senderId={senderId}
    />
  );

/**
 * The quiet line of a MindRoom agent's snooze-ended, skill review, compaction, trigger wake or
 * todo wake notice, or null for other content. A compaction, trigger wake or todo wake uses when
 * it was sent (`originTs`). The caller checks that an agent sent it.
 */
export const readAgentNoticeMarker = (
  content: Record<string, unknown>,
  originTs: number | undefined,
  roomId?: string,
  senderDisplayName?: string,
  senderId?: string
): ReactNode | null => {
  const notice = readAgentNotice(content, originTs);
  switch (notice?.kind) {
    case 'snooze-ended':
      return <SnoozeEndedMarker note={notice.note} />;
    case 'skill-review':
      return <SkillReviewMarker review={notice.review} />;
    case 'trigger-wake':
    case 'todo-poke':
      return renderWakeNoticeMarker(notice, originTs, roomId, senderDisplayName, senderId);
    case 'compaction':
      return <CompactionNoticeSeam compaction={notice.compaction} />;
    default:
      return null;
  }
};
