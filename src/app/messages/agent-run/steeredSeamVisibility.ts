import {
  getAiRunInfo,
  hasSuccessfulStreamStatus,
  isAiRunStreaming,
  isFinishedAgentReply,
} from '../../matrix/protocol/aiRun';

type RunFeedbackOptions = {
  fromMindroomAgent?: boolean;
  content: Record<string, unknown>;
  disableRunErrorUi?: boolean;
  highlightRegex?: RegExp;
};

export const canShowRunFeedback = (options: RunFeedbackOptions) =>
  !!options.fromMindroomAgent && !options.disableRunErrorUi && options.highlightRegex === undefined;

export const shouldShowSteeredSeam = (
  options: RunFeedbackOptions,
  bodyContent: Record<string, unknown>
): boolean => {
  const { content } = options;
  // An older sidecar or borrowed run cannot override the current revision.
  if (
    !canShowRunFeedback(options) ||
    !hasSuccessfulStreamStatus(content) ||
    isAiRunStreaming(content)
  ) {
    return false;
  }
  const outerRun = getAiRunInfo(content);
  const bodyRun = bodyContent === content ? outerRun : getAiRunInfo(bodyContent);
  const aiRun = bodyRun ?? outerRun;
  return (
    aiRun?.endedFor === 'steer' &&
    !aiRun.error &&
    !outerRun?.error &&
    (outerRun?.status === undefined || isFinishedAgentReply(content)) &&
    isFinishedAgentReply(bodyRun ? bodyContent : content)
  );
};
