import { describe, expect, it } from 'vitest';
import {
  createBottomFollowOwner,
  requestBottomPin,
  type ScrollToBottomState,
} from './bottomFollowOwner';

describe('bottom follow requests', () => {
  it('revokes placement without changing the visit destination or restarting it', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit('a', true);
    expect(owner.isOpeningThread('a')).toBe(true);
    owner.disarm();
    owner.commitThreadVisit('a', true);
    expect(owner.isOpeningThread('a', true)).toBe(false);
    owner.commitThreadVisit('b', true);
    expect(owner.isOpeningThread('b')).toBe(true);
  });

  it.each([undefined, 'own-send'] as const)(
    'lets %s supersede row layers without a stale release',
    (kind) => {
      const owner = createBottomFollowOwner();
      owner.commitThreadVisit('a', true);
      const old = owner.beginRowInteraction('a');
      expect(owner.canAutoWrite()).toBe(false);
      owner.arm(kind);
      expect(owner.canAutoWrite()).toBe(true);
      expect(owner.isArmed()).toBe(true);
      const next = owner.beginRowInteraction('a');
      old?.();
      expect(owner.canAutoWrite()).toBe(false);
      owner.commitThreadVisit('b', true);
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
