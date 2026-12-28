import { isRecord } from '../../lib/isRecord';

// Match prose tokens, not e-mail, Matrix IDs, usernames with suffixes or URL components.
export const ROOM_TOKEN =
  /(?<![^\s([{“‘])@(room|all|here)(?=$|[\s)\]}”’!?、。！？]|[.,;:](?=$|\s))/gu;

export const hasRoomMention = (content: Record<string, unknown>): boolean => {
  const mentions = content['m.mentions'];
  return isRecord(mentions) && mentions.room === true;
};
