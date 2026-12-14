import { describe, expect, it } from 'vitest';
import { setPendingVirtualizerAnchor } from './virtualizerPort';

describe('setPendingVirtualizerAnchor', () => {
  it('discards the previous clamped adjustment when replacing the pending anchor', () => {
    const virtualizer = { _clampedAdjustment: { target: 250, maxAtWrite: 200 } };
    const anchor = { kind: 'anchor', delta: -30 } as const;

    setPendingVirtualizerAnchor(virtualizer, anchor);

    expect(virtualizer).toHaveProperty('pendingScrollAnchor', anchor);
    expect(virtualizer._clampedAdjustment).toBeNull();
  });
});
