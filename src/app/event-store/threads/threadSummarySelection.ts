import {
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';

export const isRedactedSummary = (
  info: ThreadSummaryInfo | undefined,
  redactedEventIds: ReadonlySet<string>
): boolean =>
  !!info &&
  ((!!info.eventId && redactedEventIds.has(info.eventId)) ||
    (!!info.replacingEventId && redactedEventIds.has(info.replacingEventId)));

/** Filter the whole candidate list before ranking, including edits of surviving notices. */
export const retainedThreadSummaries = (
  removed: readonly string[] | undefined,
  ...infos: Array<ThreadSummaryInfo | undefined>
) => {
  if (!removed?.length) return infos;
  const ids = new Set(removed);
  return infos.filter((info) => !isRedactedSummary(info, ids));
};

export const areThreadSummaryValuesEqual = (
  left: ThreadSummaryInfo | undefined,
  right: ThreadSummaryInfo
): boolean =>
  left !== undefined &&
  left.summaryText === right.summaryText &&
  left.generatedTs === right.generatedTs &&
  left.eventTs === right.eventTs &&
  left.eventId === right.eventId &&
  left.replacingEventId === right.replacingEventId &&
  left.messageCount === right.messageCount &&
  left.isManual === right.isManual;

export const selectThreadSummaryUpdate = (
  cachedInfo: ThreadSummaryInfo | undefined,
  ...loadedInfos: Array<ThreadSummaryInfo | undefined>
): ThreadSummaryInfo | undefined => {
  const preferred = pickLatestThreadSummaryInfo(cachedInfo, ...loadedInfos);
  if (!preferred?.summaryText) return undefined;
  return areThreadSummaryValuesEqual(cachedInfo, preferred) ? undefined : preferred;
};

export const buildPreferredThreadSummaryMap = (
  cachedSummaryMap: Map<string, ThreadSummaryInfo>,
  loadedSummaryMap: Map<string, ThreadSummaryInfo>,
  incomingCandidates?: ReadonlyMap<string, Array<ThreadSummaryInfo | undefined>>
): Map<string, ThreadSummaryInfo> => {
  const merged = new Map<string, ThreadSummaryInfo>();
  const threadRootIds = new Set([
    ...cachedSummaryMap.keys(),
    ...loadedSummaryMap.keys(),
    ...(incomingCandidates?.keys() ?? []),
  ]);

  threadRootIds.forEach((threadRootId) => {
    const info = pickLatestThreadSummaryInfo(
      cachedSummaryMap.get(threadRootId),
      loadedSummaryMap.get(threadRootId),
      ...(incomingCandidates?.get(threadRootId) ?? [])
    );
    if (info?.summaryText) merged.set(threadRootId, info);
  });

  return merged;
};
