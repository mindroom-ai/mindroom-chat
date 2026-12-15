import { describe, expect, it } from 'vitest';
import fixture from './__fixtures__/thread-links-v1.json';
import { SUPPRESS_PUSH_KEY } from './aiRun';
import {
  MINDROOM_THREAD_ORIGIN,
  linkRecordContent,
  readLinkRecord,
  readThreadOrigin,
} from './threadLinks';

describe('shared sideband v1 wire', () => {
  it('reads both origin forms and refuses room selectors or ambiguous origins', () => {
    const same = fixture.sameRoomOrigin.content[MINDROOM_THREAD_ORIGIN];
    const cross = fixture.crossRoomOrigin.content[MINDROOM_THREAD_ORIGIN];
    expect(readThreadOrigin(same)).toEqual({ threadId: '$planning', eventId: '$suggestion' });
    expect(readThreadOrigin(cross)).toEqual({ id: cross.id });
    for (const value of [
      { ...same, room_id: '!foreign' },
      { ...same, id: cross.id },
      { ...cross, v: 2 },
      { ...cross, id: cross.id.toUpperCase() },
    ]) {
      expect(readThreadOrigin(value)).toBeUndefined();
    }
  });

  it('uses only a local reference in all sideband records', () => {
    for (const { content } of [...fixture.manualHalves, fixture.unlink, fixture.crossRoomMarker]) {
      const record = readLinkRecord(content);
      expect(record).toBeDefined();
      expect(linkRecordContent(record!)).toEqual({ ...content, [SUPPRESS_PUSH_KEY]: true });
      expect(
        readLinkRecord({
          ...content,
          [SUPPRESS_PUSH_KEY]: true,
          'com.mindroom.turn_restrictions': { no_tools: true },
        })
      ).toEqual(record);
      for (const extra of [
        { v: '1' },
        { op: 'unknown' },
        { id: 'bad' },
        { event_id: content.op === 'origin' ? '!notAnEvent' : '$unexpectedAnchor' },
        { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
        { 'm.relates_to': { rel_type: 'm.reference', event_id: '!notAnEvent' } },
        { 'm.relates_to': { ...content['m.relates_to'], room_id: '!foreign' } },
      ]) {
        expect(readLinkRecord({ ...content, [SUPPRESS_PUSH_KEY]: true, ...extra })).toBeUndefined();
      }
    }
  });
});
