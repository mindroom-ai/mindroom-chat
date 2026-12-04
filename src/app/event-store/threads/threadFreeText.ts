import { getMxIdLocalPart } from '../../matrix/matrix';
import { collectThreadPeopleIds, getThreadRecordPeopleIds } from './threadPeopleFilter';
import type { ThreadRecord } from './types';

/** Splits canonical free text. The calling filter model has already removed DSL tokens. */
export const threadFreeTextTerms = (text: string | undefined): string[] =>
  (text ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);

export const matchesAnyThreadFreeTextTerm = (value: string, terms: readonly string[]): boolean => {
  const text = value.toLowerCase();
  return terms.some((term) => text.includes(term));
};

export const threadPersonSearchNames = (userId: string, ...names: (string | undefined)[]) => {
  const suffix = ` (${userId})`;
  return [getMxIdLocalPart(userId), ...names]
    .map((name) => (name?.endsWith(suffix) ? name.slice(0, -suffix.length) : name))
    .filter((name): name is string => !!name && name.trim() !== userId);
};

export const threadRecordSearchNames = (
  record: ThreadRecord,
  displayName?: (id: string) => string | undefined,
  rootSender?: string
): string[] => {
  const { lastSenderId, lastSenderDisplayName } = record.presentation;
  return collectThreadPeopleIds(rootSender, getThreadRecordPeopleIds(record)).flatMap((id) =>
    threadPersonSearchNames(
      id,
      displayName?.(id),
      id === lastSenderId ? lastSenderDisplayName : undefined
    )
  );
};

export const threadRecordSearchText = ({ presentation, status }: ThreadRecord): string =>
  [
    presentation.summaryText,
    presentation.primarySummaryText,
    presentation.recentThreadSummaryText,
    presentation.rootPreviewText,
    presentation.latestReplyPreviewText,
    ...status.tags,
  ]
    .filter(Boolean)
    .join(' ');
