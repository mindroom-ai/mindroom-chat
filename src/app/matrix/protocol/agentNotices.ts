import { readCompactionNotice } from './compactions';
import { getLongTextSource } from './longText';
import { readSkillReviewNotice } from './skillReview';
import { readSnoozeEndedNote } from './threadSnooze';
import { readTodoPoke } from './todoPoke';
import { readTriggerHealth } from './triggerHealth';
import { readTriggerWake } from './triggerWake';

const readWakeNotice = (content: Record<string, unknown>) => {
  const wake = readTriggerWake(content);
  if (wake) return { kind: 'trigger-wake' as const, wake };
  const poke = readTodoPoke(content);
  return poke ? { kind: 'todo-poke' as const, poke } : null;
};

/** Notices the text renderer can recognize after resolving a long-text source. */
export const readResolvedAgentNotice = (content: Record<string, unknown>) => {
  const health = readTriggerHealth(content);
  return health ? { kind: 'trigger-health' as const, health } : readWakeNotice(content);
};

/** Notice classification shared by attachment planning and the quiet marker renderer. */
export const readAgentNotice = (content: Record<string, unknown>, originTs: number | undefined) => {
  const note = readSnoozeEndedNote(content);
  if (note !== null) return { kind: 'snooze-ended' as const, note };
  const review = readSkillReviewNotice(content);
  if (review) return { kind: 'skill-review' as const, review };
  if (!getLongTextSource(content)) {
    const wake = readWakeNotice(content);
    if (wake) return wake;
  }
  const compaction = readCompactionNotice(content, originTs);
  return compaction ? { kind: 'compaction' as const, compaction } : null;
};
