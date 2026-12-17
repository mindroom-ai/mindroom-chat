import {
  ClientEvent,
  createClient,
  MatrixEvent,
  ReceiptType,
  ThreadEvent,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import {
  FeatureSupport,
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
  Thread,
} from 'matrix-js-sdk/lib/models/thread';
import { setReplacementRetentionPolicy } from 'matrix-js-sdk/lib/models/relations';
import { MemoryStore } from 'matrix-js-sdk/lib/store/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadSource } from '../../event-store/threads/threadRevision';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import {
  getLatestVisibleReply,
  getThreadReadState,
} from '../../event-store/threads/roomThreadList';
import {
  getBundledThreadPreviews,
  getRootThreadBundle,
} from '../../event-store/threads/threadBundledPreviews';
import {
  getBundledThreadLatestEventTs,
  getThreadLastActivityTs,
} from '../../event-store/threads/useThreadLastActivityTs';
import { getRoomActivityTimestamp } from '../../sidebar/room-nav/roomActivity';
import { getThreadStreamingReplies } from '../../event-store/threads/useThreadStreamingState';
import { buildCrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { readThreadSignals } from '../../threads/cross-room/threadSignals';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../protocol/toolApproval';
import { ORIGINAL_SENDER_KEY } from '../protocol/originalSender';
import { MINDROOM_SECRET_REQUEST_KEY } from '../protocol/secretRequest';
import {
  secretRequestEditContent,
  secretRequestPayload,
} from '../protocol/secretRequest.test.shared';
import { getFinishingEdit } from '../../event-store/threads/streamFinish';
import { getReleasableEdits } from '../room';
import {
  getRetainedThreadSummaryReply,
  getThreadSummaryReply,
  getThreadSummaryReplyThrough,
  keepUnopenedThreadEditsShown,
} from './unopenedThreadEdits';
import { defined } from '../../../test/utils/defined';

const roomId = '!room:example.org';
const agentId = '@agent:example.org';
const otherId = '@other:example.org';
const guestId = '@guest:elsewhere.org';
const rootId = '$root';

const message = (
  eventId: string,
  ts: number,
  content: Record<string, unknown>,
  sender = agentId
): IEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: { msgtype: 'm.text', ...content },
});
const root = (): IEvent => message(rootId, 1, { body: 'What changed in the build?' });
const reply = (): IEvent =>
  message('$reply', 100, {
    body: 'Thinking about it',
    'io.mindroom.stream_status': 'pending',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
const edit = (body: string, ts: number, status = 'streaming', sender = agentId): IEvent =>
  message(
    `$edit-${ts}`,
    ts,
    {
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body, 'io.mindroom.stream_status': status },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    },
    sender
  );
/** The thread's title notice, sent after its reply finished: the thread's newest event. */
const title = (ts: number): IEvent =>
  message(`$title-${ts}`, ts, {
    msgtype: 'm.notice',
    body: 'Build status',
    'io.mindroom.thread_summary': { version: 1, summary: 'Build status', message_count: 2 },
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
/** An edit as an encrypted room delivers it: only its relation is in the clear. */
const encryptedEdit = (ts: number): IEvent => ({
  event_id: `$edit-${ts}`,
  room_id: roomId,
  sender: agentId,
  type: 'm.room.encrypted',
  origin_server_ts: ts,
  unsigned: {},
  content: {
    algorithm: 'm.megolm.v1.aes-sha2',
    ciphertext: 'ciphertext',
    sender_key: 'sender-key',
    session_id: 'session',
    device_id: 'DEVICE',
    'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
  },
});
const redaction = (eventId: string, ts: number): IEvent => ({
  ...message(`$redaction-${ts}`, ts, {}),
  type: 'm.room.redaction',
  redacts: eventId,
  content: { redacts: eventId },
});
const withSummary = (latest: IEvent, latestReply?: IEvent): IEvent => ({
  ...root(),
  unsigned: {
    'm.relations': {
      'm.thread': {
        count: 1,
        current_user_participated: false,
        latest_event: latest,
        ...(latestReply && { 'io.mindroom.latest_reply': latestReply }),
      },
    },
  },
});
const membership = (userId: string): IEvent =>
  ({
    type: 'm.room.member',
    event_id: `$member-${userId}`,
    room_id: roomId,
    sender: userId,
    state_key: userId,
    origin_server_ts: 0,
    content: { membership: 'join' },
  }) as IEvent;

const quiet = () =>
  message(
    '$quiet',
    200,
    {
      msgtype: 'm.notice',
      body: 'Private draft',
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.quiet_progress': true,
      'io.mindroom.suppress_push': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    },
    '@mindroom_runner:example.org'
  );

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

const clients: MatrixClient[] = [];

/** A real SDK client against a fake homeserver whose /sync answers come from `deliver`. */
const fixture = (serverThread: () => IEvent[]) => {
  const requests: string[] = [];
  const pendingSyncs: unknown[] = [];
  const waitingSyncs: Array<(response: Response) => void> = [];
  let batch = 0;
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: otherId,
    accessToken: 'token',
    timelineSupport: true,
    store: new MemoryStore(),
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      requests.push(path);
      if (path.endsWith('/versions')) return json({ versions: ['v1.4'], unstable_features: {} });
      if (path.endsWith('/pushrules/')) return json({ global: {} });
      if (path.endsWith('/filter')) return json({ filter_id: 'filter' });
      if (path.endsWith('/capabilities')) return json({ capabilities: {} });
      if (path.endsWith('/sync')) {
        const next = pendingSyncs.shift();
        if (next) return json(next);
        return new Promise<Response>((resolve) => {
          waitingSyncs.push(resolve);
        });
      }
      if (path.endsWith('/messages')) return json({ chunk: [], start: 'start', end: 'end' });
      if (path.endsWith(`/event/${rootId}`)) return json(withSummary(reply()));
      const event = serverThread().find((candidate) =>
        path.endsWith(`/event/${candidate.event_id}`)
      );
      if (event) return json(event);
      if (path.includes(`/relations/${rootId}`)) return json({ chunk: serverThread() });
      throw new Error(`Unexpected request ${path}`);
    },
  });
  clients.push(mx);
  (mx as MatrixClient & { serverVersionsPromise?: Promise<unknown> }).serverVersionsPromise =
    Promise.resolve({ versions: ['v1.4'], unstable_features: {} });

  /** Answers the client's next /sync with these room events, as the server sends them. */
  const deliver = async (events: IEvent[]) => {
    batch += 1;
    const response = {
      next_batch: `batch-${batch}`,
      rooms: {
        join: {
          [roomId]: {
            state: { events: [membership(agentId), membership(otherId), membership(guestId)] },
            timeline: { events, prev_batch: 'before', limited: false },
            ephemeral: { events: [] },
            account_data: { events: [] },
          },
        },
      },
    };
    const waiting = waitingSyncs.shift();
    if (waiting) waiting(json(response));
    else pendingSyncs.push(response);
    await settle();
  };
  const start = async (keep = true) => {
    if (keep) keepUnopenedThreadEditsShown(mx, getBundledThreadPreviews);
    void mx.startClient({ threadSupport: true, lazyLoadMembers: true });
    await vi.waitFor(() => expect(waitingSyncs.length > 0 || pendingSyncs.length > 0).toBe(true));
    await settle();
  };
  const room = (): Room => mx.getRoom(roomId)!;
  const thread = (): Thread => room().getThread(rootId)!;
  /** What the thread's Compact card shows: its latest reply's preview and whether it streams. */
  const card = (cached?: ThreadSource) => {
    const record = buildThreadRecord({
      room: room(),
      threadRootId: rootId,
      history: { reply: cached },
    });
    return {
      preview: record.presentation.latestReplyPreviewText,
      streaming: getThreadStreamingReplies(room(), rootId).length > 0,
    };
  };
  const loadedThread = () => requests.some((path) => path.includes('/relations/'));
  return { mx, deliver, start, room, thread, card, loadedThread };
};

const indexForViewer = (f: ReturnType<typeof fixture>) =>
  buildCrossRoomThreadIndexEntry({ room: f.room(), threadRootId: rootId, currentUserId: otherId });

const threadNamespaces = [
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
];

describe('edits of unopened threads', () => {
  let support: [FeatureSupport, FeatureSupport, FeatureSupport];
  let namespaces: boolean[];
  beforeEach(() => {
    namespaces = threadNamespaces.map((value) => value.name === value.unstable);
    support = [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ];
  });
  afterEach(() => {
    clients.splice(0).forEach((mx) => mx.stopClient());
    [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ] = support;
    threadNamespaces.forEach((value, index) =>
      value.setPreferUnstable(defined(namespaces[index], 'a saved namespace preference'))
    );
    vi.restoreAllMocks();
  });

  /** A thread whose reply streams in: the root and the reply first, then the edits. */
  const streamingThread = async (keep = true) => {
    const f = fixture(() => [reply()]);
    await f.start(keep);
    await f.deliver([withSummary(reply()), reply()]);
    expect(f.card()).toEqual({ preview: 'Thinking about it', streaming: true });
    return f;
  };

  it('shows the newest edit of a streamed reply on its card without loading the thread', async () => {
    const f = await streamingThread();
    await f.deliver([edit('The build', 150), edit('The build passed.', 151)]);
    expect(f.card()).toEqual({ preview: 'The build passed.', streaming: true });

    await f.deliver([edit('The build passed. All 412 tests are green.', 152, 'completed')]);
    expect(f.card()).toEqual({
      preview: 'The build passed. All 412 tests are green.',
      streaming: false,
    });
    expect(f.thread().initialEventsFetched).toBe(false);
    expect(f.loadedThread()).toBe(false);
  });

  it('shows the edits of a reply the thread knows only from its root summary', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    // A thread listed with the room: its reply is only the root summary's latest event.
    await f.deliver([withSummary(reply())]);
    expect(f.card()).toEqual({ preview: 'Thinking about it', streaming: true });

    await f.deliver([edit('The build passed. All 412 tests are green.', 152, 'completed')]);
    expect(f.card()).toEqual({
      preview: 'The build passed. All 412 tests are green.',
      streaming: false,
    });
    expect(f.loadedThread()).toBe(false);
  });

  it('keeps editing a summary-only reply after an approval becomes the SDK summary', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    await f.deliver([withSummary(reply())]);
    const summary = getRetainedThreadSummaryReply(f.thread());
    expect(summary?.getId()).toBe('$reply');
    expect(f.thread().findEventById('$reply')).toBeUndefined();

    await f.deliver([
      {
        ...message('$approval', 150, {
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        }),
        type: MINDROOM_TOOL_APPROVAL_EVENT,
      },
      edit('Still checking.', 151),
    ]);
    expect(getThreadSummaryReply(f.thread())?.getId()).toBe('$approval');
    expect(getRetainedThreadSummaryReply(f.thread())).toBe(summary);
    expect(summary?.getContent().body).toBe('Still checking.');
    expect(f.loadedThread()).toBe(false);
  });

  it('shows a streamed edit over an older cached copy of the reply', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    await f.deliver([withSummary(reply())]);
    await f.deliver([edit('The build', 150)]);
    // The cache saved the reply before its first edit.
    expect(f.card({ eventId: '$reply', text: 'Thinking about it', ts: 100 })).toEqual({
      preview: 'The build',
      streaming: true,
    });
  });

  it('keeps the finished reply on the card when a title notice follows it', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    await f.deliver([withSummary(reply())]);
    await f.deliver([edit('The build', 150)]);
    // The last edit and the title come in one /sync answer: the title is now the thread's newest
    // event, and the SDK's summary no longer names the reply.
    await f.deliver([edit('The build passed.', 151, 'completed'), title(160)]);
    const finished = { preview: 'The build passed.', streaming: false };
    expect(f.card()).toEqual(finished);
    expect(f.card({ eventId: '$reply', text: 'Thinking about it', ts: 100 })).toEqual(finished);
    expect(f.loadedThread()).toBe(false);
  });

  it('keeps the finished reply on the card when a title notice comes in a later answer', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    await f.deliver([withSummary(reply())]);
    await f.deliver([edit('The build passed.', 151, 'completed')]);
    await f.deliver([title(160)]);
    const finished = { preview: 'The build passed.', streaming: false };
    expect(f.card()).toEqual(finished);
    expect(f.card({ eventId: '$reply', text: 'Thinking about it', ts: 100 })).toEqual(finished);
  });

  it('keeps agent attribution when a live title follows a standard bundled reply', async () => {
    const raw = reply();
    const latest = {
      ...raw,
      sender: '@mindroom_helper:example.org',
      content: { ...raw.content, [ORIGINAL_SENDER_KEY]: otherId },
    };
    const f = fixture(() => [latest]);
    await f.start();
    await f.deliver([withSummary(latest)]);
    expect(f.thread().events.map((event) => event.getId())).not.toContain('$reply');
    expect(f.thread().initialEventsFetched).toBe(false);
    expect(indexForViewer(f)).toMatchObject({ isInvolved: false, isForUser: true });

    await f.deliver([title(160)]);
    expect(f.thread().replyToEvent?.getId()).toBe('$title-160');
    expect(f.loadedThread()).toBe(false);
    expect(indexForViewer(f)).toMatchObject({ isInvolved: false, isForUser: true });
  });

  it('keeps the detached public reply through live quiet progress and an encrypted quiet-only refresh', async () => {
    const f = fixture(() => []);
    const fetchEvent = vi.spyOn(f.mx, 'fetchRoomEvent');
    const finding = message('$public', 100, {
      body: 'Earlier public finding',
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    });
    const encrypt = (raw: IEvent): IEvent => {
      const { body: _body, msgtype: _msgtype, ...visible } = raw.content;
      return { ...raw, type: 'm.room.encrypted', content: { ciphertext: 'opaque', ...visible } };
    };
    const decrypt = async (held: MatrixEvent, raw: IEvent) => {
      await held.attemptDecryption({
        decryptEvent: () =>
          Promise.resolve({ clearEvent: { type: raw.type, content: raw.content } }),
      } as never);
    };
    const listed = (latest: IEvent) => ({ ...withSummary(latest), sender: otherId });
    await f.start();
    await f.deliver([
      {
        ...message('$encryption', 1, { algorithm: 'm.megolm.v1.aes-sha2' }),
        type: 'm.room.encryption',
        state_key: '',
      },
      listed(encrypt(finding)),
    ]);
    expect(f.room().hasEncryptionStateEvent()).toBe(true);
    expect(f.thread().findEventById('$public')).toBeUndefined();
    await decrypt(defined(f.thread().replyToEvent, 'detached public summary'), finding);
    const card = () =>
      buildThreadRecord({ room: f.room(), threadRootId: rootId, currentUserId: otherId });
    const expectPublicCard = () => {
      expect.soft(card()).toMatchObject({
        presentation: {
          latestReplyPreviewText: 'Earlier public finding',
          peopleIds: [otherId, agentId],
        },
        status: { isUnread: true, lastActivityTs: 100 },
      });
      expect.soft(getRoomActivityTimestamp(f.room())).toBe(100);
      expect.soft(getLatestVisibleReply(f.thread())?.getId()).toBe('$public');
      expect.soft(readThreadSignals(f.room(), rootId, otherId).lastReply?.eventId).toBe('$public');
    };
    expectPublicCard();

    const draft = quiet();
    const wire = encrypt(draft);
    await f.deliver([wire]);
    expect(f.thread().replyToEvent?.getId()).toBe('$quiet');
    expectPublicCard();

    const refreshed = listed(wire);
    f.room().processListedThreadRoots([new MatrixEvent(refreshed)], true, [refreshed]);
    await settle();
    expect(getRootThreadBundle(f.thread().rootEvent)).toMatchObject({
      latest_event: { event_id: '$quiet' },
    });
    expect(f.thread().serverThreadSummary?.latest_event.event_id).toBe('$quiet');
    expect(f.room().findEventById('$public')).toBeUndefined();
    expect(f.thread().replyToEvent?.getClearContent()).toBeFalsy();
    expectPublicCard();
    expect.soft(getThreadSummaryReplyThrough(f.thread(), 150)?.getId()).toBe('$public');
    expect(getThreadSummaryReplyThrough(f.thread(), 99)).toBeUndefined();

    await decrypt(defined(f.thread().replyToEvent, 'quiet summary'), draft);
    expectPublicCard();
    const read = (id: string) =>
      f.room().addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: roomId,
          content: {
            [id]: { [ReceiptType.Read]: { [otherId]: { ts: 1_000, thread_id: rootId } } },
          },
        })
      );
    read('$public');
    expect.soft(getThreadReadState(f.thread(), otherId)?.readPositions.get('$public')).toBe(100);
    expect(card().status.isUnread).toBe(false);

    await f.deliver([{ ...redaction('$public', 220), sender: guestId }]);
    expect(f.room().redactedBundledEdits.has('$public')).toBe(false);
    expect(card().presentation.latestReplyPreviewText).toBe('Earlier public finding');
    await f.deliver([redaction('$public', 230)]);
    expect.soft(f.room().redactedBundledEdits.has('$public')).toBe(true);
    expect.soft(card().presentation.latestReplyPreviewText).toBeUndefined();
    expect.soft(getRoomActivityTimestamp(f.room())).toBe(1);

    read('$quiet');
    const fresh = {
      ...finding,
      event_id: '$fresh',
      origin_server_ts: 250,
      content: { ...finding.content, body: 'New public finding' },
    };
    await f.deliver([encrypt(fresh)]);
    await decrypt(defined(f.thread().replyToEvent, 'fresh public reply'), fresh);
    expect(card()).toMatchObject({
      presentation: { latestReplyPreviewText: 'New public finding' },
      status: { isUnread: true, lastActivityTs: 250 },
    });
    expect(getRoomActivityTimestamp(f.room())).toBe(250);
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$fresh');

    await f.deliver([redaction('$fresh', 270)]);
    expect(f.room().findEventById('$fresh')?.isRedacted()).toBe(true);
    expect(
      getBundledThreadLatestEventTs({ latest_event: encrypt(fresh) }, f.room())
    ).toBeUndefined();
    expect(f.thread().initialEventsFetched).toBe(false);
    expect(f.loadedThread()).toBe(false);
    expect(fetchEvent).not.toHaveBeenCalled();
  });

  it('keeps the public reply from a title bundle through a quiet-only listing and edit redaction', async () => {
    const f = fixture(() => []);
    const finding = {
      ...reply(),
      unsigned: { 'm.relations': { 'm.replace': edit('The build passed', 150, 'completed') } },
    };
    const card = () =>
      buildThreadRecord({ room: f.room(), threadRootId: rootId, currentUserId: otherId });
    const list = async (latest: IEvent) => {
      const listed = { ...withSummary(latest), sender: otherId };
      f.room().processListedThreadRoots([new MatrixEvent(listed)], true, [listed]);
      await settle();
    };
    await f.start();
    await f.deliver([{ ...withSummary(title(160), finding), sender: otherId }]);
    expect(f.thread().replyToEvent?.getId()).toBe('$title-160');
    expect(card().presentation.latestReplyPreviewText).toBe('The build passed');

    const draft = quiet();
    await f.deliver([draft]);
    await list(draft);
    expect(f.thread().replyToEvent?.getId()).toBe('$quiet');
    expect.soft(card()).toMatchObject({
      presentation: { latestReplyPreviewText: 'The build passed' },
      status: { isUnread: true },
    });
    await f.deliver([redaction('$edit-150', 220)]);
    expect.soft(f.room().redactedBundledEdits.has('$edit-150')).toBe(true);
    expect.soft(card().presentation.latestReplyPreviewText).toBe('Thinking about it');

    // A server-redacted latest_event keeps its timestamp but no longer carries the quiet flags.
    const gone = { ...redaction('$quiet', 230), sender: draft.sender };
    await f.deliver([gone]);
    await list({ ...draft, content: {}, unsigned: { redacted_because: gone } });
    expect(getRootThreadBundle(f.thread().rootEvent)).toMatchObject({
      latest_event: { unsigned: { redacted_because: { event_id: '$redaction-230' } } },
    });
    expect.soft(getThreadLastActivityTs(f.room(), rootId)).toBe(100);
    expect.soft(getRoomActivityTimestamp(f.room())).toBe(100);
    expect(f.loadedThread()).toBe(false);
  });

  it('never counts a detached mention, even if a stale bundle outlives its removal', async () => {
    const raw = reply();
    const latest = { ...raw, content: { ...raw.content, 'm.mentions': { user_ids: [otherId] } } };
    const f = fixture(() => [latest]);
    await f.start();
    await f.deliver([withSummary(latest, latest)]);
    const beforeEdit = indexForViewer(f)?.isInvolved;

    await f.deliver([edit('Reply without the mention', 150)]);
    expect(getThreadSummaryReply(f.thread())?.getContent().body).toBe('Reply without the mention');
    expect(getThreadSummaryReply(f.thread())?.getContent()['m.mentions']).toBeUndefined();
    // A live reply takes over the SDK summary. The root still bundles the original mention.
    await f.deliver([{ ...reply(), event_id: '$newer', origin_server_ts: 160 }]);
    expect(f.thread().replyToEvent?.getId()).toBe('$newer');
    expect(f.thread().events.map((event) => event.getId())).not.toContain('$reply');
    expect(f.loadedThread()).toBe(false);
    expect(indexForViewer(f)?.isInvolved).toBe(false);
    expect(beforeEdit).toBe(false);
  });

  it('keeps a newer cached copy over the reply the device holds', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    await f.deliver([withSummary(reply())]);
    await f.deliver([edit('The build', 150), title(160)]);
    // Another session saved the finished reply after this device's last edit.
    expect(
      f.card({
        eventId: '$reply',
        text: 'The build passed.',
        ts: 155,
        edit: { eventId: '$finish', ts: 155 },
      }).preview
    ).toBe('The build passed.');
  });

  it('is what moves the card past the first revision', async () => {
    const f = await streamingThread(false);
    await f.deliver([edit('The build passed.', 151, 'completed')]);
    // The SDK holds the edit for the thread's first page.
    expect(f.card()).toEqual({ preview: 'Thinking about it', streaming: true });
  });

  it('keeps the newer edit when an older one arrives later', async () => {
    const f = await streamingThread();
    await f.deliver([edit('Final answer', 160, 'completed')]);
    await f.deliver([edit('Draft', 155)]);
    expect(f.card()).toEqual({ preview: 'Final answer', streaming: false });
  });

  it('ignores an edit by someone other than the reply sender', async () => {
    const f = await streamingThread();
    await f.deliver([edit('Not the agent', 150, 'completed', otherId)]);
    expect(f.card()).toEqual({ preview: 'Thinking about it', streaming: true });
  });

  it('shows an edit that came before its reply once the reply arrives', async () => {
    const f = fixture(() => [reply()]);
    await f.start();
    await f.deliver([withSummary(reply())]);
    await f.deliver([edit('Arrived first', 150, 'completed')]);
    await f.deliver([reply()]);
    expect(f.card()).toEqual({ preview: 'Arrived first', streaming: false });
  });

  it('shows the reply as sent again when its shown edit is redacted', async () => {
    const f = await streamingThread();
    await f.deliver([edit('Leaked a secret', 150)]);
    expect(f.card().preview).toBe('Leaked a secret');

    await f.deliver([redaction('$edit-150', 170)]);
    expect(f.card()).toEqual({ preview: 'Thinking about it', streaming: true });
  });

  it('keeps a streamed edit another member redacts, also for the first page', async () => {
    const f = await streamingThread();
    await f.deliver([edit('The build passed.', 150)]);

    // Only the reply's sender, its server or a moderator may redact the edit.
    await f.deliver([{ ...redaction('$edit-150', 160), sender: guestId }]);

    expect(f.card().preview).toBe('The build passed.');
    expect(f.thread().replayEvents?.map((event) => event.getId())).toContain('$edit-150');
    expect(f.loadedThread()).toBe(false);
  });

  it('shows the reply as sent once its bundled edit is redacted after a title notice', async () => {
    const leaked = edit('Leaked a secret', 151, 'completed');
    const bundled = (): IEvent => ({
      ...reply(),
      unsigned: { 'm.relations': { 'm.replace': leaked } },
    });
    const f = fixture(() => [bundled()]);
    await f.start();
    // The reply and its edit are known only from the root's summary; then the title notice follows.
    await f.deliver([withSummary(bundled())]);
    await f.deliver([title(160)]);
    expect(f.card().preview).toBe('Leaked a secret');

    await f.deliver([redaction('$edit-151', 170)]);
    expect(f.card().preview).toBe('Thinking about it');
    // Nor does the reply still name the edit as the one that finished its stream.
    const kept = defined(getThreadSummaryReply(f.thread()), 'the reply the thread keeps');
    expect(getFinishingEdit(kept, f.thread())).toBeUndefined();

    expect(f.loadedThread()).toBe(false);
  });

  it('does not show a stale copy of a bundled edit the room took a redaction of', async () => {
    const leaked = edit('Leaked a secret', 151, 'completed');
    const bundled = (): IEvent => ({
      ...reply(),
      unsigned: { 'm.relations': { 'm.replace': leaked } },
    });
    const f = fixture(() => [bundled()]);
    await f.start();
    await f.deliver([withSummary(bundled())]);
    await f.deliver([redaction('$edit-151', 170)]);
    expect(f.card().preview).toBe('Thinking about it');

    // A copy of the edit as it was before its redaction comes back, as from a cached page.
    await f.deliver([leaked]);

    expect(f.card().preview).toBe('Thinking about it');
    expect(f.loadedThread()).toBe(false);
  });

  it('shows an encrypted edit once a later attempt decrypts it', async () => {
    const f = await streamingThread();
    await f.deliver([encryptedEdit(150)]);
    const held = f.thread().replayEvents!.find((event) => event.getId() === '$edit-150')!;
    const { content } = edit('Decrypted once the key came', 150, 'completed');
    const crypto = {
      decryptEvent: vi
        .fn()
        // The key is not there yet: the SDK announces the failed attempt as decrypted too.
        .mockRejectedValueOnce(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no key')
        )
        .mockResolvedValueOnce({ clearEvent: { type: 'm.room.message', content } }),
    };

    await held.attemptDecryption(crypto as never);
    await settle();
    expect(held.isDecryptionFailure()).toBe(true);
    expect(f.card()).toEqual({ preview: 'Thinking about it', streaming: true });

    await held.attemptDecryption(crypto as never);
    await settle();
    expect(f.card()).toEqual({ preview: 'Decrypted once the key came', streaming: false });
  });

  it('lets go of a room the account forgets', async () => {
    const f = await streamingThread(false);
    const room = f.room();
    const before = room.listenerCount(ThreadEvent.Update);
    keepUnopenedThreadEditsShown(f.mx);
    expect(room.listenerCount(ThreadEvent.Update)).toBe(before + 1);

    // What the SDK announces once `forget` takes the room out of the store.
    f.mx.emit(ClientEvent.DeleteRoom, roomId);
    expect(room.listenerCount(ThreadEvent.Update)).toBe(before);
  });

  it('shows the same edit once the thread opens', async () => {
    const final = edit('The build passed.', 151, 'completed');
    const f = fixture(() => [{ ...reply(), unsigned: { 'm.relations': { 'm.replace': final } } }]);
    await f.start();
    await f.deliver([withSummary(reply()), reply()]);
    await f.deliver([final]);
    expect(f.card().preview).toBe('The build passed.');

    await f.thread().initialize();
    await settle();
    expect(f.thread().initialEventsFetched).toBe(true);
    expect(f.card()).toEqual({ preview: 'The build passed.', streaming: false });
  });

  it('leaves the room one edit of the reply, with the edits the app releases', async () => {
    // As the app does before it starts a client (initMatrix.ts).
    setReplacementRetentionPolicy(getReleasableEdits);
    try {
      const f = await streamingThread();
      const kept = () =>
        f
          .room()
          .relations.getChildEventsForEvent('$reply', 'm.replace', 'm.room.message')
          ?.getRelations()
          .map((event) => event.getId());
      // The thread, with the server's support, holds the edits it gets before it opens for a replay.
      await f.deliver([edit('The', 150), edit('The build', 151)]);
      expect(Thread.hasServerSideSupport).toBe(FeatureSupport.Stable);
      expect(kept()).toBeUndefined();

      await f.thread().initialize();
      await settle();
      expect(f.thread().initialEventsFetched).toBe(true);
      expect(kept()).toEqual(['$edit-151']);

      // Opened, it adds the edits the sync brings to its timeline.
      await f.deliver([edit('The build passed', 152), edit('The build passed.', 153)]);
      await f.deliver([edit('The build passed. All 412 tests are green.', 154, 'completed')]);
      expect(kept()).toEqual(['$edit-154']);
      expect(f.card()).toEqual({
        preview: 'The build passed. All 412 tests are green.',
        streaming: false,
      });
    } finally {
      setReplacementRetentionPolicy(undefined);
    }
  });

  const helper = '@mindroom_helper:example.org';
  const pendingSecret = (): IEvent =>
    message(
      '$secret',
      120,
      {
        msgtype: 'm.notice',
        body: 'API token needed',
        [MINDROOM_SECRET_REQUEST_KEY]: secretRequestPayload({ requester_id: otherId }),
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
      helper
    );
  const savedSecretEdit = (ts = 160): IEvent =>
    message(
      `$secret-edit-${ts}`,
      ts,
      secretRequestEditContent('$secret', { requester_id: otherId }),
      helper
    );

  it('replaces an earlier summary reply on a pending secret and falls back cleanly on fold without resurrecting a redacted reply', async () => {
    const answer = (): IEvent => ({
      ...reply(),
      event_id: '$answer',
      sender: helper,
      content: {
        ...reply().content,
        body: 'Sensitive answer to delete',
      },
    });
    const f = fixture(() => [pendingSecret()]);
    await f.start();
    await f.deliver([withSummary(answer())]);
    expect(f.card().preview).toBe('Sensitive answer to delete');
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$answer');

    // A pending secret request replaces the earlier summary reply, matching main.
    await f.deliver([pendingSecret()]);
    expect(f.card().preview).toBe('API token needed');
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$secret');

    // Redacting the earlier off-timeline reply while pending can never resurrect it when folded.
    await f.deliver([redaction('$answer', 155)]);
    await f.deliver([savedSecretEdit(160)]);
    expect(getThreadSummaryReply(f.thread())?.getId()).not.toBe('$answer');
    expect(f.card().preview).toBeUndefined();
    expect(f.loadedThread()).toBe(false);
  });

  it('replaces an earlier detached reply when an already-folded secret request arrives', async () => {
    const answer = (): IEvent => ({
      ...reply(),
      event_id: '$answer',
      sender: helper,
      content: {
        ...reply().content,
        body: 'Sensitive answer to delete',
      },
    });
    const foldedSecret = (): IEvent =>
      message(
        '$secret',
        120,
        {
          msgtype: 'm.notice',
          body: '🔑 Secret received.',
          [MINDROOM_SECRET_REQUEST_KEY]: secretRequestPayload({
            requester_id: otherId,
            status: 'saved',
          }),
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
        helper
      );
    const f = fixture(() => [answer(), foldedSecret()]);
    await f.start();
    await f.deliver([withSummary(answer())]);
    expect(f.card().preview).toBe('Sensitive answer to delete');
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$answer');

    // An already-folded secret request replaces the retained $answer, matching main.
    await f.deliver([foldedSecret()]);
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$secret');
    expect(getThreadSummaryReply(f.thread())?.getId()).not.toBe('$answer');
    expect(f.card().preview).toBeUndefined();

    // Redacting the earlier detached $answer can never resurrect it, and a title notice keeps
    // $secret retained for folded-cache suppression.
    await f.deliver([redaction('$answer', 155)]);
    expect(getThreadSummaryReply(f.thread())?.getId()).not.toBe('$answer');
    expect(f.card().preview).toBeUndefined();

    await f.deliver([title(180)]);
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$secret');
    expect(f.card().preview).toBeUndefined();
    expect(f.loadedThread()).toBe(false);
  });

  it('outgrows a stale bundled draft or redacted bundled answer when a newer secret request folds', async () => {
    const draftAnswer = (): IEvent => ({
      ...reply(),
      event_id: '$answer',
      sender: helper,
      content: {
        ...reply().content,
        body: 'Thinking about it.',
      },
    });
    const f = fixture(() => [pendingSecret()]);
    await f.start();
    // Stale older root bundled $answer as both latest_event and io.mindroom.latest_reply.
    await f.deliver([withSummary(draftAnswer(), draftAnswer())]);
    expect(f.card().preview).toBe('Thinking about it.');

    // A newer secret request arrives, $answer is redacted off-timeline, and the secret folds.
    await f.deliver([pendingSecret()]);
    expect(f.card().preview).toBe('API token needed');
    await f.deliver([redaction('$answer', 155), savedSecretEdit(160)]);
    expect(f.card().preview).toBeUndefined();
    expect(f.loadedThread()).toBe(false);

    // By contrast, a fresh root whose latest_event is the folded secret paired with
    // io.mindroom.latest_reply = $answer keeps and displays $answer.
    const finalAnswer: IEvent = {
      ...reply(),
      event_id: '$answer',
      sender: helper,
      content: {
        msgtype: 'm.text',
        body: 'Release deployed successfully.',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    };
    const foldedSecretWithEdit: IEvent = {
      ...pendingSecret(),
      unsigned: { 'm.relations': { 'm.replace': savedSecretEdit(160) } },
    };
    const fresh = fixture(() => [finalAnswer, foldedSecretWithEdit]);
    await fresh.start();
    await fresh.deliver([withSummary(foldedSecretWithEdit, finalAnswer)]);
    expect(fresh.card().preview).toBe('Release deployed successfully.');
    expect(
      fresh.card({ eventId: '$secret', text: 'API token needed', ts: 120, senderId: helper })
        .preview
    ).toBe('Release deployed successfully.');
    expect(fresh.loadedThread()).toBe(false);
  });

  it('retains a summary-only pending secret request across a title notice and drops it once folded', async () => {
    const f = fixture(() => [pendingSecret()]);
    await f.start();
    await f.deliver([withSummary(pendingSecret())]);
    expect(f.card().preview).toBe('API token needed');

    await f.deliver([title(150)]);
    expect(getThreadSummaryReply(f.thread())?.getId()).toBe('$secret');
    expect(f.card().preview).toBe('API token needed');

    await f.deliver([savedSecretEdit(160)]);
    expect(getThreadSummaryReply(f.thread())?.getId()).toBe('$title-150');
    expect(f.card().preview).toBeUndefined();

    // A later real answer overwrites the folded secret and stays retained across another title.
    await f.deliver([{ ...reply(), event_id: '$later', origin_server_ts: 170, sender: helper }]);
    await f.deliver([title(180)]);
    expect(getThreadSummaryReply(f.thread())?.getId()).toBe('$later');
    expect(f.loadedThread()).toBe(false);
  });

  it('keeps a cached pending prompt cleared when a title notice arrives after a live save', async () => {
    const cached = { eventId: '$secret', text: 'API token needed', ts: 120, senderId: helper };
    const f = fixture(() => [pendingSecret()]);
    await f.start();
    await f.deliver([withSummary(pendingSecret())]);
    expect(f.card(cached).preview).toBe('API token needed');

    const presentCached = () =>
      buildThreadRecord({
        room: f.room(),
        threadRootId: rootId,
        history: { reply: cached },
      }).presentation;

    await f.deliver([savedSecretEdit(160)]);
    expect(presentCached()).toMatchObject({
      latestReplyPreviewText: undefined,
      latestReplyTs: undefined,
      lastSenderId: undefined,
    });
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$secret');

    await f.deliver([title(180)]);
    expect(getThreadSummaryReply(f.thread())?.getId()).toBe('$title-180');
    expect(getRetainedThreadSummaryReply(f.thread())?.getId()).toBe('$secret');
    const afterTitle = presentCached();
    expect(afterTitle.latestReplyPreviewText).toBeUndefined();
    expect(afterTitle.latestReplyTs).toBeUndefined();
    expect(afterTitle.lastSenderId).not.toBe(helper);
    expect(f.loadedThread()).toBe(false);
  });
});
