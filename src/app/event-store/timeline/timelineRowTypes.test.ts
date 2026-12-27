import { describe, expect, it } from 'vitest';
import { MatrixEvent } from 'matrix-js-sdk';
import { getTimelineMessageKind, isRowlessTimelineEvent } from './timelineRowTypes';

describe.each(['m.poll', 'org.matrix.msc3381.poll'])('poll rows (%s)', (namespace) => {
  it('uses the regular message kind for the start only', () => {
    expect(getTimelineMessageKind(new MatrixEvent({ type: `${namespace}.start` }))).toBe('message');
    expect(isRowlessTimelineEvent(new MatrixEvent({ type: `${namespace}.start` }))).toBe(false);
    for (const suffix of ['response', 'end']) {
      expect(isRowlessTimelineEvent(new MatrixEvent({ type: `${namespace}.${suffix}` }))).toBe(
        true
      );
    }
  });
});
