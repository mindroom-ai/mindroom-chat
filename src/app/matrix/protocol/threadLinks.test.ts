import { describe, expect, it } from 'vitest';
import fixture from './__fixtures__/thread-links-v1.json';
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
      expect(linkRecordContent(record!)).toEqual(content);
      expect(readLinkRecord({ ...content, thread_id: '$foreign' })).toBeUndefined();
    }
  });
});
