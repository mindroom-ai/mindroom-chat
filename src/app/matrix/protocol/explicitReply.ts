import { isRecord } from '../../lib/isRecord';

const eventId = (value: unknown) =>
  isRecord(value) && typeof value.event_id === 'string' && value.event_id
    ? value.event_id
    : undefined;

/** Standard and MindRoom unquoted links must agree; fallbacks do not explicitly answer a row. */
export const readExplicitReplyEventId = (relation: unknown): string | undefined => {
  if (
    !isRecord(relation) ||
    (relation.is_falling_back !== undefined && relation.is_falling_back !== false)
  )
    return undefined;
  const quoted = eventId(relation['m.in_reply_to']);
  const unquoted = eventId(relation['io.mindroom.in_reply_to']);
  return quoted && unquoted && quoted !== unquoted ? undefined : (quoted ?? unquoted);
};
