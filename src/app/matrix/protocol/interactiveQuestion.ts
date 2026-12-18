import { EventEmitter } from 'events';
import { RelationType, type EventTimelineSet, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isTrustedMindroomAgent } from './agentTrustStore';
import { getEventReactions, getReadableContent } from '../room';
import { isRecord } from '../../lib/isRecord';
import { isEventId, isStrictMatrixUserId } from '../../lib/matrixIds';
import { isUnreadableYet } from '../decryptionWaits';
import { isSameSenderEditEvent } from '../editEvent';
import { isKnownRedactedEventId } from '../eventRevision';

import { INTERACTIVE_QUESTION_KEY } from './metadata';
/** The line MindRoom writes under a question's options in the reply's text. */
export const INTERACTIVE_INSTRUCTION_TEXT = 'React with an emoji or type the number to respond.';

/** One answer an agent offers: the reaction `key` that picks it (an emoji) and its label. */
export type QuestionOption = Readonly<{ key: string; label: string; value: string; selectionKey?: string }>;
export const INTERACTIVE_ANSWER_EVENT = 'io.mindroom.interactive_answer';
export type InteractiveQuestion = Readonly<{
  text: string;
  options: readonly QuestionOption[];
  recommendedKey?: string;
}>;

const NUMBER_KEY = /^\d+$/;
export const NO_KEYS: ReadonlySet<string> = new Set();

/** Accept only a complete, exact pairing of both existing maps. */
const readOptionOrder = (
  order: unknown,
  values: Record<string, unknown>,
  labels: Record<string, unknown>
): Map<string, string> | undefined => {
  if (
    !Array.isArray(order) ||
    !order.length ||
    Object.keys(values).length !== order.length * 2 ||
    Object.keys(labels).length !== order.length * 2
  )
    return undefined;
  const aliases = new Map<string, string>();
  for (const item of order as unknown[]) {
    if (typeof item !== 'string' || !item || NUMBER_KEY.test(item) || aliases.has(item))
      return undefined;
    const number = String(aliases.size + 1);
    if (
      ![item, number].every((key) => Object.hasOwn(values, key) && Object.hasOwn(labels, key)) ||
      typeof values[item] !== 'string' ||
      typeof labels[item] !== 'string' ||
      values[item] !== values[number] ||
      labels[item] !== labels[number]
    )
      return undefined;
    aliases.set(item, number);
  }
  return aliases;
};

/**
 * The question a message asks, from its shown content or else its original content. MindRoom
 * keys each option twice, by its emoji (the reaction that answers) and by its number (typed), both
 * to the same value and label; the numbers give the order the reply lists them in, since an
 * object's key order may not survive the homeserver. A valid order hint disambiguates identical
 * values and labels; without one, keep the historical matching and order.
 */
export const readInteractiveQuestion = (
  content: Record<string, unknown>,
  originalContent?: Record<string, unknown>
): InteractiveQuestion | undefined => {
  const payload = content[INTERACTIVE_QUESTION_KEY] ?? originalContent?.[INTERACTIVE_QUESTION_KEY];
  if (!isRecord(payload) || !isRecord(payload.options)) return undefined;
  const values = payload.options;
  const labels = isRecord(payload.option_labels) ? payload.option_labels : {};
  const text = typeof payload.question_text === 'string' ? payload.question_text : '';
  const emojiKeys = Object.keys(values).filter(
    (key) => !NUMBER_KEY.test(key) && typeof values[key] === 'string'
  );
  const numbers = Object.keys(values)
    .filter((key) => NUMBER_KEY.test(key))
    .sort((a, b) => Number(a) - Number(b));
  const ordered = readOptionOrder(payload.option_order, values, labels);
  const aliases = ordered ?? new Map<string, string>();
  if (!ordered)
    numbers.forEach((number) => {
      const key = emojiKeys.find(
        (candidate) =>
          !aliases.has(candidate) &&
          values[candidate] === values[number] &&
          labels[candidate] === labels[number]
      );
      if (key) aliases.set(key, number);
    });
  const keys = [...aliases.keys(), ...emojiKeys.filter((key) => !aliases.has(key))];
  const options = keys.map((key) => {
    const label = labels[key];
    const value = String(values[key]);
    const selectionKey = aliases.get(key);
    return {
      key,
      value,
      label: typeof label === 'string' && label ? label : value,
      ...(selectionKey !== undefined && { selectionKey }),
    };
  });
  if (options.length === 0 || !text) return undefined;
  // An edit can keep the original question visible without keeping its suggested action.
  const key = content[INTERACTIVE_QUESTION_KEY] == null ? undefined : payload.recommended_key;
  return typeof key === 'string' && keys.includes(key)
    ? { text, options, recommendedKey: key }
    : { text, options };
};

/** The message a question answers, when MindRoom names it. */
export const readInteractiveSourceEventId = (
  content: Record<string, unknown>,
  originalContent?: Record<string, unknown>
): string | undefined => {
  const payload = content[INTERACTIVE_QUESTION_KEY] ?? originalContent?.[INTERACTIVE_QUESTION_KEY];
  return isRecord(payload) && typeof payload.source_event_id === 'string'
    ? payload.source_event_id
    : undefined;
};

export type QuestionAnswer = { key: string; senderId: string };

/**
 * The answer a question has: the first option reaction from someone who is not a MindRoom agent
 * (the agent puts its options as reactions too), or undefined while none answered.
 */
export const readQuestionAnswer = (
  reactions: readonly MatrixEvent[],
  question: InteractiveQuestion,
  viewerId: string | undefined,
  room?: Room
): QuestionAnswer | undefined => {
  const keys = new Set(question.options.map((option) => option.key));
  const answer = reactions
    .filter((reaction) => {
      const senderId = reaction.getSender();
      return (
        !!senderId &&
        !reaction.isRedacted() &&
        keys.has(reaction.getRelation()?.key ?? '') &&
        !isTrustedMindroomAgent(senderId, viewerId, room ?? reaction.getRoomId?.())
      );
    })
    .sort((a, b) => a.getTs() - b.getTs())[0];
  const key = answer?.getRelation()?.key;
  const senderId = answer?.getSender();
  return key && senderId ? { key, senderId } : undefined;
};

export const getQuestionAnswerRelations = (
  timelineSet: Pick<EventTimelineSet, 'relations'>,
  eventId: string
) =>
  timelineSet.relations?.getChildEventsForEvent(
    eventId,
    RelationType.Reference,
    INTERACTIVE_ANSWER_EVENT
  );

// The SDK notifies the parent when it creates a collection, but may not hold a detached parent.
// Only mounted readers subscribe here. Answers still live solely in the room's SDK relations.
const firstAnswerListeners = new WeakMap<Room, EventEmitter>();

export const onFirstQuestionAnswer = (room: Room, eventId: string, refresh: () => void) => {
  const listeners = firstAnswerListeners.get(room) ?? new EventEmitter();
  firstAnswerListeners.set(room, listeners);
  listeners.on(eventId, refresh);
  return () => {
    listeners.off(eventId, refresh);
  };
};

export const aggregateQuestionAnswer = (room: Room, event: MatrixEvent, targetId: string) => {
  room.relations.aggregateChildEvent(event);
  firstAnswerListeners.get(room)?.emit(targetId);
};

type QuestionRevision = Readonly<{
  event: MatrixEvent;
  edit?: MatrixEvent;
  eventId: string;
  revisionId: string;
  senderId: string;
}>;

export type LiveQuestion = Readonly<{
  kind: 'live';
  prompt: InteractiveQuestion;
  revision: QuestionRevision;
}>;

export type QuestionSnapshot = Readonly<{
  kind: 'snapshot';
  prompt: InteractiveQuestion;
  /** A standalone search hit can show its choices without proving the original. */
  revision?: QuestionRevision;
}>;

export type DisplayedQuestion = LiveQuestion | QuestionSnapshot;

const questionRevision = (event: MatrixEvent, edit?: MatrixEvent): QuestionRevision | undefined => {
  const eventId = event.getId();
  const revisionId = (edit ?? event).getId();
  const senderId = event.getSender();
  return eventId && revisionId && senderId ? { event, edit, eventId, revisionId, senderId } : undefined;
};

/** Content and its exact revision must come from the same presentation, not a later edit lookup. */
export const readLiveQuestion = ({
  event,
  edit,
  content,
}: {
  event: MatrixEvent;
  edit?: MatrixEvent;
  content: Record<string, unknown>;
}): LiveQuestion | undefined => {
  const prompt = readInteractiveQuestion(content, event.getOriginalContent?.());
  const revision = prompt && questionRevision(event, edit);
  return prompt && revision ? { kind: 'live', prompt, revision } : undefined;
};

export const readQuestionSnapshot = (
  content: Record<string, unknown>,
  hit: MatrixEvent,
  displayed: MatrixEvent,
  original: MatrixEvent | undefined
): QuestionSnapshot | undefined => {
  const prompt = readInteractiveQuestion(content, (original ?? hit).getOriginalContent());
  return prompt && {
    kind: 'snapshot',
    prompt,
    revision: original && questionRevision(original, original === displayed ? undefined : displayed),
  };
};

/** An agent's confirmed choice for the revision actually shown outranks any option reaction. */
export const readRoomQuestionAnswer = (
  room: Room | undefined,
  { prompt, revision }: DisplayedQuestion,
  viewerId: string | undefined,
  timelineSet: Pick<EventTimelineSet, 'relations'> | undefined = room?.getUnfilteredTimelineSet()
): QuestionAnswer | undefined => {
  if (!revision || !timelineSet) return undefined;
  const { event, edit, eventId, revisionId, senderId } = revision;
  const shown = edit ?? event;
  if (
    event.getId() !== eventId ||
    shown.getId() !== revisionId ||
    event.getSender() !== senderId ||
    event.isRedacted() ||
    edit?.isRedacted() ||
    (room &&
      (isKnownRedactedEventId(room, eventId) ||
        (edit && isKnownRedactedEventId(room, revisionId))))
  )
    return undefined;
  if (
    isEventId(eventId) &&
    isEventId(revisionId) &&
    !shown.status &&
    !isUnreadableYet(shown) &&
    (!edit || isSameSenderEditEvent(event, edit)) &&
    !isUnreadableYet(event) &&
    isTrustedMindroomAgent(senderId, viewerId, room ?? event.getRoomId())
  ) {
    for (const candidate of getQuestionAnswerRelations(timelineSet, eventId)?.getRelations() ??
      []) {
      const id = candidate.getId();
      const relation = candidate.getRelation();
      if (
        candidate.getType() !== INTERACTIVE_ANSWER_EVENT ||
        !isEventId(id) ||
        candidate.status ||
        candidate.isState() ||
        candidate.isRedacted() ||
        isUnreadableYet(candidate) ||
        candidate.getRoomId() !== event.getRoomId() ||
        candidate.getSender() !== senderId ||
        relation?.rel_type !== RelationType.Reference ||
        relation.event_id !== eventId ||
        (room && isKnownRedactedEventId(room, id))
      )
        continue;
      const content = candidate.getOriginalContent();
      const answerer: unknown = content.answerer_user_id;
      const selection: unknown = content.selection_key;
      if (
        content.version !== 1 ||
        content.revision_event_id !== revisionId ||
        content['io.mindroom.suppress_push'] !== true ||
        typeof selection !== 'string' ||
        !NUMBER_KEY.test(selection) ||
        typeof answerer !== 'string' ||
        !isStrictMatrixUserId(answerer) ||
        isTrustedMindroomAgent(answerer, viewerId, room ?? event.getRoomId())
      )
        continue;
      const option = prompt.options.find(({ selectionKey }) => selectionKey === selection);
      if (option) return { key: option.key, senderId: answerer };
    }
  }
  return readQuestionAnswer(
    getEventReactions(timelineSet, eventId)?.getRelations() ?? [],
    prompt,
    viewerId,
    room
  );
};

/**
 * The reaction keys of the options of a MindRoom agent's question, read as the core renderer
 * reads it for its question card; empty for any other message.
 */
export const questionOptionReactionKeys = (
  targetEvent: MatrixEvent | undefined,
  viewerId: string | undefined
): ReadonlySet<string> => {
  if (
    !targetEvent ||
    !isTrustedMindroomAgent(targetEvent.getSender(), viewerId, targetEvent.getRoomId?.())
  ) {
    return NO_KEYS;
  }
  const question = readInteractiveQuestion(
    getReadableContent(targetEvent),
    targetEvent.getOriginalContent()
  );
  return question ? new Set(question.options.map((option) => option.key)) : NO_KEYS;
};
