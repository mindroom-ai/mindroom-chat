import { describe, expect, it } from 'vitest';
import {
  createBottomFollowOwner,
  requestBottomPin,
  type ScrollToBottomState,
} from './bottomFollowOwner';

describe('bottom follow requests', () => {
  it('owns a pending unread visit without following the provisional bottom', () => {
    const owner = createBottomFollowOwner();
    const edge = { scrollTop: 10, scrollHeight: 110, clientHeight: 100 };
    owner.commitThreadVisit('a', 'pending');
    expect(owner.isOpeningThread('a')).toBe(true);
    expect(owner.isOpeningThreadAtLatest('a')).toBe(false);
    expect(owner.isFollowing(edge)).toBe(false);
    expect(owner.resolveThreadOpening('a', { eventId: '$first', incomplete: false })).toBe(true);
    expect(owner.resolveThreadOpening('a', 'latest')).toBe(false);
    expect(owner.isFollowing(edge)).toBe(false);
    owner.completeUnreadPlacement('a');
    expect(owner.threadDestination('a')).toEqual({ eventId: '$first', incomplete: false });
    expect(owner.isFollowing(edge)).toBe(true);
  });

  it('keeps placement revoked and rejects evidence from a previous visit', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('a', 'pending');
    owner.disarm();
    expect(owner.resolveThreadOpening('a', 'latest')).toBe(true);
    expect(owner.isOpeningThreadAtLatest('a')).toBe(false);
    owner.commitThreadVisit('b', 'pending');
    expect(owner.resolveThreadOpening('a', 'latest')).toBe(false);
    expect(owner.resolveThreadOpening('b', 'gap')).toBe(true);
    owner.arm();
    expect(owner.mayFollowThreadEdge()).toBe(true);
  });

  it('retires the gap warning without granting reads at an inherited edge', () => {
    const owner = createBottomFollowOwner();
    const edge = { scrollTop: 10, scrollHeight: 110, clientHeight: 100 };
    owner.commitThreadVisit('a', 'pending');
    const choice = { eventId: '$first', incomplete: true };
    expect(owner.resolveThreadOpening('a', choice)).toBe(true);
    owner.disarm(); // Load Older takes over.
    expect(owner.threadReadProtection('a')).toBe('gap');
    expect(owner.reachThreadEdge('a')).toBe(false);
    expect(owner.isFollowing(edge)).toBe(false);
    expect(owner.confirmThreadOpeningCoverage('b')).toBe(false);
    expect(owner.confirmThreadOpeningCoverage('a')).toBe(true);
    expect(owner.threadDestination('a')).toBe(choice);
    expect(owner.isOpeningThread('a')).toBe(false);
    expect(owner.threadReadProtection('a')).toBe('unreached');
    expect(owner.isFollowing(edge)).toBe(false);
    expect(owner.reachThreadEdge('b')).toBe(false);
    expect(owner.reachThreadEdge('a')).toBe(true);
    expect(owner.threadReadProtection('a')).toBe('end');
    expect(owner.isFollowing({ ...edge, scrollTop: 0 })).toBe(false);
    expect(owner.isFollowing(edge)).toBe(true);
  });

  it.each([false, true])(
    'finishes read evidence after takeover without placing an anchor (arrival before proof: %s)',
    (arrivedFirst) => {
      const owner = createBottomFollowOwner();
      const edge = { scrollTop: 10, scrollHeight: 110, clientHeight: 100 };
      owner.commitThreadVisit('a', 'pending');
      owner.disarm();
      if (arrivedFirst) expect(owner.reachThreadEdge('a')).toBe(true);
      expect(owner.isFollowing(edge)).toBe(false);

      expect(owner.resolveThreadOpening('a', { eventId: '$first', incomplete: false })).toBe(true);
      expect(owner.threadDestination('a')).toBe('none');
      expect(owner.isOpeningThread('a')).toBe(false);
      expect(owner.threadReadProtection('a')).toBe(arrivedFirst ? 'end' : 'unreached');
      expect(owner.isFollowing(edge)).toBe(arrivedFirst);
      if (!arrivedFirst) expect(owner.reachThreadEdge('a')).toBe(true);
      expect(owner.isFollowing(edge)).toBe(true);
    }
  );

  it.each([false, true])(
    'keeps receipt proof pending through a pane handoff (arrival before handoff: %s)',
    (arrived) => {
      const source = createBottomFollowOwner();
      const side = createBottomFollowOwner();
      const edge = { scrollTop: 10, scrollHeight: 110, clientHeight: 100 };
      source.commitThreadVisit('main', 'pending');
      source.disarm();
      if (arrived) source.reachThreadEdge('main');
      side.commitThreadVisit('side', 'restore', source.threadReadProtection('main'));

      expect(side.isFollowing(edge)).toBe(false);
      expect(side.resolveThreadOpening('side', { eventId: '$first', incomplete: false })).toBe(
        true
      );
      expect(side.threadDestination('side')).toBe('restore');
      expect(side.isOpeningThread('side')).toBe(false);
      expect(side.isFollowing(edge)).toBe(arrived);
      if (!arrived) expect(side.reachThreadEdge('side')).toBe(true);
      expect(side.isFollowing(edge)).toBe(true);
    }
  );

  it('does not credit an arrival made before the visit discovers a real history gap', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('a', 'pending');
    owner.disarm();
    owner.reachThreadEdge('a');
    owner.commitThreadVisit('side', 'restore', owner.threadReadProtection('a'));
    expect(owner.resolveThreadOpening('side', 'gap')).toBe(true);
    expect(owner.threadReadProtection('side')).toBe('gap');
    expect(owner.confirmThreadOpeningCoverage('side')).toBe(true);
    expect(owner.threadReadProtection('side')).toBe('unreached');
  });

  it('continues an explicit Latest only into its intended permalink replacement', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('permalink', 'target');
    owner.carryLatestTo('bare');
    owner.arm();
    expect(owner.isOpeningThreadAtLatest('bare', 'pending')).toBe(true);
    expect(owner.threadDestination('other', 'pending')).toBe('pending');
    owner.commitThreadVisit('bare', 'pending');
    expect(owner.isOpeningThreadAtLatest('bare')).toBe(true);
    expect(owner.mayFollowThreadEdge()).toBe(true);
    expect(owner.resolveThreadOpening('bare', 'gap')).toBe(false);
    owner.commitThreadVisit('other', 'pending');
    expect(owner.mayFollowThreadEdge()).toBe(false);
    owner.commitThreadVisit('bare', 'pending');
    expect(owner.threadDestination('bare')).toBe('pending');
  });

  it('restores unread receipt protection without starting another placement', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('a', 'restore', 'end');
    owner.commitThreadVisit('a', 'pending'); // Restore offset completed.
    expect(owner.threadDestination('a')).toBe('restore');
    expect(owner.threadReadProtection('a')).toBe('end');
    expect(owner.isOpeningThread('a')).toBe(false);
    owner.commitThreadVisit('b', 'target', 'end');
    expect(owner.threadReadProtection('b')).toBeUndefined();
  });

  it.each(['target', 'restore'] as const)('does not upgrade a %s visit to Latest', (place) => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('a', place);
    owner.commitThreadVisit('a', 'latest');
    expect(owner.threadDestination('a')).toBe(place);
    expect(owner.isOpeningThreadAtLatest('a', 'latest')).toBe(false);
    expect(owner.isOpeningThreadAtLatest('b', 'latest')).toBe(true);
  });

  it('revokes placement without changing the visit destination or restarting it', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('a', 'latest');
    expect(owner.isOpeningThreadAtLatest('a')).toBe(true);
    owner.disarm();
    owner.commitThreadVisit('a', 'latest');
    expect(owner.threadDestination('a')).toBe('latest');
    expect(owner.isOpeningThread('a')).toBe(false);
    expect(owner.isOpeningThreadAtLatest('a')).toBe(false);
    owner.commitThreadVisit('b', 'latest');
    expect(owner.isOpeningThreadAtLatest('b')).toBe(true);
  });

  it.each([undefined, 'own-send'] as const)(
    'lets %s supersede row layers without a stale release',
    (kind) => {
      const owner = createBottomFollowOwner();
      owner.commitThreadVisit('a', 'latest');
      const old = owner.beginRowInteraction('a');
      expect(owner.canAutoWrite()).toBe(false);
      owner.arm(kind);
      expect(owner.canAutoWrite()).toBe(true);
      expect(owner.isArmed()).toBe(true);
      const next = owner.beginRowInteraction('a');
      old?.();
      expect(owner.canAutoWrite()).toBe(false);
      owner.commitThreadVisit('b', 'latest');
      expect(owner.canAutoWrite()).toBe(true);
      const current = owner.beginRowInteraction('b');
      expect(owner.beginRowInteraction('a')).toBeUndefined();
      next?.();
      expect(owner.canAutoWrite()).toBe(false);
      current?.();
      current?.();
      expect(owner.canAutoWrite()).toBe(true);
      expect(owner.isOpeningThread('b')).toBe(false);
    }
  );

  it('advances the count without carrying metadata from an earlier kind of pin', () => {
    const pins = { current: { count: 0, smooth: false } as ScrollToBottomState };
    const owner = createBottomFollowOwner(() => pins.current.count);
    requestBottomPin(pins, false, { footerPinDeferred: false });
    expect(pins.current).toEqual({ count: 1, smooth: false, footerPinDeferred: false });
    requestBottomPin(pins, true, { followGrowth: true });
    expect(pins.current).toEqual({ count: 2, smooth: true, followGrowth: true });
    owner.disarm();
    owner.arm();
    requestBottomPin(pins);
    expect(pins.current).toEqual({ count: 3, smooth: false });
    expect(owner.shouldApply(1)).toBe(false);
    expect(owner.shouldApply(2)).toBe(false);
    expect(owner.shouldApply(3)).toBe(true);
  });
});
