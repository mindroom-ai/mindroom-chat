import { describe, expect, it, vi } from 'vitest';
import { createClient, MatrixClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { DecryptionError, type CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { keepBundledEditsInTheirRoom } from '../../matrix/client/bundledEditRoom';
import { installEventContentGuard } from '../../matrix/protocol/untrustedContent';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import {
  applyThreadOverviewCachedMetadataUpdates,
  type ThreadOverviewCachedMetadataUpdate,
} from './threadOverviewCacheMetadata';
import type { CachedThreadEventPage } from '../../event-store/cache/db/cacheStoreThreadReads';
import {
  resolveCachedOverviewUpdate,
  resolveFetchedRelationOverviewUpdate,
} from './threadOverviewCacheHydration';
import { mapCachedPagesForOverview } from './threadOverviewCachedReplay';
import { buildCompactThreadCardViewModelFromRecord } from './compactThreadCardViewModel';

// Regression (P3-webkit-cards-F010): after a reload, the cards of an encrypted room's older threads
// previewed the person's question instead of the helper's reply. The server bundles no previews for
// encrypted rooms and the thread's summary names its title notice, so the card knows the reply only
// from the thread's events: the cached copies, which are ciphertext and decrypted after the pass
// had read them.

const ROOM = '!secure:example.org';
const ROOT = '$question';
const HELPER = '@mindroom_helper:example.org';

const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: ROOT } };

const encrypted = (eventId: string, ts: number): IEvent => ({
  type: 'm.room.encrypted',
  event_id: eventId,
  room_id: ROOM,
  sender: HELPER,
  origin_server_ts: ts,
  unsigned: {},
  content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: eventId, ...inThread },
});

/** What each cached event decrypts to: the helper's reply, then its title notice. */
const clear: Record<string, { type: string; content: Record<string, unknown> }> = {
  $reply: {
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'word1 word2', ...inThread },
  },
  $title: {
    type: 'm.room.message',
    content: {
      msgtype: 'm.notice',
      body: 'Release notes',
      'io.mindroom.thread_summary': { version: 1, summary: 'Release notes' },
      ...inThread,
    },
  },
};

const page: CachedThreadEventPage = {
  events: [encrypted('$reply', 2), encrypted('$title', 3)],
  hasMoreBefore: false,
};

const room = {
  roomId: ROOM,
  hasEncryptionStateEvent: () => true,
  findEventById: () => undefined,
  getThread: () => null,
  getMember: () => null,
  getUnfilteredTimelineSet: () => ({ relations: { getChildEventsForEvent: () => undefined } }),
} as unknown as Room;

/** A client whose decryption, like the real one, finishes after the event was mapped. */
const client = () =>
  ({
    getEventMapper: () => (raw: IEvent) => new MatrixEvent(raw),
    decryptEventIfNeeded: async (event: MatrixEvent) => {
      await Promise.resolve();
      Object.assign(event, { clearEvent: clear[event.getId() ?? ''] });
    },
  }) as unknown as MatrixClient;

const readPreview = (mapper: (raw: IEvent) => MatrixEvent) =>
  resolveCachedOverviewUpdate({
    rootId: ROOT,
    room,
    mapper,
    cachedPage: page,
  });

describe("an encrypted room's cached thread pages", () => {
  it('give the card the reply once they decrypted', async () => {
    const mx = client();
    // Read as they are mapped, the copies are still ciphertext.
    expect(readPreview(mx.getEventMapper())?.reply?.text).toBeUndefined();

    const mapper = await mapCachedPagesForOverview(
      mx,
      room,
      new Map([[ROOT, page]]),
      new AbortController().signal
    );
    const update = readPreview(mapper);
    expect(update?.reply?.text).toBe('word1 word2');
    expect(update?.reply?.senderId).toBe(HELPER);
  });

  it.each(['detached', 'held', 'redacted'] as const)(
    'replays a bundled edit (%s)',
    async (mode) => {
      const userId = '@reader:example.org';
      const mx = createClient({ baseUrl: 'https://example.org', userId });
      const room = new Room(ROOM, mx, userId);
      mx.store.storeRoom(room);
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      installEventContentGuard();
      keepBundledEditsInTheirRoom(mx);

      const placeholder = encrypted('$reply', 2);
      const editContent = { msgtype: 'm.text', body: 'The release notes are ready.' };
      const replaces = { 'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' } };
      const finalEdit = { ...encrypted('$final', 3), room_id: undefined };
      finalEdit.content = { ...finalEdit.content, ...replaces };
      const cachedPage: CachedThreadEventPage = {
        rootEvent: { ...encrypted(ROOT, 1), sender: userId, content: { ciphertext: ROOT } },
        events: [
          { ...placeholder, unsigned: { 'm.relations': { 'm.replace': finalEdit } } },
          encrypted('$title', 4),
        ],
        hasMoreBefore: false,
      };
      const live = new MatrixEvent(placeholder);
      if (mode === 'held') await room.addLiveEvents([live], { addToState: false });
      if (mode === 'redacted') room.redactedBundledEdits.add('$final');
      expect(room.findEventById('$reply')).toBe(mode === 'held' ? live : undefined);

      const decryptEvent: CryptoBackend['decryptEvent'] = async (event) => {
        if (event.getId() === '$final') {
          // Only the bundled edit needs longer than the ordinary page events.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (event.getRoomId() !== ROOM) throw new Error('Missing room context');
          return {
            clearEvent: {
              type: 'm.room.message',
              content: { ...editContent, 'm.new_content': editContent, ...replaces },
            },
          };
        }
        if (event.getId() === '$title') return { clearEvent: clear.$title! };
        const content =
          event.getId() === ROOT
            ? { msgtype: 'm.text', body: 'What changed?' }
            : { msgtype: 'm.text', body: '', ...inThread };
        return { clearEvent: { type: 'm.room.message', content } };
      };
      Object.assign(mx, { cryptoBackend: { decryptEvent } });

      const mapper = await mapCachedPagesForOverview(
        mx,
        room,
        new Map([[ROOT, cachedPage]]),
        new AbortController().signal
      );
      const update = resolveCachedOverviewUpdate({ rootId: ROOT, room, mapper, cachedPage })!;
      const history = applyThreadOverviewCachedMetadataUpdates(room, new Map(), [update]).get(ROOT);
      const record = buildThreadRecord({
        room,
        threadRootId: ROOT,
        history,
        summaryInfo: update.summaryCandidates?.[0],
      });
      const card = buildCompactThreadCardViewModelFromRecord({
        record,
        room,
        mx,
        useAuthentication: false,
      });
      expect(card.titleText).toBe('Release notes');
      expect(card.previewText).toBe(
        mode === 'redacted' ? 'What changed?' : `${HELPER}: ${editContent.body}`
      );
      expect(room.findEventById('$final')).toBeUndefined();
      expect(live.getType()).toBe('m.room.encrypted');
    }
  );

  it('keeps localized failure labels on a history-only card without retaining preview text', async () => {
    const mx = new MatrixClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    const empty = new Room(ROOM, mx, '@reader:example.org');
    vi.spyOn(empty, 'hasEncryptionStateEvent').mockReturnValue(true);
    const cachedPage = {
      rootEvent: {
        ...encrypted(ROOT, 1),
        content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
      },
      events: [encrypted('$reply', 2)],
      hasMoreBefore: false,
    };
    const crypto = {
      decryptEvent: vi
        .fn()
        .mockRejectedValue(
          new DecryptionError(DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP, 'Unavailable')
        ),
    };
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation((event) =>
      event.attemptDecryption(crypto as never)
    );
    const mapper = await mapCachedPagesForOverview(
      mx,
      empty,
      new Map([[ROOT, cachedPage]]),
      new AbortController().signal
    );
    const update = resolveCachedOverviewUpdate({ room: empty, rootId: ROOT, mapper, cachedPage })!;
    const merge = (...updates: ThreadOverviewCachedMetadataUpdate[]) =>
      applyThreadOverviewCachedMetadataUpdates(empty, new Map(), updates).get(ROOT)!;
    const history = merge(update);
    expect(history.root?.text).toBeUndefined();
    expect(history.reply?.text).toBeUndefined();
    const { presentation } = buildThreadRecord({ room: empty, threadRootId: ROOT, history });
    expect(presentation).toMatchObject({
      rootPreviewText: 'Encrypted message',
      rootPreviewLocalization: { kind: 'encrypted' },
      latestReplyPreviewText: 'Encrypted message',
      latestReplyPreviewLocalization: { kind: 'encrypted' },
      lastSenderId: HELPER,
    });
    expect(presentation.rootSource).toBeUndefined();
    expect(presentation.replySource).toBeUndefined();

    // A later separator has no core preview, whether read together or on another page.
    const separator = new MatrixEvent({
      ...encrypted('$separator', 3),
      type: 'm.room.message',
      content: { ...inThread, msgtype: 'm.text', body: '---' },
    });
    const observe = (...events: MatrixEvent[]) =>
      resolveFetchedRelationOverviewUpdate({ room: empty, rootId: ROOT, events });
    const later = observe(separator);
    expect.soft(later.reply).toBeUndefined();
    expect.soft(observe(mapper(cachedPage.events[0]!), separator).reply).toEqual(history.reply);
    const card = buildThreadRecord({
      room: empty,
      threadRootId: ROOT,
      history: merge(update, later),
    });
    expect(card.presentation.latestReplyPreviewText).toBe('Encrypted message');

    // A failed copy never erases a readable root or a clearing edit of an earlier reply.
    const readable = {
      rootId: ROOT,
      root: { eventId: ROOT, senderId: HELPER, text: 'Herb garden' },
      reply: { eventId: '$earlier', ts: 1, edit: { eventId: '$clear', ts: 3 } },
    };
    for (const row of [merge(readable, update), merge(update, readable)]) {
      expect(row.root).toEqual(readable.root);
      expect(row.reply).toEqual(readable.reply);
    }
  });

  it('are read as they are in a room without encryption', async () => {
    const mx = client();
    const unencrypted = { ...room, hasEncryptionStateEvent: () => false } as unknown as Room;
    const mapper = await mapCachedPagesForOverview(
      mx,
      unencrypted,
      new Map([[ROOT, page]]),
      new AbortController().signal
    );
    expect(mapper(encrypted('$reply', 2)).getType()).toBe('m.room.encrypted');
  });
});
