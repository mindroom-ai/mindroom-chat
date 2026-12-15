import type { Room } from 'matrix-js-sdk';
import { isEmojiRoom, isSpace } from '../../matrix/room';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { readIndexedThreadWorkflow } from '../cross-room/indexedThreadWorkflow';
import type { ThreadSignals } from '../cross-room/threadSignals';
import {
  threadQuietActivityTs,
  type ThreadWorkflowBucket,
} from '../../event-store/threads/threadWorkflow';
import { isInSpace } from '../../matrix/state/spaceAncestors';

/** Room eligibility for Live and for new personal sidebar pins, regardless of workflow status. */
export const isLiveThreadRoom = (room: Room | null, directRoomIds: ReadonlySet<string>): boolean =>
  !!room && !directRoomIds.has(room.roomId) && !isSpace(room) && !isEmojiRoom(room);

export const isLiveThreadBucket = (bucket: ThreadWorkflowBucket | 'quiet'): boolean =>
  bucket === 'needsYou' || bucket === 'working';

export const matchesSidebarThreadInvolvement = (
  entry: Pick<CrossRoomThreadIndexEntry, 'key' | 'isForUser'>,
  involvedOnly: boolean,
  pinnedKeys: ReadonlySet<string>
): boolean => !involvedOnly || entry.isForUser || pinnedKeys.has(entry.key);

export type LiveThreadWorkflowRow = {
  entry: CrossRoomThreadIndexEntry;
  section: 'idle' | 'working';
  sortTs: number;
};

/** One workflow decision per visible thread; scope and count before any display limits. */
export function partitionLiveThreadWorkflow(
  entries: readonly CrossRoomThreadIndexEntry[],
  parents: ReadonlyMap<string, ReadonlySet<string>>,
  spaceId: string | undefined,
  pinnedKeys: ReadonlySet<string>,
  now: number,
  signalsOf: (entry: CrossRoomThreadIndexEntry) => ThreadSignals | undefined
) {
  const scoped: LiveThreadWorkflowRow[] = [];
  const outsideNeedsYou: CrossRoomThreadIndexEntry[] = [];
  const inSpaceByRoom = new Map<string, boolean>();
  for (const rawEntry of entries) {
    const { entry, bucket, quietInput } = readIndexedThreadWorkflow(
      rawEntry,
      now,
      pinnedKeys.has(rawEntry.key),
      signalsOf
    );
    if (!isLiveThreadBucket(bucket)) continue;
    let inSpace = inSpaceByRoom.get(entry.roomId);
    if (inSpace === undefined) {
      inSpace = spaceId === undefined || isInSpace(parents, entry.roomId, spaceId);
      inSpaceByRoom.set(entry.roomId, inSpace);
    }
    if (!inSpace) {
      if (bucket === 'needsYou') outsideNeedsYou.push(entry);
    } else if (bucket === 'working') {
      scoped.push({
        entry,
        section: 'working',
        sortTs: entry.rootTs ?? entry.threadRecord.eventBounds?.oldestTs ?? entry.lastActivityTs,
      });
    } else {
      scoped.push({
        entry,
        section: 'idle',
        sortTs: quietInput
          ? threadQuietActivityTs({
              ...quietInput,
              outcomeTs: quietInput.signals?.outcome?.ts,
              newsTs: quietInput.signals?.newsTs,
              now,
            })
          : entry.lastActivityTs,
      });
    }
  }
  return { scoped, outsideNeedsYou };
}
