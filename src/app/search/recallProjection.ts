import type { KeywordSource } from '../event-store/cache/keywordEntries';
import { RelationType, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  isThreadSummaryContent,
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../matrix/protocol/threadSummary';
import {
  projectRecallMessage,
  projectRecallTitle,
  recallThreadRootId,
  type RecallDocument,
  type RecallSidecarReader,
} from './recallSources';

// Leave about half of a 60 Hz frame for input and rendering.
const SLICE_MS = 8;

function yieldProjection() {
  const { scheduler } = globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  };
  if (typeof scheduler?.yield === 'function') return scheduler.yield();
  // WebKit can stop delivering wakeups even on newly created MessagePorts.
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

export const editTarget = (event: MatrixEvent) => {
  const relation = event.getRelation();
  return relation?.rel_type === RelationType.Replace ? relation.event_id : undefined;
};
export const addTo = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => {
  const values = map.get(key) ?? new Set();
  values.add(value);
  map.set(key, values);
};

export const createRecallProjection = () => ({
  edits: new Map<string, Set<string>>(),
  editOwners: new Map<string, string>(),
  notices: new Map<string, Set<string>>(),
  noticeRoots: new Map<string, string>(),
});

/** A page can contain edits, title notices or replies whose originals arrive independently. */
export async function projectRecallBatch(
  projection: ReturnType<typeof createRecallProjection>,
  room: Room,
  ids: string[],
  events: Map<string, MatrixEvent>,
  winners: ReadonlyMap<string, ThreadSummaryInfo>,
  ignored: Set<string>,
  mx: MatrixClient | undefined,
  load: (ids: string[]) => Promise<Map<string, MatrixEvent>>,
  current: () => boolean,
  readSidecar?: RecallSidecarReader,
  bundledEdits?: ReadonlyMap<string, MatrixEvent>,
  readRelations?: (ids: string[]) => Promise<KeywordSource[]>,
  committed = false,
  loadWinners?: (ids: string[]) => Promise<ReadonlyMap<string, ThreadSummaryInfo>>
) {
  const dirty = new Set(ids);
  for (const id of ids) {
    const event = events.get(id);
    const previousOwner = projection.editOwners.get(id);
    if (previousOwner) dirty.add(previousOwner);
    const owner = event && editTarget(event);
    if (owner) {
      projection.editOwners.set(id, owner);
      addTo(projection.edits, owner, id);
      dirty.add(owner);
    } else if (previousOwner) {
      projection.editOwners.delete(id);
      projection.edits.get(previousOwner)?.delete(id);
    }
    const noticeRoot = projection.noticeRoots.get(owner ?? previousOwner ?? id);
    if (noticeRoot) dirty.add(noticeRoot);
  }
  const collect = async (needed: Iterable<string>) => {
    const unread = [...new Set(needed)].filter((id) => !events.has(id) && !ids.includes(id));
    if (unread.length) (await load(unread)).forEach((event, id) => events.set(id, event));
  };
  await collect(dirty);
  // An edit or title can be the only new row. Resolve its owning root first.
  for (const id of dirty) {
    const event = events.get(id);
    const root = recallThreadRootId(event);
    if (root && root !== id && event && isThreadSummaryContent(event.getOriginalContent())) {
      addTo(projection.notices, root, id);
      projection.noticeRoots.set(id, root);
      dirty.add(root);
    }
  }
  const seedRelations = async (owners: string[]) => {
    const linked = await readRelations?.(owners);
    for (const { id, owner, relation } of linked ?? []) {
      if (!owner) continue;
      if (relation === 'notice') addTo(projection.notices, owner, id);
      else if (relation === 'edit') addTo(projection.edits, owner, id);
    }
  };
  if (readRelations) await seedRelations([...dirty]);
  if (loadWinners) winners = await loadWinners([...dirty]);
  const noticesFor = (id: string) => {
    const known = new Set(projection.notices.get(id));
    const winner = winners.get(id)?.eventId;
    if (winner) known.add(winner);
    return known;
  };
  if (readRelations)
    await seedRelations([...new Set([...dirty].flatMap((id) => [...noticesFor(id)]))]);
  const needed = [...dirty].flatMap((id) => {
    const notices = [...noticesFor(id)];
    const winnerEdit = winners.get(id)?.replacingEventId;
    return [
      id,
      ...(winnerEdit ? [winnerEdit] : []),
      ...notices,
      ...[id, ...notices].flatMap((target) => [...(projection.edits.get(target) ?? [])]),
    ];
  });
  await collect(needed);
  bundledEdits?.forEach((edit, owner) => {
    const id = edit.getId();
    if (id) projection.editOwners.set(id, owner);
  });
  if (!current()) return { dirty };
  const candidates: RecallDocument[] = [];
  const editsFor = (id: string) => {
    const standalone = [...(projection.edits.get(id) ?? [])].flatMap((editId) => {
      const edit = events.get(editId);
      return edit && editTarget(edit) === id ? [edit] : [];
    });
    const bundled = bundledEdits?.get(id);
    return bundled ? [...standalone, bundled] : standalone;
  };
  let sliceStarted: number | undefined;
  for (const id of dirty) {
    // Budget yields happen only between complete IDs, never before the first or after the last.
    const now = performance.now();
    if (sliceStarted === undefined) sliceStarted = now;
    else if (now - sliceStarted >= SLICE_MS) {
      // eslint-disable-next-line no-await-in-loop
      await yieldProjection();
      if (!current()) return { dirty };
      sliceStarted = performance.now();
    }
    const event = events.get(id);
    const message =
      event && projectRecallMessage(room, event, editsFor(id), ignored, mx, readSidecar, committed);
    // A page can contain many large downloaded sidecars. Read them one at a time.
    // eslint-disable-next-line no-await-in-loop
    const document = message instanceof Promise ? await message : message;
    if (document) candidates.push(document);
    if (!event) continue;
    const titles = [...noticesFor(id)].flatMap((noticeId) => {
      const notice = events.get(noticeId);
      if (!notice || recallThreadRootId(notice) !== id) return [];
      const winnerEdit = winners.get(id)?.replacingEventId;
      const edits = editsFor(noticeId);
      if (winnerEdit && events.has(winnerEdit)) edits.push(events.get(winnerEdit)!);
      const title = projectRecallTitle(room, event, notice, edits, ignored, mx, committed);
      return title ? [title] : [];
    });
    // The title owner can know about a revision whose notice is not downloaded. A cache
    // hit must never substitute older text when it cannot verify that winning revision.
    const authoritative = winners.get(id);
    const winner = pickLatestThreadSummaryInfo(...titles.map(({ info }) => info), authoritative);
    const title = titles.find(
      ({ info }) =>
        info === winner ||
        (info.eventId === winner?.eventId &&
          info.replacingEventId === winner?.replacingEventId &&
          info.summaryText === winner?.summaryText)
    );
    if (title) candidates.push(title.document);
  }
  return { dirty, candidates };
}
