import type { ThreadRecord } from './types';

export const getThreadRecordActivityTs = (record: ThreadRecord): number | undefined =>
  record.status.lastActivityTs ?? record.eventBounds?.oldestTs;

export const compareThreadRecordsByLastReply = (
  a: ThreadRecord,
  b: ThreadRecord,
  direction: 'asc' | 'desc' = 'desc'
): number => {
  const aTs = getThreadRecordActivityTs(a) ?? 0;
  const bTs = getThreadRecordActivityTs(b) ?? 0;
  const diff = direction === 'asc' ? aTs - bTs : bTs - aTs;
  return diff !== 0 ? diff : a.absoluteIndex - b.absoluteIndex;
};
