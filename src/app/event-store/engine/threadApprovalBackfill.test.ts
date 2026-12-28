import {
  ConnectionError,
  createClient,
  MatrixError,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { describe, expect, it, vi } from 'vitest';
import { createBackfillScheduler } from './backfillScheduler';
import { enqueueThreadApprovalBackfill } from './threadApprovalBackfill';
import { collectThreadApprovals } from '../../matrix/protocol/threadApprovalModel';

const roomId = '!room:example.org';
const threadId = '$thread';
const original = {
  room_id: roomId,
  event_id: '$approval',
  sender: '@router:example.org',
  type: 'io.mindroom.tool_approval',
  origin_server_ts: 1,
  content: {
    approval_id: 'one',
    tool_name: 'invite',
    agent_name: 'assistant',
    arguments: { user: 'Jamie' },
    status: 'pending',
    requested_at: '2026-09-12T12:00:00Z',
    expires_at: '2999-09-12T12:00:00Z',
    thread_id: threadId,
  },
} as unknown as IEvent;
const cardOf = (type: string) => ({
  ...original,
  type,
  content: {
    ...original.content,
    'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
    ...(type === 'm.room.message' && { msgtype: 'm.notice', 'io.mindroom.tool_approval': true }),
  },
});
const decisionOf = (card: ReturnType<typeof cardOf>) => ({
  ...card,
  event_id: '$decision',
  origin_server_ts: 2,
  content: {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: '$approval' },
    'm.new_content': { ...card.content, status: 'approved' },
  },
});
const ordinaryReply = (eventId: string) =>
  new MatrixEvent({
    ...original,
    event_id: eventId,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'A reply',
      'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
    },
  });
const setup = () => {
  const mx = createClient({ baseUrl: 'https://matrix.example.org' });
  const room = new Room(roomId, mx, '@alice:example.org');
  mx.store.storeRoom(room);
  return { mx, room, scheduler: createBackfillScheduler({ mx }) };
};

const redacted = (value: typeof original) => ({
  ...value,
  content: {},
  unsigned: {
    redacted_because: {
      event_id: `$redact-${value.event_id}`,
      room_id: roomId,
      type: 'm.room.redaction',
      sender: value.sender,
      content: {},
      redacts: value.event_id,
    } as IEvent,
  },
});
const senderIgnored = () => new MatrixError({ errcode: 'M_SENDER_IGNORED' }, 404);

it('gives a discovery asked while a repair of the thread runs its own result', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_roomId, target) => ({
    chunk: target === threadId ? [original] : [],
  }));

  // One provider of the thread repairs an approval it holds; another, mounting, discovers.
  const repair = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, [
    new MatrixEvent(original),
  ]);
  const discovery = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);

  const [repaired, discovered] = await Promise.all([repair, discovery]);
  expect(repaired.events.map((event) => event.getId())).toEqual([]);
  expect(discovered.events.map((event) => event.getId())).toEqual(['$approval']);
});

it.each([false, true])(
  'refreshes an omitted retained origin to recover a missed redaction (after ignored: %s)',
  async (afterIgnored) => {
    const { mx, scheduler } = setup();
    const retained = new MatrixEvent(original);
    const ignored = new MatrixEvent({
      ...original,
      event_id: '$ignored',
      sender: '@muted:example.org',
    });
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async (_room, id) => {
      if (id === '$ignored') throw senderIgnored();
      return redacted(original);
    });
    const result = await enqueueThreadApprovalBackfill(
      mx,
      scheduler,
      roomId,
      threadId,
      undefined,
      afterIgnored ? [ignored, retained] : [retained]
    );
    expect(result.error).toBeUndefined();
    expect(fetch).toHaveBeenCalledWith(roomId, '$approval', {
      abortSignal: expect.any(AbortSignal),
    });
    expect(result.events.map((event) => [event.getId(), event.isRedacted()])).toEqual([
      ['$approval', true],
    ]);
    expect(collectThreadApprovals([retained, ...result.events], roomId, threadId)).toEqual([]);
  }
);

it('refreshes an omitted retained edit without fetching unrelated origins during targeted repair', async () => {
  const { mx, scheduler } = setup();
  const retained = new MatrixEvent(original);
  const rawEdit = {
    ...original,
    event_id: '$edit',
    content: {
      ...original.content,
      'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
      'm.new_content': { ...original.content, status: 'approved' },
    },
  };
  const edit = new MatrixEvent(rawEdit);
  retained.makeReplaced(edit);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(redacted(rawEdit));
  const result = await enqueueThreadApprovalBackfill(
    mx,
    scheduler,
    roomId,
    threadId,
    [retained],
    [retained, edit]
  );
  expect(fetch.mock.calls.map((call) => call.slice(0, 2))).toEqual([[roomId, '$edit']]);
  expect(
    collectThreadApprovals([retained, edit, ...result.events], roomId, threadId)[0]!.approval.status
  ).toBe('pending');
});

it('does not infer deletions or refresh omissions when discovery fails partway', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'fetchRelations').mockRejectedValue(new Error('Offline'));
  const fetch = vi.spyOn(mx, 'fetchRoomEvent');
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, undefined, [
    new MatrixEvent(original),
  ]);
  expect(result.error).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['relations', 'by ID'])(
  'rejects without a connection (%s) so the caller can wait for reconnect',
  async (request) => {
    const { mx, scheduler } = setup();
    const error = new ConnectionError('fetch failed');
    const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    if (request === 'relations') relations.mockRejectedValue(error);
    else vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(error);
    await expect(
      enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, undefined, [
        new MatrixEvent(original),
      ])
    ).rejects.toBe(error);
  }
);

describe('thread approval backfill', () => {
  it.each(['io.mindroom.tool_approval', 'm.room.message'])(
    'drains empty pages and repairs a decision outside the timeline (%s)',
    async (type) => {
      const { mx, scheduler } = setup();
      const card = cardOf(type);
      const edit = decisionOf(card);
      const fetch = vi
        .spyOn(mx, 'fetchRelations')
        .mockResolvedValueOnce({ chunk: [], next_batch: 'next' })
        .mockResolvedValueOnce({
          chunk: [
            card,
            {
              ...card,
              event_id: '$text',
              type: 'm.room.message',
              content: { msgtype: 'm.text', body: 'Plain reply' },
            },
          ],
        })
        .mockResolvedValueOnce({ chunk: [edit] });
      const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
      expect(result.error).toBeUndefined();
      expect(fetch.mock.calls.map((call) => [call[1], call[3], call[4]?.from])).toEqual([
        [threadId, null, undefined],
        [threadId, null, 'next'],
        ['$approval', type, undefined],
      ]);
      expect(collectThreadApprovals(result.events, roomId, threadId)[0]!.approval.status).toBe(
        'approved'
      );
      expect(result.repairedEventIds).toEqual(['$approval']);
    }
  );
  it.each(['io.mindroom.tool_approval', 'm.room.message'])(
    'settles a plaintext %s card with a decision encrypted after room encryption was enabled',
    async (type) => {
      const { mx, room, scheduler } = setup();
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const card = cardOf(type);
      const decision = decisionOf(card);
      const encrypted = {
        ...decision,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': decision.content['m.relates_to'], ciphertext: 'test' },
      };
      const fetch = vi
        .spyOn(mx, 'fetchRelations')
        .mockImplementation(async (_room, target, _, wire) => ({
          chunk:
            target === threadId
              ? [card]
              : wire === 'm.room.encrypted'
                ? [
                    encrypted,
                    { ...encrypted, event_id: '$other-sender', sender: '@other:example.org' },
                    { ...encrypted, event_id: '$other-type' },
                    {
                      ...encrypted,
                      event_id: '$other-target',
                      content: {
                        ...encrypted.content,
                        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$wrong' },
                      },
                    },
                  ]
                : [],
        }));
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
        if (!event.isEncrypted()) return;
        await event.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: {
              type: event.getId() === '$other-type' ? 'm.reaction' : decision.type,
              content: decision.content,
            },
          }),
        } as unknown as CryptoBackend);
      });
      const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
      expect(fetch.mock.calls.map((call) => [call[1], call[3]])).toEqual([
        [threadId, null],
        ['$approval', type],
        ['$approval', 'm.room.encrypted'],
      ]);
      expect(result.events.map((event) => event.getId())).toEqual(['$approval', '$decision']);
      expect(result.events[1]!.getWireType()).toBe('m.room.encrypted');
      expect(result.repairedEventIds).toEqual(['$approval']);
      expect(collectThreadApprovals(result.events, roomId, threadId)[0]!.wireStatus).toBe(
        'approved'
      );
    }
  );

  it.each([false, true])(
    'recovers a missed notice redaction from complete thread rows (also retained: %s)',
    async (alsoRetained) => {
      const { mx, scheduler } = setup();
      const card = cardOf('m.room.message');
      const cached = new MatrixEvent(card);
      const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
      const byId = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(redacted(card));
      const result = await enqueueThreadApprovalBackfill(
        mx,
        scheduler,
        roomId,
        threadId,
        undefined,
        alsoRetained ? [cached] : [],
        { loadedReplies: [cached, ordinaryReply('$reply')] }
      );
      expect(collectThreadApprovals([cached, ...result.events], roomId, threadId)).toEqual([]);
      expect(result.error).toBeUndefined();
      expect(result.repairedEventIds).toEqual([]);
      expect(byId.mock.calls.map((call) => call.slice(0, 2))).toEqual([[roomId, '$approval']]);
      expect(relations.mock.calls.map((call) => [call[1], call[3]])).toEqual([
        [threadId, 'io.mindroom.tool_approval'],
      ]);
    }
  );

  it('only requests legacy relations for complete rows with no approvals', async () => {
    const { mx, scheduler } = setup();
    const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const byId = vi.spyOn(mx, 'fetchRoomEvent');
    const result = await enqueueThreadApprovalBackfill(
      mx,
      scheduler,
      roomId,
      threadId,
      undefined,
      [],
      {
        loadedReplies: Array.from({ length: 1001 }, (_, i) => ordinaryReply(`$reply-${i}`)),
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.events).toEqual([]);
    expect(byId).not.toHaveBeenCalled();
    expect(relations.mock.calls.map((call) => [call[1], call[3]])).toEqual([
      [threadId, 'io.mindroom.tool_approval'],
    ]);
  });

  it('discovers later notices and legacy approvals after an ignored cached notice', async () => {
    const { mx, scheduler } = setup();
    const card = cardOf('m.room.message');
    const notice = { ...card, content: { ...card.content, status: 'approved' } };
    const ignored = new MatrixEvent({
      ...notice,
      event_id: '$ignored',
      sender: '@muted:example.org',
    });
    const legacy = {
      ...original,
      event_id: '$legacy',
      content: { ...original.content, status: 'approved' },
    };
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [legacy] });
    vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async (_room, id) => {
      if (id === '$ignored') throw senderIgnored();
      return notice;
    });
    const result = await enqueueThreadApprovalBackfill(
      mx,
      scheduler,
      roomId,
      threadId,
      undefined,
      [],
      {
        loadedReplies: [ignored, new MatrixEvent(notice)],
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.events.map((event) => event.getId())).toEqual(['$approval', '$legacy']);
    expect(ignored.isRedacted()).toBe(false);
  });

  it('publishes a settled card from completed thread rows before legacy discovery', async () => {
    const { mx, scheduler } = setup();
    const card = cardOf('m.room.message');
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(card);
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [decisionOf(card)] })
      .mockResolvedValueOnce({ chunk: [] });
    const onEvents = vi.fn((batch: readonly MatrixEvent[]) => {
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(collectThreadApprovals(batch, roomId, threadId)[0]?.wireStatus).toBe('approved');
    });
    await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, undefined, [], {
      loadedReplies: [new MatrixEvent(card)],
      onEvents,
    });
    expect(fetch.mock.calls.map((call) => [call[1], call[3]])).toEqual([
      ['$approval', 'm.room.message'],
      [threadId, 'io.mindroom.tool_approval'],
    ]);
    expect(onEvents).toHaveBeenCalledOnce();
  });

  it('publishes settled approvals as each page is repaired, not after the last page', async () => {
    const { mx, scheduler } = setup();
    const card = cardOf('m.room.message');
    const onEvents = vi.fn<(batch: readonly MatrixEvent[]) => void>();
    vi.spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [card], next_batch: 'older' })
      .mockResolvedValueOnce({ chunk: [decisionOf(card)] })
      .mockImplementationOnce(async () => {
        const batch = onEvents.mock.calls[0]?.[0];
        expect(batch).toBeDefined();
        expect(collectThreadApprovals(batch!, roomId, threadId)[0]!.wireStatus).toBe('approved');
        return { chunk: [] };
      });
    const result = await enqueueThreadApprovalBackfill(
      mx,
      scheduler,
      roomId,
      threadId,
      undefined,
      [],
      { onEvents }
    );
    expect(result.error).toBeUndefined();
  });

  it('retains undecrypted events for late-key recovery instead of silently discarding them', async () => {
    const { mx, room, scheduler } = setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const encrypted = {
      ...original,
      type: 'm.room.encrypted',
      content: { ciphertext: 'waiting for keys' },
    };
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [encrypted] });
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue();
    const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.getType()).toBe('m.room.encrypted');
    expect(decrypt).toHaveBeenCalledWith(result.events[0]);
    expect(result.repairedEventIds).toEqual([]);
  });
  it('returns partial history with an error and never loops on repeated pagination tokens', async () => {
    const { mx, scheduler } = setup();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValue({
        chunk: [{ ...original, content: { ...original.content, status: 'approved' } }],
        next_batch: 'same',
      });
    const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    expect(result.error).toBeTruthy();
    expect(result.events.length).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('stops before another request after a running job is cancelled', async () => {
    const { mx, scheduler } = setup();
    let release!: (value: { chunk: (typeof original)[]; next_batch: string }) => void;
    const fetch = vi.spyOn(mx, 'fetchRelations').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const job = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    const outcome = job.catch(() => undefined);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    scheduler.abort(roomId, threadId, 'thread-approvals');
    release({ chunk: [original], next_batch: 'more' });
    await outcome;
    expect(fetch).toHaveBeenCalledOnce();
  });
});

it('retains the complete page when one unexpected decryption failure rejects', async () => {
  const { mx, room, scheduler } = setup();
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
  const encrypted = {
    ...original,
    event_id: '$encrypted',
    type: 'm.room.encrypted',
    content: { ciphertext: 'late keys' },
  };
  vi.spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce({ chunk: [original, encrypted] })
    .mockResolvedValue({ chunk: [] });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() === '$encrypted') throw new Error('Crypto unavailable');
  });
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
  expect(result.events.map((event) => event.getId())).toEqual(['$approval', '$encrypted']);
  expect(result.error).toContain('decrypt');
});

it('reports a missing room instead of claiming discovery or repair completed', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'getRoom').mockReturnValue(null);
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, [
    new MatrixEvent(original),
  ]);
  expect(result.repairedEventIds).toEqual([]);
  expect(result.error).toBeTruthy();
});
