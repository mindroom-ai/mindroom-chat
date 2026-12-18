import { describe, expect, it } from 'vitest';
import { adjustPendingAnchorAtNativeClamp, setPendingVirtualizerAnchor } from './virtualizerPort';

describe('setPendingVirtualizerAnchor', () => {
  it('discards the previous clamped adjustment when replacing the pending anchor', () => {
    const virtualizer = { _clampedAdjustment: { target: 250, maxAtWrite: 200 } };
    const anchor = { kind: 'anchor', delta: -30 } as const;

    setPendingVirtualizerAnchor(virtualizer, anchor);

    expect(virtualizer).toHaveProperty('pendingScrollAnchor', anchor);
    expect(virtualizer._clampedAdjustment).toBeNull();
  });
});

describe('adjustPendingAnchorAtNativeClamp', () => {
  it('queues successive mount deltas without treating reader movement as a clamp', () => {
    const scrollElement = { clientHeight: 600, scrollHeight: 2700, scrollTop: 2100 };
    const virtualizer = { scrollElement: scrollElement as HTMLDivElement, scrollOffset: 2000 };
    const anchor = { kind: 'anchor', delta: -4000 } as const;
    setPendingVirtualizerAnchor(virtualizer, anchor);

    expect(adjustPendingAnchorAtNativeClamp(virtualizer, -80)).toBe(true);
    expect(adjustPendingAnchorAtNativeClamp(virtualizer, 20)).toBe(true);
    expect(virtualizer.scrollOffset).toBe(1940);
    expect(virtualizer).toHaveProperty('pendingScrollAnchor', { kind: 'anchor', delta: -4060 });
    expect(scrollElement.scrollTop).toBe(2100);

    scrollElement.scrollTop = 1900;
    expect(adjustPendingAnchorAtNativeClamp(virtualizer, -30)).toBe(false);
    expect(virtualizer.scrollOffset).toBe(1940);
    expect(virtualizer).toHaveProperty('pendingScrollAnchor', { kind: 'anchor', delta: -4060 });
  });
});
