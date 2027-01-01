import type { ReplacementRevision } from '../../matrix/rawEventRevision';

export type KeywordEntry = {
  key: string;
  kind: 'message' | 'title';
  roomId: string;
  eventId: string;
  threadRootId?: string;
  sender: string;
  timestamp: number;
  sourceIds: string[];
  revision: string;
  encrypted: boolean;
  text: string;
  stamp: string;
  evidenceStamp?: string;
};
export type KeywordText = { folded: string; offsets: number[]; starts: number[] };
export type KeywordRoom = {
  roomId: string;
  epoch: string;
  revision: number;
  signature: string;
  /** Previously applied decisions, never evidence of authority. */
  trust: string[];
  /** Unrepresented differences allowed to share this epoch, until their first receipt. */
  contestedTrust?: string[];
  cursor?: string | null;
  next: number;
  count: number;
  titles: number;
  bytes: number;
};
export type KeywordRamKey = [roomId: string, revision: number, eventId: string];
export type KeywordSource = {
  id: string;
  stamp?: string;
  bundle?: ReplacementRevision & { stamp: string };
  owner?: string;
  relation?: 'notice' | 'edit';
  summary?: string;
  ramKey?: KeywordRamKey;
};
export type KeywordSourceWrite = Omit<KeywordSource, 'ramKey'> & { proof?: string; ramOnly?: true };

export const recallTargetKey = (kind: KeywordEntry['kind'], roomId: string, eventId: string) =>
  JSON.stringify([kind, roomId, eventId]);

export function changedKeywordTrust(before: string[], after: string[]) {
  const changed = new Set(before);
  for (const sender of after) if (!changed.delete(sender)) changed.add(sender);
  return changed;
}
