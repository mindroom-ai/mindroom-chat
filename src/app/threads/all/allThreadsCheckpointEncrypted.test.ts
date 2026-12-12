import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { matchesThreadPeopleFilter } from '../../event-store/threads/threadPeopleFilter';
import { checkpointFact, createCheckpointRoomReader } from './allThreadsCheckpointModel';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import {
  ME,
  WRITER,
  ROOM,
  root,
  setup,
  reply,
  listRoot,
  liveEntry,
  saved,
  enableEncryption,
  decrypted,
} from './test-utils/checkpointFixtures';

it.each(['readable', 'without its key'] as const)(
  'drops a removed detached encrypted reply when the older survivor is %s',
  (survivorState) => {
    const event = decrypted(root());
    const detached = decrypted(reply('$reply', 300, 'Use the wooden planter'));
    const warm = setup();
    enableEncryption(warm);
    const saved = checkpointFact(warm, listRoot(warm, event, detached, 4), true);
    expect(saved.replyId).toBe('$reply');
    expect(saved).not.toHaveProperty('presentation');

    const room = setup();
    enableEncryption(room);
    const refreshed = decrypted(root());
    const ciphertext = decrypted(reply('$survivor', 200, 'Use the clay pot'));
    const survivor = survivorState === 'readable' ? ciphertext : new MatrixEvent(ciphertext.event);
    const live = listRoot(room, refreshed, survivor);
    expect(live.threadRecord.status.replyCount).toBe(1);
    const merged = createCheckpointRoomReader(room, ME)(saved, live, {
      root: event,
      reply: detached,
    });
    expect(merged.entry?.threadRecord.presentation.latestReplyPreviewText).toBe(
      survivorState === 'readable' ? 'Use the clay pot' : undefined
    );
    const next = checkpointFact(room, live, true, saved, merged);
    expect(next.replyId).toBe('$survivor');
    expect(next).not.toHaveProperty('presentation');
  }
);

it('keeps the selected encrypted title when a weaker title replays before or outside the window', () => {
  const title = (id: string, ts: number, body: string) =>
    decrypted(
      reply(id, ts, body, {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': { version: 1, summary: body },
      })
    );
  const old = setup();
  enableEncryption(old);
  const newer = title('$new-title', 300, 'Planters');
  const fact = checkpointFact(old, listRoot(old, decrypted(root()), newer), true);
  const room = setup();
  enableEncryption(room);
  const live = listRoot(room, decrypted(root()), title('$old-title', 200, 'Old plan'));
  const read = createCheckpointRoomReader(room, ME);
  for (const local of [{ title: newer }, undefined]) {
    const projection = read(fact, live, local);
    if (local) expect(projection.entry?.summaryText).toBe('Planters');
    const saved = checkpointFact(room, live, true, fact, projection);
    expect(saved).toMatchObject({ titleId: '$new-title', titleTs: 300 });
    expect(JSON.stringify(saved)).not.toMatch(/Planters|presentation|search/);
  }
});

it.each(['own reply', 'mention'] as const)(
  'reopens an encrypted thread by another user in For Me from a decrypted %s',
  (kind) => {
    const event = decrypted(root());
    const raw = reply('$reply', 300, 'Plant them together').event;
    const detached = decrypted(
      new MatrixEvent(
        kind === 'own reply'
          ? { ...raw, sender: ME }
          : { ...raw, content: { ...raw.content, 'm.mentions': { user_ids: [ME] } } }
      )
    );
    const warm = setup();
    enableEncryption(warm);
    const live = listRoot(warm, event, detached);
    expect(live.isForUser).toBe(true);
    const saved = checkpointFact(warm, live, true);
    expect(saved).not.toHaveProperty('presentation');
    expect(JSON.stringify(saved)).not.toContain('Plant them together');

    const cold = setup();
    enableEncryption(cold);
    const read = createCheckpointRoomReader(cold, ME);
    // Even without participation evidence on disk, the decrypted reply should count.
    const previewOnly = { ...saved, ownReplyId: undefined };
    expect(read(previewOnly, undefined, { root: event, reply: detached }).entry).toMatchObject({
      isInvolved: true,
      isForUser: true,
    });
    const offscreen = read(saved, undefined, undefined).entry!;
    expect(offscreen.isForUser).toBe(kind === 'own reply');
    const cachedRoot = new MatrixEvent({
      ...event.event,
      unsigned: {
        'm.relations': {
          'm.thread': { count: 4, latest_event: detached.event, current_user_participated: true },
        },
      },
    });
    expect(read(saved, undefined, { root: cachedRoot }).entry?.isForUser).toBe(
      kind === 'own reply'
    );
    expect(cold.getThread('$root')).toBeFalsy();
    for (const filter of [
      { people: [ME] },
      { fromTerms: [{ state: 'include' as const, value: 'me' }] },
    ]) {
      expect(
        filterAndSortMultiRoomThreads({
          entries: [offscreen],
          roomsById: new Map([[ROOM, { name: 'Orchard', room: cold }]]),
          allowedRoomIds: new Set([ROOM]),
          filterState: { ...createDefaultThreadFilterState(), ...filter },
          snoozeNow: 300,
          hasMindroomAgents: false,
          viewerUserId: ME,
        }).orderedKeys
      ).toEqual(kind === 'own reply' ? [offscreen.key] : []);
    }
    expect(checkpointFact(cold, offscreen, true, saved)).toMatchObject({
      ownReplyId: kind === 'own reply' ? '$reply' : undefined,
    });
    cold.redactedBundledEdits.add('$reply');
    const redacted = read(saved, undefined, undefined).entry!;
    expect(redacted.isForUser).toBe(false);
    expect(matchesThreadPeopleFilter(redacted.threadRecord, [ME])).toBe(false);
    cold.redactedBundledEdits.delete('$reply');
    // Re-listing the same reply in a summary isn't the same as loading it in the timeline.
    const thread = cold.createThread('$root', decrypted(root()), [], false);
    vi.spyOn(thread, 'replyToEvent', 'get').mockReturnValue(detached);
    expect(read(previewOnly, undefined, { root: event, reply: detached }).entry?.isForUser).toBe(
      true
    );

    const refreshed = setup();
    enableEncryption(refreshed);
    const empty = listRoot(refreshed, decrypted(root()));
    expect(
      createCheckpointRoomReader(refreshed, ME)(saved, empty, undefined).entry?.isForUser
    ).toBe(false);
  }
);

it('keeps an offscreen encrypted own root in For Me using only its wire sender', () => {
  const room = setup();
  enableEncryption(room);
  const read = createCheckpointRoomReader(room, ME);
  const pointer = { id: '$offscreen', indexed: true, activity: 300, senderId: ME, unread: false };
  expect(read(pointer, undefined, undefined).entry).toMatchObject({
    isInvolved: true,
    isForUser: true,
  });
});

it('matches For Me from a locally decrypted root by the viewer without a live entry', () => {
  const room = setup();
  enableEncryption(room);
  const encrypted = decrypted(new MatrixEvent({ ...root().event, sender: ME }));
  const merged = createCheckpointRoomReader(room, ME)(
    { id: '$root', activity: 100, indexed: false, senderId: ME },
    undefined,
    { root: encrypted }
  );
  expect(merged.entry).toMatchObject({ isInvolved: true, isForUser: true });
  expect(checkpointFact(room, merged.entry!, false)).not.toHaveProperty('presentation');
});

it('does not reconstruct earlier plaintext in a room that is now encrypted', () => {
  const room = setup();
  const event = root();
  const live = liveEntry(room, event);
  enableEncryption(room);
  expect(checkpointFact(room, live, true)).not.toHaveProperty('presentation');
  expect(
    createCheckpointRoomReader(room, ME)(saved, undefined, { root: event }).entry?.threadRecord
      .presentation.rootPreviewText
  ).toBeUndefined();
});

it('keeps text-free unread and sender evidence outside the viewport until the current receipts read it', () => {
  const room = setup();
  const event = root();
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  enableEncryption(room);
  const live = liveEntry(room, event);
  const fact = checkpointFact(room, live, false);
  expect(fact).toMatchObject({ senderId: WRITER, rootTs: 100, unread: true });
  expect(JSON.stringify(fact)).not.toContain('lavender');
  const cold = setup();
  expect(createCheckpointRoomReader(cold, ME)(fact, undefined, undefined).entry).toMatchObject({
    rootSenderId: WRITER,
    isUnread: true,
  });
  expect(
    createCheckpointRoomReader(cold, ME)(
      { id: '$root', activity: 100, indexed: true },
      undefined,
      undefined
    ).entry
  ).toBeUndefined();
  cold.addReceipt(
    new MatrixEvent({
      room_id: ROOM,
      type: 'm.receipt',
      content: {
        $last: { 'm.read': { [ME]: { ts: 300 } } },
      },
    })
  );
  expect(createCheckpointRoomReader(cold, ME)(fact, undefined, undefined).entry?.isUnread).toBe(
    false
  );
});
