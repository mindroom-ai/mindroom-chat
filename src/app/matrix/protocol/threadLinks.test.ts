import { describe, expect, it } from 'vitest';
import fixture from './__fixtures__/thread-links-v1.json';
import { SUPPRESS_PUSH_KEY } from './aiRun';
import { linkRecordContent, readLinkRecord } from './threadLinks';

describe('shared v1 thread pair wire format', () => {
  it('round-trips each local half and either-endpoint unlink', () => {
    for (const { content } of [...fixture.manualHalves, fixture.unlink]) {
      const record = readLinkRecord(content);
      expect(record).toEqual({
        id: content.id,
        op: content.op,
        threadId: content['m.relates_to'].event_id,
      });
      expect(linkRecordContent(record!)).toEqual({ ...content, [SUPPRESS_PUSH_KEY]: true });
      expect(
        readLinkRecord({
          ...content,
          [SUPPRESS_PUSH_KEY]: true,
          'com.mindroom.turn_restrictions': { no_tools: true },
        })
      ).toEqual(record);
    }
  });

  it('refuses other versions, origins and non-local selectors', () => {
    const { content } = fixture.manualHalves[0]!;
    for (const extra of [
      { v: '1' },
      { op: 'origin' },
      { id: 'a'.repeat(63) },
      { id: 'A'.repeat(64) },
      { room_id: '!elsewhere:example.org' },
      { thread_id: '$otherRoot' },
      { event_id: '$otherEvent' },
      { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
      { 'm.relates_to': { rel_type: 'm.reference', event_id: '!notAnEvent' } },
      { 'm.relates_to': { ...content['m.relates_to'], room_id: '!elsewhere:example.org' } },
    ])
      expect(readLinkRecord({ ...content, ...extra })).toBeUndefined();
  });
});
