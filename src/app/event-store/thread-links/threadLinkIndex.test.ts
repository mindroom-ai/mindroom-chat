import { ClientEvent, MatrixEvent, Room, createClient, type IEvent } from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { describe, expect, it, vi } from 'vitest';
import { closeClient, onClientClose } from '../../matrix/client/closeClient';
import { markUncheckedLinkEvent } from '../../matrix/editEvent';
import { getEventAttachmentOwnerForEdit } from '../../matrix/protocol/eventAttachments';
import {
  buildLongTextPreview,
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../../matrix/protocol/longText';
import { resolveThreadPreview } from '../threads/threadMessagePreview';
import fixture from '../../matrix/protocol/__fixtures__/thread-links-v1.json';
import {
  createThreadLinkHistoryReader,
  primeThreadLinks,
  recordThreadLinkHistory,
} from './threadLinkHistory';
import { threadLinkIndex } from './threadLinkIndex';

const local = fixture.sameRoomOrigin.room_id;
const remote = fixture.unlink.room_id;
const author = fixture.sameRoomOrigin.sender;
const planning = { roomId: local, threadId: '$planning' };
const notes = { roomId: remote, threadId: '$notes' };
const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: author });
  const rooms = [local, remote].map((id) => new Room(id, mx, author));
  rooms.forEach((room) => {
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
  });
  const index = threadLinkIndex(mx);
  const event = (raw: Partial<IEvent>) =>
    new MatrixEvent({ origin_server_ts: 1, room_id: local, sender: author, ...raw });
  const put = (raw: Partial<IEvent>) => index.record(event(raw));
  const text = (id: string, content = {}, roomId = local) =>
    put({
      type: 'm.room.message',
      room_id: roomId,
      event_id: id,
      content: { msgtype: 'm.text', body: id, ...content },
    });
  const redact = (id: string, roomId = local) =>
    put({ event_id: `$redacts${id}`, room_id: roomId, type: 'm.room.redaction', redacts: id });
  const read = (endpoint = planning) => {
    index.flush();
    return index.connections(endpoint);
  };
  text(planning.threadId);
  text(notes.threadId, {}, remote);
  text('$suggestion', { 'm.relates_to': { rel_type: 'm.thread', event_id: planning.threadId } });
  return { mx, index, put, text, redact, read, rooms, event };
};

const encrypt = (raw: Partial<IEvent>): IEvent =>
  ({
    origin_server_ts: 1,
    unsigned: {},
    ...raw,
    type: 'm.room.encrypted',
    content: { ciphertext: 'opaque', 'm.relates_to': raw.content?.['m.relates_to'] },
  }) as IEvent;

const decrypt = (event: MatrixEvent, clearEvent?: Partial<IEvent>) =>
  event.attemptDecryption({
    decryptEvent: () => {
      if (!clearEvent) {
        throw new DecryptionError(
          DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP,
          'No key yet'
        );
      }
      return Promise.resolve({ clearEvent });
    },
  } as never);

describe('connected conversations', () => {
  it('pairs manual links by sender and endpoint, collapses duplicates and suppresses a tombstoned ID from either side', () => {
    const { put, read } = setup();
    const [first, second] = fixture.manualHalves;
    put(first!);
    put({ ...second, sender: '@someone:example.org' });
    expect(read()).toEqual([]);
    put({ ...second, event_id: '$real' });
    put({ ...second, event_id: '$duplicate' });
    expect(read()).toMatchObject([{ other: notes, evidence: [{ kind: 'manual' }] }]);
    expect(read(notes)).toMatchObject([{ other: planning }]);
    put(fixture.unlink);
    expect(read()).toEqual([]);
    put({ ...first, event_id: '$lateHalf' });
    expect(read(notes)).toEqual([]);
  });

  it('resolves both origin forms from originals and requires the actual source thread and room', () => {
    const { put, read, redact } = setup();
    put(fixture.crossRoomOrigin);
    expect(read(notes)).toEqual([]);
    put(fixture.crossRoomMarker);
    put(fixture.sameRoomOrigin);
    put({
      ...fixture.sameRoomOrigin,
      event_id: '$wrongAnchor',
      content: {
        ...fixture.sameRoomOrigin.content,
        'io.mindroom.origin': { v: 1, thread_id: '$planning', event_id: '$started' },
      },
    });
    expect(read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          other: notes,
          evidence: [
            expect.objectContaining({ kind: 'sent', here: '$suggestion', there: '$crossSent' }),
          ],
        }),
        expect.objectContaining({
          other: { roomId: local, threadId: '$started' },
          evidence: [
            expect.objectContaining({ kind: 'started', here: '$suggestion', there: '$started' }),
          ],
        }),
      ])
    );
    expect(read()).toHaveLength(2);
    expect(read(notes)[0]?.evidence[0]).toMatchObject({ here: '$crossSent', there: '$suggestion' });
    redact('$suggestion');
    expect(read()).toEqual([]);
  });

  it('keeps an observed counterpart readable during an SDK root refresh', () => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      const { index, put, read, rooms, event } = setup();
      const room = rooms[0]!;
      const original = event({
        event_id: planning.threadId,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Planning' },
      });
      const thread = room.createThread(planning.threadId, original, [], false);
      index.record(original);
      put(fixture.sameRoomOrigin);
      expect(read({ roomId: local, threadId: '$started' })).toHaveLength(1);
      const listed = event({
        ...original.event,
        unsigned: {
          'm.relations': {
            'm.thread': { count: 1, latest_event: index.event(local, '$suggestion')!.event },
          },
        },
      });
      thread.refreshListedRoot(listed);
      expect(thread.rootEvent).toBe(listed);
      // Opening the chip rerenders it and rechecks the counterpart before Thread.Update.
      expect(index.root(planning) === listed, 'readable SDK root during refresh').toBe(true);
    } finally {
      Thread.hasServerSideSupport = support;
    }
  });

  it('recovers an opaque origin on an explicit source visit, not by probing from the destination', async () => {
    const { mx, put, read, rooms } = setup();
    const marker: IEvent = { ...fixture.crossRoomMarker, origin_server_ts: 1, unsigned: {} };
    const relations = vi.spyOn(mx, 'fetchRelations').mockImplementation(async (roomId) => ({
      chunk: roomId === local ? [marker] : [],
    }));
    const point = vi.spyOn(mx, 'fetchRoomEvent');
    const visit = new AbortController();
    try {
      put(fixture.crossRoomOrigin);
      primeThreadLinks(mx, rooms[1]!, notes.threadId, visit.signal);
      await relations.mock.results[0]?.value;
      expect(relations.mock.calls.map(([roomId, root]) => [roomId, root])).toEqual([
        [remote, notes.threadId],
      ]);
      expect(read(notes)).toEqual([]);
      primeThreadLinks(mx, rooms[0]!, planning.threadId, visit.signal);
      await vi.waitFor(() =>
        expect(read(notes)[0]?.evidence).toMatchObject([
          { kind: 'sent', here: '$crossSent', there: '$suggestion', outgoing: false },
        ])
      );
      expect(relations).toHaveBeenCalledTimes(2);
      expect(point).not.toHaveBeenCalled();
    } finally {
      visit.abort();
    }
  });

  it.each([
    ['m.text', 'Spoiler', 'spoiler'],
    ['m.image', 'Image', 'image'],
  ])(
    'hides a spoiler added by an edit in the exact Linked Threads reply preview (%s)',
    (msgtype, fallback, kind) => {
      const { event, index, rooms } = setup();
      const original = rooms[0]!.addKnownEvent(
        event({
          event_id: '$reply',
          type: 'm.room.message',
          content: {
            msgtype,
            body: 'Original caption',
            format: 'org.matrix.custom.html',
            formatted_body: '<p><b>Original caption</b></p>',
            'm.relates_to': { rel_type: 'm.thread', event_id: planning.threadId },
          },
        })
      );
      index.record(original);
      const preview = () => resolveThreadPreview(index.currentContent(local, original));
      expect(preview().text).toBe('Original caption');
      const replacement = event({
        event_id: '$edit',
        origin_server_ts: 2,
        type: 'm.room.message',
        content: {
          msgtype,
          body: '* Edited caption',
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
          'm.new_content': {
            msgtype,
            body: 'Ending: the comet returns',
            format: 'org.matrix.custom.html',
            formatted_body: '<p>Ending: <span DATA-MX-SPOILER>the comet returns</span></p>',
          },
        },
      });
      original.makeReplaced(replacement);
      index.record(replacement);
      expect(preview()).toEqual({ text: fallback, localization: { kind } });
    }
  );

  it('indexes only links in the complete visible sidecar, without requesting it', async () => {
    const { mx, event, index, read, text, redact } = setup();
    text('$hidden');
    const hidden = `https://matrix.to/#/${local}/$hidden`;
    const visible = `https://matrix.to/#/${remote}/$notes`;
    const full = {
      msgtype: 'm.text',
      body: `${hidden} ${'x'.repeat(2000)} ${visible}`,
      format: 'org.matrix.custom.html',
      formatted_body: `<span data-mx-spoiler><a href="${hidden}">hidden</a></span><a href="${visible}">visible</a>`,
    };
    const preview = withLongTextSidecarMetadata(buildLongTextPreview(full), 50_000);
    const original = event({
      event_id: planning.threadId,
      type: 'm.room.message',
      content: { ...preview, msgtype: 'm.file', url: 'mxc://example.org/original' },
    });
    const fetch = vi.spyOn(mx.http, 'fetch');
    index.record(original);
    expect(read()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();

    const source = {
      ...getLongTextSource(original.getOriginalContent())!,
      owner: getEventAttachmentOwnerForEdit(original),
    };
    await hydrateLongTextSource(source, async () => 'invalid JSON', mx);
    expect(read()).toEqual([]);
    const finish = index.checkReplay(local, planning.threadId, new AbortController().signal)!;
    await hydrateLongTextSource(source, async () => JSON.stringify(full), mx);
    expect(read()).toEqual([]); // A cache fill does not bypass the outstanding history check.
    finish([original]);
    expect(read()).toMatchObject([{ other: notes, evidence: [{ kind: 'reference' }] }]);
    redact(planning.threadId);
    expect(read()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses an already warm sidecar when the normal reader reaches its exact owner', async () => {
    const { mx, event, index, read } = setup();
    const original = event({
      event_id: planning.threadId,
      type: 'm.room.message',
      content: {
        ...withLongTextSidecarMetadata({ body: 'Truncated' }, 50_000),
        msgtype: 'm.file',
        url: 'mxc://example.org/already-warm',
      },
    });
    index.record(original);
    const source = getLongTextSource(original.getOriginalContent())!;
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ body: `https://matrix.to/#/${remote}/$notes` }),
      mx
    );
    const load = vi.fn<() => Promise<string>>();
    await hydrateLongTextSource(
      { ...source, owner: getEventAttachmentOwnerForEdit(original) },
      load,
      mx
    );
    expect(load).not.toHaveBeenCalled();
    expect(read()).toMatchObject([{ other: notes, evidence: [{ kind: 'reference' }] }]);
  });

  it('uses a hydrated edit only when that exact replacement is verified and effective', async () => {
    const { mx, event, index, read, redact } = setup();
    const original = index.event(local, planning.threadId)!;
    const visible = `https://matrix.to/#/${remote}/$notes`;
    const content = {
      ...withLongTextSidecarMetadata({ body: 'Truncated replacement' }, 50_000),
      msgtype: 'm.file',
      url: 'mxc://example.org/edit',
    };
    const raw = {
      event_id: '$longEdit',
      origin_server_ts: 2,
      type: 'm.room.message',
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: planning.threadId },
        'm.new_content': content,
      },
    };
    const unchecked = event(structuredClone(raw));
    markUncheckedLinkEvent(unchecked.event);
    original.makeReplaced(unchecked);
    index.record(unchecked);
    const source = {
      ...getLongTextSource(content)!,
      owner: getEventAttachmentOwnerForEdit(original, unchecked),
    };
    await hydrateLongTextSource(source, async () => JSON.stringify({ body: visible }), mx);
    expect(read()).toEqual([]);

    const newer = event({
      ...raw,
      event_id: '$newer',
      origin_server_ts: 3,
      content: { ...raw.content, 'm.new_content': { msgtype: 'm.text', body: 'Removed' } },
    });
    index.record(newer);
    index.record(event(raw));
    expect(read()).toEqual([]);
    redact('$newer');
    expect(read()).toMatchObject([{ other: notes, evidence: [{ kind: 'reference' }] }]);
    redact('$longEdit');
    expect(read()).toEqual([]);
  });

  it.each([false, true])(
    'keeps a detached citation edit through eviction (SDK applied: %s)',
    (applied) => {
      const { index, event, rooms, read, text, redact } = setup();
      index.record(rooms[1]!.addKnownEvent(index.root(notes)!));
      const original = rooms[0]!.addKnownEvent(
        event({
          event_id: '$citation',
          type: 'm.room.message',
          content: { body: `https://matrix.to/#/${remote}/$notes`, msgtype: 'm.text' },
        })
      );
      index.record(original);
      expect(read(notes)).toHaveLength(1);
      const removed = event({
        event_id: '$removeCitation',
        type: 'm.room.message',
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$citation' },
          'm.new_content': { body: 'Removed', msgtype: 'm.text' },
        },
      });
      index.recordFetchedReplacement(original, [removed]);
      if (applied) original.makeReplaced(removed);
      expect(read(notes)).toHaveLength(0);
      for (let i = 0; i < 1024; i += 1) text(`$detached${i}`);
      expect(index.event(local, '$citation')).toBe(original);
      index.record(original);
      expect(read(notes)).toHaveLength(0);
      redact('$removeCitation');
      expect(read(notes)).toHaveLength(1);
    }
  );

  it('recomputes actual references through backfill, edits, replacement redaction and deletion, preserving other evidence', () => {
    const { put, text, read, redact } = setup();
    fixture.manualHalves.forEach(put);
    const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$planning' } };
    const permalink = `https://matrix.to/#/${remote}/$later`;
    text('$mention', {
      ...relation,
      body: `> <@casey:example.org> https://matrix.to/#/${remote}/$notes\n\nSee ${permalink}`,
    });
    expect(read()[0]?.evidence.map(({ kind }) => kind)).toEqual(['manual']);
    text('$later', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$notes' } }, remote);
    expect(read()[0]?.evidence).toMatchObject([
      { kind: 'manual' },
      { kind: 'reference', here: '$mention', there: '$later' },
    ]);
    expect(read(notes)[0]?.evidence[1]).toMatchObject({
      here: '$later',
      there: '$mention',
      outgoing: false,
    });
    put({
      type: 'm.room.message',
      event_id: '$edit',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: '* removed',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$mention' },
        'm.new_content': { msgtype: 'm.text', body: 'removed' },
      },
    });
    expect(read()[0]?.evidence.map(({ kind }) => kind)).toEqual(['manual']);
    redact('$edit');
    expect(read()[0]?.evidence).toHaveLength(2);
    redact('$mention');
    expect(read()[0]?.evidence.map(({ kind }) => kind)).toEqual(['manual']);
  });

  it('requires a readable root and exact reply, even when the SDK exposes a failed message', async () => {
    const { index, put, read, rooms, event } = setup();
    const rootData = {
      type: 'm.room.message',
      event_id: '$encryptedRoot',
      content: { msgtype: 'm.text', body: 'Readable root' },
    };
    const anchorData = {
      type: 'm.room.message',
      event_id: '$encryptedAnchor',
      content: {
        msgtype: 'm.text',
        body: 'Readable reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootData.event_id },
      },
    };
    const root = rooms[0]!.addKnownEvent(event(encrypt(rootData)));
    const anchor = rooms[0]!.addKnownEvent(event(encrypt(anchorData)));
    await Promise.all([decrypt(root), decrypt(anchor)]);
    index.record(root);
    index.record(anchor);
    put({
      ...fixture.sameRoomOrigin,
      content: {
        ...fixture.sameRoomOrigin.content,
        'io.mindroom.origin': { v: 1, thread_id: rootData.event_id, event_id: anchorData.event_id },
      },
    });
    const source = { roomId: local, threadId: rootData.event_id };
    expect([...index.roots(local)]).not.toContain(root);
    expect(read(source)).toEqual([]);

    // An exact lookup can decrypt a detached copy before the SDK's own copy recovers.
    const readableRoot = event(encrypt(rootData));
    await decrypt(readableRoot, rootData);
    index.record(readableRoot);
    expect(index.root(source)).toBe(readableRoot);
    expect(read(source)).toEqual([]);
    await decrypt(anchor, anchorData);
    index.record(anchor);
    expect(read(source)).toMatchObject([{ evidence: [{ here: anchorData.event_id }] }]);
    await decrypt(root, rootData);
    index.record(root);
    expect(index.root(source)).toBe(root);
  });

  it('loads an unindexed card root by ID without opening or hydrating an SDK thread', async () => {
    const { mx, index, rooms } = setup();
    const room = rooms[0]!;
    const threadId = '$overviewRoot';
    const endpoint = { roomId: room.roomId, threadId };
    expect(index.root(endpoint)).toBeUndefined();
    const get = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue({
      origin_server_ts: 1,
      sender: author,
      event_id: threadId,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Restored card' },
    });
    const controller = new AbortController();
    const { loadExact } = createThreadLinkHistoryReader(mx, room, controller.signal);
    try {
      await loadExact(threadId);
      await loadExact(threadId);
      expect(get).toHaveBeenCalledExactlyOnceWith(room.roomId, threadId, {
        abortSignal: controller.signal,
        localTimeoutMs: 8_000,
      });
      expect(index.root(endpoint)?.getContent().body).toBe('Restored card');
      expect(room.findEventById(threadId)).toBeUndefined();
    } finally {
      controller.abort();
    }
  });

  it('keeps an unchecked anchor but uses only an independently confirmed preview revision', async () => {
    const { mx, index, event, rooms, redact } = setup();
    const room = rooms[0]!;
    const original = event({
      event_id: '$pointOnly',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Old plaintext' },
    });
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(original.event);
    const visit = new AbortController();
    try {
      await createThreadLinkHistoryReader(mx, room, visit.signal).loadExact('$pointOnly');
      const anchor = index.event(local, '$pointOnly')!;
      expect(index.locate(local, '$pointOnly')).toMatchObject({ threadId: '$pointOnly' });
      expect(index.currentContent(local, anchor).body).toBeUndefined();
      const edit = (id: string, ts: number, body: string) =>
        event({
          event_id: id,
          origin_server_ts: ts,
          type: 'm.room.message',
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: '$pointOnly' },
            'm.new_content': { msgtype: 'm.text', body },
          },
        });
      index.record(edit('$confirmed', 2, 'Confirmed edit'));
      const unchecked = edit('$unverified', 3, 'Unverified replacement');
      markUncheckedLinkEvent(unchecked.event);
      anchor.makeReplaced(unchecked);
      expect(index.currentContent(local, anchor).body).toBe('Confirmed edit');
      redact('$confirmed');
      expect(index.currentContent(local, anchor).body).toBeUndefined();
      index.record(original);
      expect(index.currentContent(local, index.event(local, '$pointOnly')!).body).toBe(
        'Old plaintext'
      );
    } finally {
      visit.abort();
    }
  });

  it.each(['open', 'aborted', 'left'] as const)(
    'reacts to late keys from a detached relations page only while the visit is valid (%s)',
    async (visit) => {
      const { mx, index, put, read, rooms } = setup();
      const [first, second] = fixture.manualHalves;
      put(second!);
      const controller = new AbortController();
      const room = rooms[0]!;
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
        chunk: [encrypt(first!)],
      });
      let copy: MatrixEvent | undefined;
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation((event) => {
        copy = event;
        return decrypt(event);
      });
      try {
        primeThreadLinks(mx, room, planning.threadId, controller.signal);
        // Wait for the failed attempt to finish and the detached listener to be installed.
        await vi.waitFor(() => expect(copy?.isDecryptionFailure()).toBe(true));
        expect(read()).toEqual([]);
        if (visit === 'aborted') controller.abort();
        if (visit === 'left') {
          room.updateMyMembership('leave');
          index.forgetRoom(local);
          room.updateMyMembership('join');
          index.record(
            new MatrixEvent({
              room_id: local,
              sender: author,
              event_id: planning.threadId,
              type: 'm.room.message',
              content: { msgtype: 'm.text', body: 'Root in a new visit' },
            })
          );
        }
        await decrypt(copy!, first);
        if (visit === 'open') {
          expect(read()).toMatchObject([{ other: notes, evidence: [{ kind: 'manual' }] }]);
        } else expect(read()).toEqual([]);
        expect(relations).toHaveBeenCalledTimes(1);
      } finally {
        controller.abort();
      }
    }
  );

  it.each(['org.matrix.msc3381.poll.start', 'm.poll.start', 'm.sticker'])(
    'resolves a visible %s reply as an anchor without treating it as link evidence',
    (type) => {
      const { index, put, read, text } = setup();
      put({
        type,
        room_id: remote,
        event_id: '$anchor',
        content: {
          body: `Not a message link to https://matrix.to/#/${local}/${planning.threadId}`,
          'm.relates_to': { rel_type: 'm.thread', event_id: notes.threadId },
        },
      });
      expect(read(notes)).toEqual([]);
      text('$ref', {
        body: `See https://matrix.to/#/${remote}/$anchor`,
        'm.relates_to': { rel_type: 'm.thread', event_id: planning.threadId },
      });
      expect(read()).toMatchObject([
        { other: notes, evidence: [{ there: '$anchor', outgoing: true }] },
      ]);
      expect(index.locate(remote, '$anchor')).toEqual({ ...notes, eventId: '$anchor' });
    }
  );

  it('updates both backlinks and the picker catalogue when blocking or unblocking a sender', async () => {
    const { mx, index, put, read } = setup();
    const sender = '@visitor:example.org';
    const stopHistory = recordThreadLinkHistory(mx);
    const root = '$visitorsNotes';
    const catalogue = vi.fn();
    const stopCatalogue = index.subscribeCatalogue(catalogue);
    const setBlocked = (blocked: boolean) => {
      const data = new MatrixEvent({
        type: 'm.ignored_user_list',
        content: { ignored_users: blocked ? { [sender]: {} } : {} },
      });
      mx.store.storeAccountDataEvents([data]);
      mx.emit(ClientEvent.AccountData, data, undefined);
    };
    try {
      put({
        type: 'm.room.message',
        event_id: root,
        sender,
        content: { msgtype: 'm.text', body: 'An unrelated root' },
      });
      put({
        type: 'm.room.message',
        event_id: '$mentionFromVisitor',
        sender,
        content: {
          msgtype: 'm.text',
          body: `See https://matrix.to/#/${remote}/${notes.threadId}`,
          'm.relates_to': { rel_type: 'm.thread', event_id: planning.threadId },
        },
      });
      await Promise.resolve();
      expect(read(notes)).toMatchObject([
        { other: planning, evidence: [{ there: '$mentionFromVisitor' }] },
      ]);
      expect([...index.roots(local)].map((event) => event.getId())).toContain(root);
      catalogue.mockClear();
      setBlocked(true);
      await Promise.resolve();
      expect(index.connections(notes)).toEqual([]);
      expect([...index.roots(local)].map((event) => event.getId())).not.toContain(root);
      expect(catalogue).toHaveBeenCalledTimes(1);
      catalogue.mockClear();
      setBlocked(false);
      await Promise.resolve();
      expect(index.connections(notes)).toMatchObject([{ other: planning }]);
      expect([...index.roots(local)].map((event) => event.getId())).toContain(root);
      expect(catalogue).toHaveBeenCalledTimes(1);
    } finally {
      stopCatalogue();
      stopHistory();
    }
  });

  it('does not restore an anchor from a cache page that settles after client close', async () => {
    const { mx, index, event } = setup();
    onClientClose(mx, recordThreadLinkHistory(mx));
    expect(index.root(planning)).toBeDefined();
    const cached = event(
      markUncheckedLinkEvent({
        event_id: planning.threadId,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Planning' },
      })
    );
    const pending = Promise.resolve([cached]).then((page) => page.forEach(index.record));
    closeClient(mx);
    await pending;
    expect(index.root(planning)).toBeUndefined();
  });

  it('withdraws a departed room, even when a late read still contains its root and halves', () => {
    const { put, text, read, index, rooms } = setup();
    fixture.manualHalves.forEach(put);
    expect(read()).toHaveLength(1);
    rooms[1]!.updateMyMembership('leave');
    index.forgetRoom(remote);
    text(notes.threadId, {}, remote);
    fixture.manualHalves.forEach(put);
    expect(read()).toEqual([]);
  });
});

describe('evidence owners and ambiguity', () => {
  it('uses the newest valid replacement on successive detached copies of a reply', () => {
    const { index, rooms, event, read, redact } = setup();
    const id = '$unplacedReply';
    const mention = `See https://matrix.to/#/${remote}/${notes.threadId}`;
    const original = event({
      event_id: id,
      type: 'm.room.message',
      content: {
        msgtype: 'm.text',
        body: mention,
        'm.relates_to': { rel_type: 'm.thread', event_id: planning.threadId },
      },
    });
    const edit = (editId: string, ts: number, body: string, target = id) =>
      event({
        event_id: editId,
        type: 'm.room.message',
        origin_server_ts: ts,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: target },
          'm.new_content': { msgtype: 'm.text', body },
        },
      });
    const withEdit = (replacement: MatrixEvent) =>
      event({ ...original.event, unsigned: { 'm.relations': { 'm.replace': replacement.event } } });
    index.record(original);
    expect(read(notes)).toMatchObject([{ evidence: [{ kind: 'reference', there: id }] }]);

    // The history refresh supplies the new bundle, but still has not placed the reply in the SDK.
    const newest = withEdit(edit('$z', 2, 'Reference removed'));
    expect(rooms[0]!.findEventById(id)).toBeUndefined();
    index.record(newest);
    expect(read(notes)).toEqual([]);

    index.record(withEdit(edit('$a', 2, mention)));
    index.record(original);
    index.record(withEdit(edit('$wrongTarget', 3, mention, '$anotherReply')));
    index.record(original);
    expect(read(notes)).toEqual([]);

    index.record(edit('$live', 4, mention));
    expect(read(notes)).toMatchObject([{ evidence: [{ kind: 'reference', there: id }] }]);
    redact('$live');
    expect(read(notes)).toEqual([]);
    redact(id);
    index.record(newest);
    expect(index.event(local, id)).toBeUndefined();
  });

  it('reuses SDK-owned copies and bounds detached messages during long sessions', () => {
    const { index, rooms, event, text } = setup();
    const room = rooms[0]!;
    const placed = room.addKnownEvent(
      event({
        type: 'm.room.message',
        event_id: '$placed',
        content: { msgtype: 'm.text', body: 'SDK-owned' },
      })
    );
    index.record(placed);
    index.record(event({ ...placed.event }));
    expect(index.event(local, '$placed')).toBe(placed);
    text('$earlyDetached');
    for (let i = 0; i < 2048; i += 1) text(`$ordinary-${i}`);
    expect(index.event(local, '$earlyDetached')).toBeUndefined();
    expect(index.event(local, '$ordinary-2047')).toBeDefined();
    expect(index.event(local, '$placed')).toBe(placed);
    room.forgetKnownEvent('$placed');
    expect(index.event(local, '$placed')).toBeUndefined();
  });

  it('does not show an ID paired with three distinct roots, or accept a tombstone from elsewhere', () => {
    const { put, read, text, redact } = setup();
    fixture.manualHalves.forEach(put);
    text('$unrelated');
    put({
      ...fixture.unlink,
      room_id: local,
      content: {
        ...fixture.unlink.content,
        'm.relates_to': { rel_type: 'm.reference', event_id: '$unrelated' },
      },
    });
    expect(read()).toHaveLength(1);
    put({
      ...fixture.manualHalves[0]!,
      event_id: '$extra',
      content: {
        ...fixture.manualHalves[0]!.content,
        'm.relates_to': { rel_type: 'm.reference', event_id: '$unrelated' },
      },
    });
    expect(read()).toEqual([]);
    redact('$extra');
    expect(read()).toHaveLength(1);
  });

  it('parses a plain Matrix URI, not a wire array shaped like parsed references', () => {
    const { put, text, read } = setup();
    put({
      type: 'm.room.message',
      event_id: '$notAParsedCitation',
      content: [{ roomIdOrAlias: remote, eventId: notes.threadId }],
    });
    expect(read(notes)).toEqual([]);

    text('$citation', { body: `See matrix:roomid/${remote.slice(1)}/e/notes.` });
    expect(read(notes)).toMatchObject([
      { other: { threadId: '$citation' }, evidence: [{ kind: 'reference', there: '$citation' }] },
    ]);
  });

  it('honors originals through edits but never counts reply fallback or non-message references', () => {
    const { put, read, text } = setup();
    const href = `https://matrix.to/#/${remote}/$notes`;
    put(fixture.sameRoomOrigin);
    put({
      type: 'm.room.message',
      event_id: '$rename',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: '* An updated title',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$started' },
        'm.new_content': { msgtype: 'm.text', body: 'An updated title' },
      },
    });
    text('$quoted', {
      format: 'org.matrix.custom.html',
      formatted_body: `<mx-reply><a href="${href}">quoted</a></mx-reply><p>Looks good</p>`,
    });
    text('$html', {
      format: 'org.matrix.custom.html',
      formatted_body: `<p><a href="${href}">Open the notes</a></p>`,
    });
    expect(read()).toMatchObject([{ evidence: [{ kind: 'started', there: '$started' }] }]);
    expect(read(notes)).toMatchObject([
      { other: { threadId: '$html' }, evidence: [{ kind: 'reference', there: '$html' }] },
    ]);
  });
});
