import { RUN_ERROR_ACTION_KEY } from './aiRun';
import { CHAT_UI_ACTION_KEY } from './chatUiProtocol';
import { readCompactionNotice } from './compactions';
import { readInteractiveQuestion } from './interactiveQuestion';
import { getLongTextSource } from './longText';
import { MINDROOM_SECRET_REQUEST_KEY } from './secretRequest';
import { readSkillReviewNotice } from './skillReview';
import { readSnoozeEndedNote } from './threadSnooze';
import { readTodoPoke } from './todoPoke';
import { isToolApprovalContent } from './toolApproval';
import { readTriggerWake } from './triggerWake';
import { parseWorkflowRunQuestion } from './workflowRunContent';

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

/** Durable controls on otherwise routine agent messages must stay at their source row. */
export const hasAgentMessageControls = (
  eventType: string,
  content: Record<string, unknown>,
  original: Record<string, unknown>,
  protectActions = true
): boolean =>
  (protectActions && (CHAT_UI_ACTION_KEY in content || RUN_ERROR_ACTION_KEY in content)) ||
  MINDROOM_SECRET_REQUEST_KEY in content ||
  isToolApprovalContent(eventType, content) ||
  !!readInteractiveQuestion(content, original) ||
  !!parseWorkflowRunQuestion(content);
