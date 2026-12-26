import {
  RecallIndex,
  rankRecallVectors,
  type RecallRank,
  type RecallWordRank,
  type RecallIndexPart,
  type RecallVectorPart,
} from './recallIndex';

export type RecallWorkInput =
  | {
      action: 'update';
      removes: string[];
      puts: { key: string; parts: RecallIndexPart[]; ts: number }[];
      budget?: number;
    }
  | { action: 'search'; query: string; titlesOnly: boolean }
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
};

const index = new RecallIndex();
self.onmessage = ({ data }: MessageEvent<RecallWork>) => {
  let result: RecallWorkResult;
  if (data.action === 'update') {
    data.removes.forEach((key) => index.remove(key));
    result = { id: data.id, ...index.update(data.puts, data.budget) };
  } else if (data.action === 'score') {
    result = { id: data.id, scores: rankRecallVectors(data.query, data.block, data.previous) };
  } else {
    result = { id: data.id, ranks: index.search(data.query, data.titlesOnly) };
  }
  self.postMessage(result);
};
