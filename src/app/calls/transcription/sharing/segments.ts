import type { CallTranscriptTurn } from '../../../matrix/protocol/callTranscript';
import { shareStrings as s } from './strings';

export type ExcerptDraft = {
  id: number;
  title: string;
  note: string;
  selectedIndices: ReadonlySet<number>;
  destinationRoomId: string | null;
};

export type ExcerptDelivery =
  | { status: 'idle' | 'sending' }
  | { status: 'sent'; eventId: string }
  | { status: 'failed'; error: string };

export const selectAllTurns = (count: number): ReadonlySet<number> =>
  new Set(Array.from({ length: count }, (_, index) => index));

export const clearTurns = (): ReadonlySet<number> => new Set();

export const toggleTurn = (selected: ReadonlySet<number>, index: number): ReadonlySet<number> => {
  const next = new Set(selected);
  if (!next.delete(index)) next.add(index);
  return next;
};

/** Extend the existing selection to both ends of the range without moving its anchor. */
export const selectTurnRange = (
  selected: ReadonlySet<number>,
  anchor: number,
  index: number
): ReadonlySet<number> => {
  const next = new Set(selected);
  for (let turn = Math.min(anchor, index); turn <= Math.max(anchor, index); turn += 1) {
    next.add(turn);
  }
  return next;
};

export const selectUnassignedTurns = (
  drafts: readonly ExcerptDraft[],
  activeId: number,
  turnCount: number
): ReadonlySet<number> => {
  const assignedElsewhere = new Set<number>();
  drafts.forEach((draft) => {
    if (draft.id !== activeId)
      draft.selectedIndices.forEach((index) => assignedElsewhere.add(index));
  });
  const next = new Set(drafts.find(({ id }) => id === activeId)?.selectedIndices);
  selectAllTurns(turnCount).forEach((index) => {
    if (!assignedElsewhere.has(index)) next.add(index);
  });
  return next;
};

const makeDraft = (id: number, turnCount: number): ExcerptDraft => ({
  id,
  title: s.excerptTitle(id),
  note: '',
  selectedIndices: selectAllTurns(turnCount),
  destinationRoomId: null,
});

export const createInitialDrafts = (turnCount: number): ExcerptDraft[] => [makeDraft(1, turnCount)];

export const addExcerptDraft = (drafts: readonly ExcerptDraft[], id: number): ExcerptDraft[] => [
  ...drafts,
  makeDraft(id, 0),
];

export const removeExcerptDraft = (drafts: ExcerptDraft[], id: number): ExcerptDraft[] =>
  drafts.length > 1 ? drafts.filter((draft) => draft.id !== id) : drafts;

/** The source array is already chronological, including turns with no recorded offset. */
export const getOrderedSelectedTurns = (
  turns: readonly CallTranscriptTurn[],
  selected: ReadonlySet<number>
): CallTranscriptTurn[] => turns.filter((_, index) => selected.has(index));
