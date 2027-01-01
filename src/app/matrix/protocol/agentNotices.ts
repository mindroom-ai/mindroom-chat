import { readCompactionNotice } from './compactions';
import { getLongTextSource } from './longText';
import { readSkillReviewNotice } from './skillReview';
import { readSnoozeEndedNote } from './threadSnooze';
import { readTodoPoke } from './todoPoke';
import { readTriggerWake } from './triggerWake';

/** Notice classification shared by attachment planning and the quiet marker renderer. */
export const readAgentNotice = (content: Record<string, unknown>, originTs: number | undefined) => {
  const note = readSnoozeEndedNote(content);
  if (note !== null) return { kind: 'snooze-ended' as const, note };
  const review = readSkillReviewNotice(content);
  if (review) return { kind: 'skill-review' as const, review };
  if (!getLongTextSource(content)) {
    const wake = readTriggerWake(content);
    if (wake) return { kind: 'trigger-wake' as const, wake };
    const poke = readTodoPoke(content);
    if (poke) return { kind: 'todo-poke' as const, poke };
  }
  const compaction = readCompactionNotice(content, originTs);
  return compaction ? { kind: 'compaction' as const, compaction } : null;
};
