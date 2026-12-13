import type { MatrixEvent, Room } from 'matrix-js-sdk';
import type { RelatedAttachmentContext } from '../../event-store/timeline/attachmentSendPresentation';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import type { CompactThreadRootData } from '../../event-store/threads/compactThreadRootData';
import { isDeletedThreadStandaloneRoot } from '../../event-store/threads/roomStandaloneRoots';
import {
  buildThreadRecordMap,
  type ThreadRecordBuildStats,
  type ThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import type { ThreadOverviewCachedMetadataController } from './threadOverviewCacheMetadata';
import type { ThreadScheduledStatus } from '../../event-store/threads/threadScheduledStatus';
import type { ThreadRecord } from '../../event-store/threads/types';

type ThreadResolutionLike = {
  isResolved: boolean;
  tags: Record<string, unknown> | null;
};

export type BuildThreadIndexRecordMapsOptions = {
  threadId: string | undefined;
  compactViewRequested: boolean;
  room: Room;
  visibleThreadRootData: CompactThreadRootData;
  compactThreadRootData: CompactThreadRootData;
  summaryMap: ReadonlyMap<string, ThreadSummaryInfo>;
  fallbackSummaryMap: ReadonlyMap<string, ThreadSummaryInfo>;
  fallbackReplyCountMap: ReadonlyMap<string, number>;
  cachedMetadata: Pick<ThreadOverviewCachedMetadataController, 'rows'>;
  fallbackParticipantMap: ReadonlyMap<string, string[]>;
  threadResolutionMap: ReadonlyMap<string, ThreadResolutionLike>;
  currentUserId: string | undefined;
  relatedAttachments?: RelatedAttachmentContext;
  retainedAttachmentReplies?: readonly MatrixEvent[];
  scheduledStatusMap: ReadonlyMap<string, ThreadScheduledStatus>;
  /** The maps of the build before, whose records are kept for the threads without a change. */
  previous?: ThreadIndexRecordMaps;
  changes: ThreadRecordChanges;
  stats?: ThreadRecordBuildStats;
};

export type ThreadIndexRecordMaps = {
  normalThreadRecordMap: Map<string, ThreadRecord>;
  compactThreadRecordMap: Map<string, ThreadRecord>;
};

export const buildThreadIndexRecordMaps = ({
  threadId,
  compactViewRequested,
  room,
  visibleThreadRootData,
  compactThreadRootData,
  summaryMap,
  fallbackSummaryMap,
  fallbackReplyCountMap,
  cachedMetadata,
  fallbackParticipantMap,
  threadResolutionMap,
  currentUserId,
  scheduledStatusMap,
  relatedAttachments,
  retainedAttachmentReplies,
  previous,
  changes,
  stats,
}: BuildThreadIndexRecordMapsOptions): ThreadIndexRecordMaps => {
  const emptyThreadRecordMap = new Map<string, ThreadRecord>();
  if (threadId) {
    return {
      normalThreadRecordMap: emptyThreadRecordMap,
      compactThreadRecordMap: emptyThreadRecordMap,
    };
  }

  const sharedRecordOptions = {
    room,
    summaryMap,
    fallbackSummaryMap,
    fallbackReplyCountMap,
    ignoreReplyFallback: (id: string) => isDeletedThreadStandaloneRoot(room, id),
    historyMap: cachedMetadata.rows,
    fallbackParticipantMap,
    threadResolutionMap,
    currentUserId,
    scheduledStatusMap,
    relatedAttachments,
    retainedAttachmentReplies,
    // The normal and Compact maps resolve receipt targets against the same synchronous snapshot.
    receiptLookup: { room, targets: new Map<string, MatrixEvent | null>(), stats },
  };

  const pass = Symbol('thread-index-pass');
  const normalThreadRecordMap = buildThreadRecordMap({
    ...sharedRecordOptions,
    threadRootIds: visibleThreadRootData.ids,
    threadRootEventMap: visibleThreadRootData.eventMap,
    absoluteIndexMap: visibleThreadRootData.indexMap,
    reuse: { previous: previous?.normalThreadRecordMap, changes, pass },
  });
  const compactThreadRecordMap = compactViewRequested
    ? buildThreadRecordMap({
        ...sharedRecordOptions,
        threadRootIds: compactThreadRootData.ids,
        threadRootEventMap: compactThreadRootData.eventMap,
        absoluteIndexMap: compactThreadRootData.indexMap,
        // Share records from `normalThreadRecordMap` only when they were freshly built in this
        // same synchronous `pass`, never older records kept from `previous`.
        reuse: {
          previous: previous?.compactThreadRecordMap,
          changes,
          beside: normalThreadRecordMap,
          pass,
        },
      })
    : normalThreadRecordMap;

  return {
    normalThreadRecordMap,
    compactThreadRecordMap,
  };
};
