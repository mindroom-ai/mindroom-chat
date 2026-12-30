import type { ReactNode } from 'react';
import { readAgentNotice } from '../matrix/protocol/agentNotices';
import { SnoozeEndedMarker } from './SnoozeEndedMarker';
import { SkillReviewMarker } from './SkillReviewMarker';
import { CompactionNoticeSeam } from './agent-run/CompactionSeam';
import { TriggerWakeMarker } from './TriggerWakeMarker';
import { TodoPokeMarker } from './TodoPokeMarker';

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
  senderId?: string,
  eventId?: string
): ReactNode | null => {
  const notice = readAgentNotice(content, originTs);
  switch (notice?.kind) {
    case 'snooze-ended':
      return <SnoozeEndedMarker note={notice.note} />;
    case 'skill-review':
      return <SkillReviewMarker review={notice.review} />;
    case 'trigger-wake':
      return (
        <TriggerWakeMarker wake={notice.wake} ts={originTs} roomId={roomId} eventId={eventId} />
      );
    case 'todo-poke':
      return (
        <TodoPokeMarker
          poke={notice.poke}
          eventId={eventId}
          ts={originTs}
          senderDisplayName={senderDisplayName}
          senderId={senderId}
        />
      );
    case 'compaction':
      return <CompactionNoticeSeam compaction={notice.compaction} />;
    default:
      return null;
  }
};
