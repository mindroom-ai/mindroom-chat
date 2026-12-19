import { describe, expect, it } from 'vitest';
import fixture from './__fixtures__/thread-links-v2.json';
import { SUPPRESS_PUSH_KEY } from './aiRun';
import { linkRecordContent, readLinkRecord } from './threadLinks';

const sample = fixture.manualHalves[0]!.content;

describe('shared v2 direct-peer thread link wire format', () => {
  it('round-trips valid halves independently of pairing, allowing delivery stamps', () => {
    for (const { content } of [
      ...fixture.manualHalves,
      ...Object.values(fixture.unpaired).flat(),
      fixture.restrictionStamp,
      fixture.rejected.selfLink, // Its rejection needs the room ID, which the index checks.
    ]) {
      const record = readLinkRecord(content);
      expect(record).toEqual({
        id: content.id,
        op: 'link',
        threadId: content['m.relates_to'].event_id,
        peerRoomId: content.peer_room_id,
        peerThreadId: content.peer_thread_id,
      });
      const { 'com.mindroom.turn_restrictions': _, ...unstamped } =
        fixture.restrictionStamp.content;
      expect(linkRecordContent(record!)).toEqual({
        ...(content === fixture.restrictionStamp.content ? unstamped : content),
        [SUPPRESS_PUSH_KEY]: true,
      });
    }
    const { content } = fixture.unlink;
    const record = readLinkRecord(content);
    expect(record).toEqual({ id: content.id, op: 'unlink', threadId: '$notes' });
    expect(linkRecordContent(record!)).toEqual({ ...content, [SUPPRESS_PUSH_KEY]: true });
  });

  it('rejects malformed fixture content', () => {
    for (const [name, { content }] of Object.entries(fixture.rejected)) {
      if (name !== 'selfLink') expect(readLinkRecord(content)).toBeUndefined();
    }
  });

  it('refuses non-v2 versions, malformed pairing IDs and non-reference relations', () => {
    for (const extra of [
      { v: '2' },
      { v: 2.5 },
      { op: 'origin' },
      { id: 'a'.repeat(63) },
      { id: 'A'.repeat(64) },
      { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
      { 'm.relates_to': { ...sample['m.relates_to'], room_id: '!elsewhere:example.org' } },
    ])
      expect(readLinkRecord({ ...sample, ...extra })).toBeUndefined();
  });

  it.each(['', ' ', '\u0085', '\u007f', '\u0000', '?', '#', '\\', '\udfff', 'é'.repeat(128)])(
    'rejects IDs with invalid body or length (%j)',
    (body) => {
      const suffix = body && `${body}valid`;
      expect(readLinkRecord({ ...sample, peer_room_id: `!${suffix}` })).toBeUndefined();
      expect(readLinkRecord({ ...sample, peer_thread_id: `$${suffix}` })).toBeUndefined();
      expect(
        readLinkRecord({
          ...sample,
          'm.relates_to': { rel_type: 'm.reference', event_id: `$${suffix}` },
        })
      ).toBeUndefined();
    }
  );

  it('allows 255 UTF-8 bytes and a slash in event IDs only', () => {
    expect(readLinkRecord({ ...sample, peer_room_id: '!a/b' })).toBeUndefined();
    expect(readLinkRecord({ ...sample, peer_room_id: '#alias:example.org' })).toBeUndefined();
    expect(readLinkRecord({ ...sample, peer_thread_id: '!notAnEvent' })).toBeUndefined();
    expect(
      readLinkRecord({ ...sample, peer_room_id: `!${'é'.repeat(127)}`, peer_thread_id: '$a/b' })
    ).toMatchObject({ peerThreadId: '$a/b' });
  });
});
