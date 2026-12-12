import {
  M_MESSAGE,
  M_POLL_END,
  M_POLL_KIND_DISCLOSED,
  M_POLL_KIND_UNDISCLOSED,
  M_POLL_RESPONSE,
  M_POLL_START,
  M_TEXT,
  RelationType,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import type { ParsedPollStart, PollDraft, PollDraftValidation } from './pollTypes';

export const POLL_START_EVENT_TYPES = [M_POLL_START.name, M_POLL_START.altName] as const;
export const POLL_RESPONSE_EVENT_TYPES = [M_POLL_RESPONSE.name, M_POLL_RESPONSE.altName] as const;
export const POLL_END_EVENT_TYPES = [M_POLL_END.name, M_POLL_END.altName] as const;
export const POLL_RELATION_EVENT_TYPES = [...POLL_RESPONSE_EVENT_TYPES, ...POLL_END_EVENT_TYPES];

export const isPollStartEventType = (
  type: string | undefined
): type is (typeof POLL_START_EVENT_TYPES)[number] =>
  typeof type === 'string' && M_POLL_START.matches(type);
export const isPollResponseEventType = (type: string) => M_POLL_RESPONSE.matches(type);
export const isPollEndEventType = (type: string) => M_POLL_END.matches(type);
export const isPollRelationEventType = (type: string) =>
  isPollResponseEventType(type) || isPollEndEventType(type);

export const MIN_POLL_ANSWERS = 2;
export const MAX_POLL_ANSWERS = 10;

const readText = (content: unknown): string | undefined => {
  if (!isRecord(content)) return undefined;
  const text = M_TEXT.findIn(content);
  if (typeof text === 'string' && text.trim()) return text.trim();
  const messages: unknown = M_MESSAGE.findIn(content);
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    if (
      isRecord(message) &&
      (message.mimetype === undefined || message.mimetype === 'text/plain') &&
      typeof message.body === 'string' &&
      message.body.trim()
    ) {
      return message.body.trim();
    }
  }
  return undefined;
};

export const readPollQuestionText = (content: unknown): string | undefined => {
  const start: unknown = isRecord(content) ? M_POLL_START.findIn(content) : undefined;
  return isRecord(start) ? readText(start.question) : undefined;
};

export const parsePollStartContent = (content: unknown): ParsedPollStart | undefined => {
  const start: unknown = isRecord(content) ? M_POLL_START.findIn(content) : undefined;
  if (!isRecord(start) || !Array.isArray(start.answers) || !start.answers.length) return undefined;
  const question = readText(start.question);
  if (!question) return undefined;
  const answers = [];
  const ids = new Set<string>();
  // Accept the SDK's incoming limit, even though Chat's editor offers at most ten options.
  for (const answer of start.answers.slice(0, 20)) {
    const text = readText(answer);
    if (
      !isRecord(answer) ||
      typeof answer.id !== 'string' ||
      !answer.id ||
      !text ||
      ids.has(answer.id)
    ) {
      return undefined;
    }
    ids.add(answer.id);
    answers.push({ id: answer.id, text });
  }
  const max = start.max_selections;
  return {
    question,
    answers,
    maxSelections:
      typeof max === 'number' && Number.isSafeInteger(max) && max > 0
        ? Math.min(max, answers.length)
        : 1,
    kind:
      typeof start.kind === 'string' && M_POLL_KIND_DISCLOSED.matches(start.kind)
        ? 'disclosed'
        : 'undisclosed',
  };
};

/** Undefined is spoiled; an explicit empty array is a valid retraction. */
export const parsePollResponseContent = (content: unknown): string[] | undefined => {
  const response: unknown = isRecord(content) ? M_POLL_RESPONSE.findIn(content) : undefined;
  if (!isRecord(response) || !Array.isArray(response.answers)) return undefined;
  return response.answers.every((answer): answer is string => typeof answer === 'string')
    ? response.answers
    : undefined;
};

export const newPollAnswerId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');

// Send the SDK's preferred unstable MSC3381 types for Matrix client interoperability.
// Write both text shorthands plus body on the top level for readers using legacy fallback.
const textFields = (text: string) => ({ [M_TEXT.name]: text, [M_TEXT.altName]: text });
const fallback = (body: string) => ({ body, ...textFields(body) });

export const buildPollStartContent = (
  draft: PollDraft,
  eventType: (typeof POLL_START_EVENT_TYPES)[number] = M_POLL_START.name
) => {
  const question = draft.question.trim();
  const answers = draft.answers.map(({ id, text }) => ({ id, text: text.trim() }));
  const kind = draft.kind === 'disclosed' ? M_POLL_KIND_DISCLOSED : M_POLL_KIND_UNDISCLOSED;
  return {
    ...fallback([question, ...answers.map(({ text }, i) => `${i + 1}. ${text}`)].join('\n')),
    [eventType]: {
      question: textFields(question),
      answers: answers.map(({ id, text }) => ({ id, ...textFields(text) })),
      kind: eventType === M_POLL_START.name ? kind.name : kind.altName,
      max_selections: draft.maxSelections,
    },
  };
};

export const buildPollEditContent = (
  eventType: (typeof POLL_START_EVENT_TYPES)[number],
  pollId: string,
  draft: PollDraft
) => {
  const next = buildPollStartContent(draft, eventType);
  return {
    ...next,
    ...fallback(`* ${next.body}`),
    'm.new_content': next,
    'm.relates_to': { rel_type: RelationType.Replace, event_id: pollId },
  };
};

export const validatePollDraft = (
  draft: PollDraft,
  mode: 'create' | 'edit' = 'create'
): PollDraftValidation | undefined => {
  if (!draft.question.trim()) return 'question';
  const { answers, maxSelections } = draft;
  if (answers.length < MIN_POLL_ANSWERS || answers.length > MAX_POLL_ANSWERS) return 'answerCount';
  const text = answers.map((answer) => answer.text.trim().toLowerCase());
  if (text.some((value) => !value)) return 'answerText';
  if (
    new Set(text).size !== answers.length ||
    new Set(answers.map(({ id }) => id)).size !== answers.length ||
    answers.some(({ id }) => !id)
  )
    return 'duplicateAnswers';
  if (!Number.isInteger(maxSelections) || maxSelections < 1 || maxSelections > answers.length) {
    return 'maxSelections';
  }
  const content =
    mode === 'edit'
      ? buildPollEditContent(M_POLL_START.name, '$edit', draft)
      : buildPollStartContent(draft);
  if (contentBytes(content) > MAX_EVENT_CONTENT_BYTES) return 'size';
  return undefined;
};

const reference = (event_id: string) => ({ rel_type: RelationType.Reference, event_id });

export const buildPollResponseContent = (pollId: string, answerIds: string[]) => ({
  // PollResponseEvent.from([], ...) would serialize without the answers field.
  [M_POLL_RESPONSE.name]: { answers: answerIds },
  'm.relates_to': reference(pollId),
});

export const buildPollEndContent = (pollId: string, closingMessage = 'Poll closed.') => ({
  ...fallback(closingMessage),
  [M_POLL_END.name]: {},
  'm.relates_to': reference(pollId),
});
