import { isAiRunStreaming, readReplyPhase } from './aiRun';
import { readCompactionNotice } from './compactions';
import { getLongTextSource } from './longText';
import { parseSecretRequestContent } from './secretRequest';
import { readSkillReviewNotice } from './skillReview';
import { readSnoozeEndedNote } from './threadSnooze';
import { isProgressPlaceholderBody } from './thinkingPlaceholder';
import { readTodoPoke } from './todoPoke';
import { isTranscribingPlaceholder } from './transcribingPlaceholder';
import { readTriggerHealth } from './triggerHealth';
import { readTriggerWake } from './triggerWake';
import { parseWorkflowRunCard, parseWorkflowRunQuestion } from './workflowRunContent';

const readWakeNotice = (content: Record<string, unknown>) => {
  const wake = readTriggerWake(content);
  if (wake) return { kind: 'trigger-wake' as const, wake };
  const poke = readTodoPoke(content);
  return poke ? { kind: 'todo-poke' as const, poke } : null;
};

export type AgentWakeNotice = NonNullable<ReturnType<typeof readWakeNotice>>;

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

/** Card identity and precedence, shared with the native renderer after sender trust is checked. */
export const readAgentCard = (content: Record<string, unknown>) => {
  const run = parseWorkflowRunCard(content);
  if (run) return { kind: 'workflow-run' as const, run };
  const question = parseWorkflowRunQuestion(content);
  if (question) return { kind: 'workflow-question' as const, question };
  const request = parseSecretRequestContent(content);
  return request ? { kind: 'secret-request' as const, request } : null;
};

/** Trusted ancillary messages are not conversation turns, even when rendered standalone. */
export const isAncillaryAgentMessage = (content: Record<string, unknown>, originTs: number) => {
  if (readAgentNotice(content, originTs) || readResolvedAgentNotice(content)) return true;
  const card = readAgentCard(content);
  // A workflow question asks a participant directly; it is an independent message.
  if (card) return card.kind !== 'workflow-question';

  const { msgtype } = content;
  if (msgtype === 'm.text' && isTranscribingPlaceholder(content)) return true;
  if (msgtype !== 'm.text' && msgtype !== 'm.notice') return false;
  const phase = readReplyPhase(content);
  return (
    (phase === 'live' || phase === 'paused' || isAiRunStreaming(content)) &&
    isProgressPlaceholderBody(content)
  );
};
