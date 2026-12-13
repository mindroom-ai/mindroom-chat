import i18n from '../../../i18n/i18n';
import { describe, expect, it } from 'vitest';
import { transcript } from './testFixtures';
import {
  addExcerptDraft,
  clearTurns,
  createInitialDrafts,
  getOrderedSelectedTurns,
  removeExcerptDraft,
  selectAllTurns,
  selectTurnRange,
  selectUnassignedTurns,
  toggleTurn,
} from './segments';

describe('excerpt selection', () => {
  it('defaults to one complete excerpt without a destination', () => {
    expect(createInitialDrafts(i18n.t, 4)).toEqual([
      {
        id: 1,
        title: 'Excerpt 1',
        note: '',
        selectedIndices: new Set([0, 1, 2, 3]),
        destinationRoomId: null,
      },
    ]);
  });

  it('selects an inclusive range in either direction without mutating the prior selection', () => {
    const original = selectAllTurns(5);
    const toggled = toggleTurn(toggleTurn(original, 2), 3);
    expect(toggled).toEqual(new Set([0, 1, 4]));
    expect(selectTurnRange(toggled, 4, 2)).toEqual(original);
    expect(selectTurnRange(clearTurns(), 1, 3)).toEqual(new Set([1, 2, 3]));
    expect(original.size).toBe(5);
  });

  it('can add unassigned turns, keeps stable draft identities, and never removes the last draft', () => {
    const initial = createInitialDrafts(i18n.t, 4);
    const drafts = addExcerptDraft(
      i18n.t,
      [{ ...initial[0]!, selectedIndices: new Set([0, 2]) }],
      5
    );
    expect(drafts[1]).toMatchObject({ id: 5, selectedIndices: new Set(), destinationRoomId: null });
    expect(selectUnassignedTurns(drafts, 5, 4)).toEqual(new Set([1, 3]));
    expect(selectUnassignedTurns(drafts, 1, 4)).toEqual(selectAllTurns(4));
    const remaining = removeExcerptDraft(drafts, 1);
    expect(remaining).toEqual([drafts[1]]);
    expect(removeExcerptDraft(remaining, 5)).toBe(remaining);
  });

  it('returns individual turns in transcript order, not checkbox click order or speaker groups', () => {
    expect(getOrderedSelectedTurns(transcript.turns, new Set([2, 0, 10]))).toEqual([
      transcript.turns[0],
      transcript.turns[2],
    ]);
  });
});
