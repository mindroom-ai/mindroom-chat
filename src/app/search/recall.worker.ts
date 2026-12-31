import { KeywordSnapshot } from '../event-store/cache/keywordSnapshot';
import type {
  KeywordEntry,
  KeywordRoom,
  KeywordSourceWrite,
} from '../event-store/cache/keywordEntries';
import {
  prepareRecallText,
  RecallIndex,
  rankRecallVectors,
  type RecallRank,
  type RecallWordRank,
  type RecallPut,
  type RecallQuery,
  type RecallVectorPart,
} from './recallIndex';
import { searchRecallPostings } from './recallPostings';
import { splitRecallText } from './recallText';

export type RecallWorkInput =
  | {
      action: 'update';
      removes: string[];
      puts: RecallPut[];
      budget?: number;
      mask?: string[];
      unmask?: string[];
    }
  | { action: 'storage'; name?: string; gate?: string }
  | { action: 'room'; roomId: string; epoch?: string }
  | {
      action: 'commit';
      basis: KeywordRoom;
      entries: { entry: KeywordEntry; proof: Map<string, string> }[];
      cursor?: string | null;
      dirty: string[];
      sources: KeywordSourceWrite[];
      removeKeys: string[];
      maxDelta?: number;
    }
  | { action: 'search'; query: RecallQuery; titlesOnly: boolean }
  | {
      action: 'score';
      query: Float32Array;
      block: RecallVectorPart[];
      previous: (RecallRank & { score: number })[];
    };
export type RecallWork = RecallWorkInput & { id: number };
export type RecallWorkResult = {
  id: number;
  admitted?: string[];
  evicted?: string[];
  ranks?: RecallWordRank[];
  scores?: (RecallRank & { score: number })[];
  state?: KeywordRoom;
  parked?: boolean;
  unavailable?: boolean;
};

export function createRecallWorkHandler() {
  const memory = new RecallIndex();
  const rooms = new Map<string, string>();
  const shadows = new Set<string>();
  let snapshot: KeywordSnapshot | undefined;
  let disconnected = false;
  const close = () => {
    snapshot?.close();
    snapshot = undefined;
    rooms.clear();
  };
  const run = async (work: RecallWorkInput): Promise<Omit<RecallWorkResult, 'id'>> => {
    switch (work.action) {
      case 'storage': {
        close();
        disconnected = false;
        if (!work.name || !work.gate) return {};
        snapshot = await KeywordSnapshot.open(work.name, work.gate, () => {
          disconnected = true;
          close();
        });
        return snapshot ? {} : { unavailable: true };
      }
      case 'room':
        if (work.epoch) rooms.set(work.roomId, work.epoch);
        else rooms.delete(work.roomId);
        return {};
      case 'update':
        work.removes.forEach((key) => memory.remove(key));
        work.mask?.forEach((key) => shadows.add(key));
        work.unmask?.forEach((key) => shadows.delete(key));
        return memory.update(work.puts, work.budget);
      case 'commit': {
        if (!snapshot || disconnected) return { unavailable: true };
        const puts = work.entries.map(({ entry, proof }) => ({
          ...prepareRecallText({
            key: entry.key,
            text: entry.text,
            ts: entry.timestamp,
            starts: splitRecallText(entry.text).map(({ start }) => start),
          }),
          entry,
          proof,
        }));
        return (
          (await snapshot.commit(
            work.basis,
            work.dirty,
            puts,
            work.cursor,
            work.sources,
            work.removeKeys,
            work.maxDelta
          )) ?? {}
        );
      }
      case 'search':
        if (snapshot) {
          try {
            return {
              ranks: await searchRecallPostings(
                snapshot,
                rooms,
                memory,
                shadows,
                work.query,
                work.titlesOnly
              ),
            };
          } catch {
            disconnected = true;
            close();
            return { ranks: memory.search(work.query, work.titlesOnly), unavailable: true };
          }
        }
        return { ranks: memory.search(work.query, work.titlesOnly), unavailable: disconnected };
      case 'score':
        return { scores: rankRecallVectors(work.query, work.block, work.previous) };
    }
  };
  return { close, run };
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  const worker = createRecallWorkHandler();
  let serial = Promise.resolve();
  self.onmessage = ({ data }: MessageEvent<RecallWork>) => {
    serial = serial.then(async () => {
      const result = await worker.run(data).catch(() => ({ unavailable: true as const }));
      self.postMessage({ id: data.id, ...result } satisfies RecallWorkResult);
    });
  };
}
