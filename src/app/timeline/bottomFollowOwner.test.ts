import { describe, expect, it } from 'vitest';
import {
  createBottomFollowOwner,
  requestBottomPin,
  type ScrollToBottomState,
} from './bottomFollowOwner';

describe('bottom follow requests', () => {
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
