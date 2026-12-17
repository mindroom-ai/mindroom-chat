import { describe, expect, it } from 'vitest';
import { createBottomFollowOwner } from './bottomFollowOwner';
import { createThreadOpeningVisit } from './threadOpeningVisit';

const edge = { scrollTop: 10, scrollHeight: 110, clientHeight: 100 };
const first = { eventId: '$first', incomplete: false };
const start = () => {
  const owner = createBottomFollowOwner();
  const opening = createThreadOpeningVisit(owner, 'a', 'pending');
  opening.commit();
  return { owner, opening };
};

describe('thread opening visit', () => {
  it('waits for a measured unread landing rather than following a provisional bottom', () => {
    const { owner, opening } = start();
    expect(opening.placing()).toBe(true);
    expect(opening.placement()).toBe('wait');
    expect(owner.isFollowing(edge)).toBe(false);
    expect(opening.resolve(first)).toBe(true);
    expect(opening.resolve('latest')).toBe(false);
    expect(owner.isFollowing(edge)).toBe(false);
    opening.measured(true, true);
    expect(opening.destination()).toBe(first);
    expect(owner.isFollowing(edge)).toBe(true);
  });

  it('isolates late evidence and lets an explicit Jump, not a pin, cross a gap', () => {
    const { owner, opening } = start();
    const next = createThreadOpeningVisit(owner, 'b', 'pending');
    next.commit();
    opening.resolve('latest');
    expect(next.destination()).toBe('pending');
    next.resolve('gap');
    owner.arm();
    expect(next.canRead()).toBe(false);
    next.jumpToLatest();
    expect(next.canRead()).toBe(true);
    expect(next.incomplete()).toBe(false);
  });

  it('retires the gap warning without granting reads at an inherited edge', () => {
    const { owner, opening } = start();
    const choice = { ...first, incomplete: true };
    opening.resolve(choice);
    owner.disarm(); // Load Older takes over.
    expect(opening.incomplete()).toBe(true);
    expect(opening.reachedEdge()).toBe(false);
    expect(owner.isFollowing(edge)).toBe(false);
    expect(opening.confirmCoverage()).toBe(true);
    expect(opening.destination()).toBe(choice);
    expect(opening.placing()).toBe(false);
    expect(opening.protection()).toBe('unreached');
    expect(owner.isFollowing(edge)).toBe(false);
    expect(opening.reachedEdge()).toBe(true);
    expect(opening.protection()).toBe('end');
    expect(owner.isFollowing({ ...edge, scrollTop: 0 })).toBe(false);
    expect(owner.isFollowing(edge)).toBe(true);
  });

  it.each([false, true])(
    'checks proof after takeover and pane handoff (arrived: %s)',
    (arrived) => {
      const { owner, opening } = start();
      owner.disarm();
      if (arrived) expect(opening.reachedEdge()).toBe(true);
      const side = createBottomFollowOwner();
      const restore = createThreadOpeningVisit(side, 'side', 'restore', opening.protection());
      restore.commit();
      for (const [view, visit] of [
        [owner, opening],
        [side, restore],
      ] as const) {
        expect(view.isFollowing(edge)).toBe(false);
        expect(visit.resolve(first)).toBe(true);
        expect(visit.placing()).toBe(false);
        expect(visit.protection()).toBe(arrived ? 'end' : 'unreached');
        expect(view.isFollowing(edge)).toBe(arrived);
        if (!arrived) expect(visit.reachedEdge()).toBe(true);
        expect(view.isFollowing(edge)).toBe(true);
      }
      expect(restore.destination()).toBe('restore');
    }
  );

  it.each([true, false])('checks the saved preview across a pane move (same: %s)', (same) => {
    const { owner, opening } = start();
    const preview = { ...first, previewWindow: 'first' };
    opening.resolve(preview, 100);
    owner.disarm();
    opening.reachedEdge();
    const side = createThreadOpeningVisit(owner, 'side', 'restore', opening.protection());
    side.commit();
    side.resolve(same ? preview : { ...first, previewWindow: 'first,second' });
    expect(side.canRead()).toBe(same);
    expect(side.placing()).toBe(false);
  });

  it('drops an arrival made before discovering missing history', () => {
    const { owner, opening } = start();
    owner.disarm();
    opening.reachedEdge();
    const side = createThreadOpeningVisit(owner, 'side', 'restore', opening.protection());
    side.commit();
    side.resolve('gap');
    expect(side.protection()).toBe('gap');
    expect(side.confirmCoverage()).toBe(true);
    expect(side.canRead()).toBe(false);
  });

  it.each(['target', 'restore'] as const)('does not upgrade a %s to Latest', (place) => {
    const owner = createBottomFollowOwner();
    const visit = createThreadOpeningVisit(owner, 'a', place, 'end');
    visit.commit();
    owner.commitThreadVisit('a', true);
    expect(visit.automatic).toBe(false);
    expect(visit.destination()).toBe(place);
    expect(visit.placing()).toBe(false);
    expect(visit.protection()).toBe(place === 'restore' ? 'end' : undefined);
  });
});
