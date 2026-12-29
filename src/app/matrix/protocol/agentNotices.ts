import { isRecord } from '../../lib/isRecord';
import { readReplyPhase } from './aiRun';
import { readCompactionNotice } from './compactions';
import { getLongTextSource } from './longText';
import { readSkillReviewNotice } from './skillReview';
import { readSnoozeEndedNote } from './threadSnooze';
import { readTodoPoke } from './todoPoke';
import { SOURCE_KIND_KEY, readTriggerWake, type TriggerWakeInfo } from './triggerWake';

const nonBlank = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/**
 * A scheduled task's prompt as posted into its thread, kept whole: unlike a trigger wake, its body
 * is not parsed. A reply (it has a run or stream status), a room message and a thread root are not
 * wakes.
 */
const readScheduledWake = (content: Record<string, unknown>): TriggerWakeInfo | null => {
  const { body, 'm.relates_to': relation } = content;
  return content.msgtype === 'm.text' &&
    content[SOURCE_KIND_KEY] === 'scheduled' &&
    nonBlank(content['io.mindroom.scheduled_task_id']) &&
    isRecord(relation) &&
    relation.rel_type === 'm.thread' &&
    nonBlank(relation.event_id) &&
    nonBlank(body) &&
    readReplyPhase(content) === undefined
    ? { sourceKind: 'scheduled', prompt: body, rawBody: body }
    : null;
};

/** Notice classification shared by attachment planning and the quiet marker renderer. */
export const readAgentNotice = (content: Record<string, unknown>, originTs: number | undefined) => {
  const note = readSnoozeEndedNote(content);
  if (note !== null) return { kind: 'snooze-ended' as const, note };
  const review = readSkillReviewNotice(content);
  if (review) return { kind: 'skill-review' as const, review };
  if (!getLongTextSource(content)) {
    const wake = readTriggerWake(content);
    if (wake) return { kind: 'trigger-wake' as const, wake };
    const scheduled = readScheduledWake(content);
    if (scheduled) return { kind: 'scheduled-wake' as const, wake: scheduled };
    const poke = readTodoPoke(content);
    if (poke) return { kind: 'todo-poke' as const, poke };
  }
  const compaction = readCompactionNotice(content, originTs);
  return compaction ? { kind: 'compaction' as const, compaction } : null;
};
