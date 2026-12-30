import {
  ClientEvent,
  createClient,
  Direction,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  MatrixError,
  MemoryStore,
  NotificationCountType,
  RoomEvent,
  SyncState,
  ThreadEvent,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { SyncAccumulator } from 'matrix-js-sdk/lib/sync-accumulator';
import type { ISyncResponse } from 'matrix-js-sdk/lib/sync-accumulator';
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { closeClient, onClientClose } from './closeClient';
import { isRoomMuted, roomMuteRule } from '../hooks/useRoomsNotificationPreferences';
import { keepEncryptedRoomCounts } from './encryptedRoomCounts';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../protocol/threadLinks';
import { exactThreadReceiptState, keepUnthreadedReceiptEvents } from '../receiptReadTs';
import { clearThreadReceiptTargets, getThreadReceiptTargetTs } from '../threadReceiptTargets';
import { adoptCachedThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { paginateRoomHistory } from '../../event-store/sdk/roomHistoryPageSdk';
import {
  markMainTimelineAsRead,
  markShownThreadRepliesAsRead,
} from '../../notifications/readReceipts';
import { deferred } from '../../threads/open/test-utils/deferred';
import { hasThreadActivity, threadActivityOrder } from '../threadTailCoverage';
import { getFinishingEdit, getSyncedWireFinish, keepSyncedEdits } from './syncedEdits';
import * as recoveryModule from './threadMentionRecovery';
import {
  findReply,
  getRetainedThreadSummaryReply,
  keepUnopenedThreadEditsShown,
} from './unopenedThreadEdits';
import { keepEveryReceiptInSavedSync, SAVED_RECEIPT_EVENT_TS_KEY } from './savedSyncReceipts';
import { trimSavedSyncTimelines, type SavedTimelineSync } from './savedSyncTimeline';
import { installEventContentGuard, trustAgentsOfViewer } from '../protocol/untrustedContent';
import {
  publishKnownMindroomAgents,
  registerTrustClient,
  subscribeAgentTrust,
} from '../protocol/agentTrustStore';

// Regression (L5-F012): in an encrypted room the SDK counts unread messages itself as they decrypt.
// An agent's reply that the reader read half-way, then finished while the reader was elsewhere,
// left the room read although the server counted the finished reply; a new session that could
// not decrypt the room counted every streaming edit as an unread message (23 for one reply).

const ROOM = '!secure:example.org';
const ME = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const CUSTOM_AGENT = '@helper:example.org';
const SILENT_TEXT = {
  msgtype: 'm.text',
  body: 'Sample audit',
  'io.mindroom.silent_scheduled': true,
};
const ROOT = '$root';
const REPLY = '$reply';

beforeAll(() => {
  installEventContentGuard();
  trustAgentsOfViewer('@viewer:example.org');
});

const member = (userId: string): IEvent =>
  ({
    type: 'm.room.member',
    event_id: `$member-${userId}`,
    room_id: ROOM,
    sender: userId,
    state_key: userId,
    origin_server_ts: 1,
    content: { membership: 'join' },
  }) as IEvent;

const encryption = {
  type: 'm.room.encryption',
  event_id: '$encryption',
  room_id: ROOM,
  sender: ME,
  state_key: '',
  origin_server_ts: 1,
  content: { algorithm: 'm.megolm.v1.aes-sha2' },
} as unknown as IEvent;

/** An event as an encrypted room delivers it: only its relation is in the clear. */
const encrypted = (
  eventId: string,
  sender: string,
  ts: number,
  relation?: Record<string, unknown>
): IEvent => ({
  type: 'm.room.encrypted',
  event_id: eventId,
  room_id: ROOM,
  sender,
  origin_server_ts: ts,
  unsigned: {},
  content: {
    algorithm: 'm.megolm.v1.aes-sha2',
    ciphertext: 'opaque',
    sender_key: 'key',
    session_id: 'session',
    device_id: 'DEVICE',
    ...(relation ? { 'm.relates_to': relation } : {}),
  },
});

const inThread = { rel_type: 'm.thread', event_id: ROOT };
const editsReply = { rel_type: 'm.replace', event_id: REPLY };

/** What each encrypted event of the thread decrypts to. */
const clear: Record<string, Record<string, unknown>> = {
  [ROOT]: { msgtype: 'm.text', body: '@Helper how is the build?' },
  // MindRoom streams a reply as a notice and edits it into text once it is done.
  [REPLY]: {
    msgtype: 'm.notice',
    body: 'Thinking...',
    'io.mindroom.stream_status': 'streaming',
    'm.relates_to': inThread,
  },
};
const editContent = (status: string) => ({
  msgtype: 'm.text',
  body: '* The build passed.',
  'm.new_content': {
    msgtype: status === 'completed' ? 'm.text' : 'm.notice',
    body: 'The build passed.',
    'io.mindroom.stream_status': status,
  },
  'm.relates_to': editsReply,
});

/** The homeserver's default rules that matter here: notices and edits never notify, messages do. */
const pushRules = {
  global: {
    override: [
      {
        rule_id: '.m.rule.suppress_edits',
        default: true,
        enabled: true,
        conditions: [
          { kind: 'event_property_is', key: 'content.m\\.relates_to.rel_type', value: 'm.replace' },
        ],
        actions: [],
      },
      {
        rule_id: '.m.rule.is_user_mention',
        default: true,
        enabled: true,
        conditions: [
          { kind: 'event_property_contains', key: 'content.m\\.mentions.user_ids', value: ME },
        ],
        actions: ['notify', { set_tweak: 'highlight' }],
      },
      {
        rule_id: '.m.rule.suppress_notices',
        default: true,
        enabled: true,
        conditions: [{ kind: 'event_match', key: 'content.msgtype', pattern: 'm.notice' }],
        actions: [],
      },
    ],
    content: [],
    room: [],
    sender: [],
    underride: [
      {
        rule_id: '.m.rule.message',
        default: true,
        enabled: true,
        conditions: [{ kind: 'event_match', key: 'type', pattern: 'm.room.message' }],
        actions: ['notify'],
      },
      {
        rule_id: '.m.rule.encrypted',
        default: true,
        enabled: true,
        conditions: [{ kind: 'event_match', key: 'type', pattern: 'm.room.encrypted' }],
        actions: ['notify'],
      },
    ],
  },
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};

const clients: MatrixClient[] = [];
const stopCounts: (() => void)[] = [];

/** The server's unread counts for the room: its main timeline's, and each thread's by root. */
type ServerCounts = { room: number; threads?: Record<string, number> };

const fixture = async (
  keep: boolean,
  saved?: Awaited<ReturnType<MemoryStore['getSavedSync']>>,
  encryptedRoom = true
) => {
  const pendingSyncs: unknown[] = [];
  const serverEvents = new Map<string, IEvent>();
  const waitingSyncs: Array<(response: Response) => void> = [];
  const relations = vi.fn(() => json({ chunk: [] }));
  const receipt = vi.fn<() => Response | Promise<Response>>(() => json({}));
  let batch = 0;
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    accessToken: 'token',
    timelineSupport: true,
    store: new MemoryStore(),
    fetchFn: async (input) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      if (path.endsWith('/versions')) return json({ versions: ['v1.4'], unstable_features: {} });
      if (path.endsWith('/pushrules/')) return json(pushRules);
      if (path.endsWith('/filter')) return json({ filter_id: 'filter' });
      if (path.endsWith('/capabilities')) return json({ capabilities: {} });
      if (path.includes('/relations/')) return relations();
      if (path.includes('/receipt/')) return receipt();
      if (path.endsWith('/sync')) {
        const next = pendingSyncs.shift();
        if (next) return json(next);
        return new Promise<Response>((resolve) => {
          waitingSyncs.push(resolve);
        });
      }
      // An event the client asks for by ID, such as the root of a thread whose replies came
      // without it.
      const asked = /\/event\/(.+)$/.exec(path)?.[1];
      if (asked) {
        const event = serverEvents.get(asked);
        return event
          ? json(event)
          : new Response(JSON.stringify({ errcode: 'M_NOT_FOUND' }), { status: 404 });
      }
      return json({});
    },
  });
  if (saved) {
    vi.spyOn(mx.store, 'getSavedSync').mockResolvedValue(saved);
  }
  clients.push(mx);
  // The SDK's model of each event the server sent, as the client announced it.
  const seen = new Map<string, MatrixEvent>();
  mx.on(ClientEvent.Event, (event) => {
    const id = event.getId();
    if (id && !seen.has(id)) seen.set(id, event);
  });
  (mx as MatrixClient & { serverVersionsPromise?: Promise<unknown> }).serverVersionsPromise =
    Promise.resolve({ versions: ['v1.4'], unstable_features: {} });
  if (keep) {
    stopCounts.push(keepSyncedEdits(mx));
    stopCounts.push(keepUnthreadedReceiptEvents(mx));
    const stop = keepEncryptedRoomCounts(mx);
    const offClose = onClientClose(mx, stop);
    stopCounts.push(() => {
      offClose();
      stop();
    });
  }

  const deliverSync = async (response: unknown) => {
    const waiting = waitingSyncs.shift();
    if (waiting) waiting(json(response));
    else pendingSyncs.push(response);
    await settle();
  };
  const failSync = () => {
    const waiting = waitingSyncs.shift();
    if (!waiting) throw new Error('The client is not waiting for /sync');
    waiting(new Response(null, { status: 503 }));
  };
  const deliverPushRules = (content: unknown) =>
    deliverSync({
      next_batch: `batch-${++batch}`,
      account_data: { events: [{ type: 'm.push_rules', content }] },
    });

  /**
   * Answers the client's next /sync with these events of the room; `limited` when the server left
   * out older ones, `counts` the server's unread counts (main timeline and threads) when it sends them.
   */
  const deliver = async (
    events: IEvent[],
    ephemeral: unknown[] = [],
    {
      limited = false,
      counts,
      state = true,
    }: { limited?: boolean; counts?: ServerCounts; state?: boolean } = {}
  ) => {
    batch += 1;
    events.forEach((event) => serverEvents.set(event.event_id, event));
    const response = {
      next_batch: `batch-${batch}`,
      rooms: {
        join: {
          [ROOM]: {
            state: {
              events: state
                ? [...(encryptedRoom ? [encryption] : []), member(ME), member(AGENT)]
                : [],
            },
            timeline: { events, prev_batch: `before-${batch}`, limited },
            ephemeral: { events: ephemeral },
            account_data: { events: [] },
            ...(counts
              ? {
                  unread_notifications: { notification_count: counts.room, highlight_count: 0 },
                  unread_thread_notifications: Object.fromEntries(
                    Object.entries(counts.threads ?? {}).map(([id, count]) => [
                      id,
                      { notification_count: count, highlight_count: 0 },
                    ])
                  ),
                }
              : {}),
          },
        },
      },
    };
    await deliverSync(response);
  };

  void mx.startClient({ threadSupport: true });
  await vi.waitFor(() => expect(waitingSyncs.length > 0 || pendingSyncs.length > 0).toBe(true));
  await settle();

  const room = () => mx.getRoom(ROOM)!;
  const find = (eventId: string): MatrixEvent => {
    const event = seen.get(eventId);
    if (!event) throw new Error(`The client has no ${eventId}`);
    return event;
  };
  /** Decrypts an event as the crypto backend would; `undefined` content fails for want of a key. */
  const decrypt = async (event: MatrixEvent, content: Record<string, unknown> | undefined) => {
    const crypto = {
      decryptEvent: vi.fn(async () => {
        if (!content) {
          throw new DecryptionError(
            DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP,
            'sent before this device logged in'
          );
        }
        return { clearEvent: { type: 'm.room.message', content } };
      }),
    };
    await event.attemptDecryption(crypto as never);
    await settle();
  };
  const threadCount = () =>
    room().getThreadUnreadNotificationCount(ROOT, NotificationCountType.Total) ?? 0;
  const totalCount = () => room().getUnreadNotificationCount(NotificationCountType.Total);
  /** Events the server holds that no sync brought, as after a gap. */
  const serverHolds = (events: IEvent[]) =>
    events.forEach((event) => serverEvents.set(event.event_id, event));
  return {
    mx,
    deliver,
    deliverPushRules,
    failSync,
    serverHolds,
    room,
    find,
    decrypt,
    threadCount,
    totalCount,
    relations,
    receipt,
  };
};

/** The reader opened the thread and read the reply's start. */
const readUpToReply = {
  type: 'm.receipt',
  content: { [REPLY]: { 'm.read': { [ME]: { ts: 3, thread_id: ROOT } } } },
};

const threadWithReadReply = async (keep: boolean) => {
  const f = await fixture(keep);
  await f.deliver([encrypted(ROOT, ME, 1), encrypted(REPLY, AGENT, 2, inThread)], [readUpToReply]);
  await f.decrypt(f.find(ROOT), clear[ROOT]);
  await f.decrypt(f.find(REPLY), clear[REPLY]);
  return f;
};

describe('unread counts of an encrypted room', () => {
  afterEach(() => {
    clearThreadReceiptTargets(ME);
    stopCounts.splice(0).forEach((stop) => stop());
    clients.splice(0).forEach((mx) => mx.stopClient());
    vi.restoreAllMocks();
  });

  it('does not count silent runs or triggers before or after decryption', async () => {
    const f = await fixture(true);
    const audit = encrypted('$audit', AGENT, 2);
    audit.content['io.mindroom.silent_scheduled'] = true;
    const trigger = encrypted('$trigger', AGENT, 3, inThread);
    trigger.content['io.mindroom.silent_scheduled'] = true;
    vi.spyOn(f.mx, 'getPushActionsForEvent').mockReturnValue({ notify: true, tweaks: {} });
    await f.deliver([encrypted(ROOT, ME, 1), audit, trigger]);
    expect(f.threadCount()).toBe(0);
    expect(f.totalCount()).toBe(0);
    await f.decrypt(f.find('$audit'), { msgtype: 'm.text', body: 'Sample audit' });
    expect(f.totalCount()).toBe(0);
  });

  it('removes a decrypted silent event from unread when discovery trusts its custom sender', async () => {
    const f = await fixture(true);
    const stopTrust = registerTrustClient(f.mx);
    try {
      await f.deliver([encrypted(ROOT, ME, 1), encrypted('$audit', CUSTOM_AGENT, 2)]);
      await f.decrypt(f.find('$audit'), SILENT_TEXT);
      expect(f.totalCount()).toBe(1);

      publishKnownMindroomAgents(f.mx, new Set([CUSTOM_AGENT]));
      await vi.waitFor(() => expect(f.totalCount()).toBe(0));
    } finally {
      stopTrust();
    }
  });

  it.each([false, true])(
    'does not recount after closeClient (queued before close: %s)',
    async (queued) => {
      const f = await fixture(true);
      registerTrustClient(f.mx);
      publishKnownMindroomAgents(f.mx, new Set([CUSTOM_AGENT]));
      await f.deliver([encrypted(ROOT, ME, 1), encrypted('$audit', CUSTOM_AGENT, 2)]);
      const audit = f.find('$audit');
      await f.decrypt(audit, SILENT_TEXT);
      expect(f.totalCount()).toBe(0);

      const onTrust = vi.fn();
      subscribeAgentTrust(onTrust, f.mx);
      if (queued) f.mx.emit(ClientEvent.Event, audit);
      closeClient(f.mx);
      await Promise.resolve();
      expect(f.totalCount()).toBe(0);
      expect(onTrust).not.toHaveBeenCalled();
    }
  );

  it('count a reply that finished after the reader left it, once', async () => {
    const f = await threadWithReadReply(true);
    expect(f.threadCount()).toBe(0);

    await f.deliver([
      encrypted('$edit-1', AGENT, 4, editsReply),
      encrypted('$edit-2', AGENT, 5, editsReply),
    ]);
    await f.decrypt(f.find('$edit-1'), editContent('streaming'));
    expect(f.threadCount()).toBe(0);

    await f.decrypt(f.find('$edit-2'), editContent('completed'));
    expect(f.threadCount()).toBe(1);
    expect(f.totalCount()).toBe(1);

    // Another copy of the same edit decrypting again counts nothing more.
    f.mx.emit(MatrixEventEvent.Decrypted, f.find('$edit-2'));
    await settle();
    expect(f.totalCount()).toBe(1);
  });

  it('count a reply whose first message still streamed not before it finishes, as the server', async () => {
    const f = await fixture(true);
    // MindRoom keeps the stream status of the reply's first message in the clear.
    const pending = encrypted('$pending', AGENT, 2, inThread);
    pending.content['io.mindroom.stream_status'] = 'pending';
    // A receipt the reader sent in another thread earlier, as clients with threads send them.
    const readElsewhere = {
      type: 'm.receipt',
      content: { $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } } },
    };
    await f.deliver([encrypted(ROOT, ME, 1), pending], [readElsewhere]);
    await f.decrypt(f.find(ROOT), clear[ROOT]);
    // The first message is text: push rules alone would count it.
    const thinking = {
      msgtype: 'm.text',
      body: 'Thinking...',
      'io.mindroom.stream_status': 'pending',
      'm.relates_to': inThread,
    };
    await f.decrypt(f.find('$pending'), thinking);
    expect(f.threadCount()).toBe(0);
    // Decrypting it again (after a reload, say) counts nothing either.
    f.mx.emit(MatrixEventEvent.Decrypted, f.find('$pending'));
    await settle();
    expect(f.threadCount()).toBe(0);

    // The finished reply counts once.
    const done = encrypted('$done', AGENT, 5, { rel_type: 'm.replace', event_id: '$pending' });
    done.content['io.mindroom.stream_status'] = 'completed';
    await f.deliver([done]);
    await f.decrypt(f.find('$done'), {
      ...editContent('completed'),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$pending' },
    });
    expect(f.threadCount()).toBe(1);
    expect(f.totalCount()).toBe(1);
  });

  it.each([AGENT, '@mindroom_bot:other.example'])(
    'counts the finish from %s after reading its encrypted placeholder, including after decryption',
    async (sender) => {
      const f = await fixture(true);
      const unread = () => [f.threadCount(), f.totalCount()];
      const pending = encrypted(REPLY, sender, 2, inThread);
      pending.content['io.mindroom.stream_status'] = 'pending';
      const done = encrypted('$done', sender, 5, editsReply);
      done.content['io.mindroom.stream_status'] = 'completed';
      const readElsewhere = {
        type: 'm.receipt',
        content: { $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } } },
      };
      await f.deliver([encrypted(ROOT, ME, 1), pending], [readElsewhere]);
      await f.decrypt(f.find(ROOT), clear[ROOT]);
      const afterPlaceholder = unread();
      await f.deliver([], [readUpToReply]);
      const afterReceipt = unread();
      await f.deliver([done]);
      const afterFinish = unread();

      await f.decrypt(f.find(REPLY), { ...clear[REPLY], 'io.mindroom.stream_status': 'pending' });
      const afterPlaceholderDecrypted = unread();
      await f.decrypt(f.find('$done'), editContent('completed'));
      expect([
        afterPlaceholder,
        afterReceipt,
        afterFinish,
        afterPlaceholderDecrypted,
        unread(),
      ]).toEqual([
        [0, 0],
        [0, 0],
        [1, 1],
        [1, 1],
        [1, 1],
      ]);
    }
  );

  // Regression (P2-e2ee-F001): the client's receipt on a reply the reader watched to its end
  // names the reply's terminal edit, and the SDK passes over a receipt on an event no timeline
  // holds. The reply, and every event of the thread before it, counted as unread when it
  // decrypted after the server's last count: after a reload, on keys arriving late, and on a new
  // session that has no keys. The server, and the client's own receipt, say it is read.
  // With the reader's receipts in other threads, as clients with threads send them: the SDK takes
  // a thread older than every threaded receipt as read.
  const readTerminalEdit = (ts: number) => ({
    type: 'm.receipt',
    content: {
      '$edit-done': { 'm.read': { [ME]: { ts, thread_id: ROOT } } },
      $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } },
    },
  });

  it('count no reply whose terminal edit the reader has a receipt on', async () => {
    const f = await fixture(true);
    await f.deliver(
      [
        encrypted(ROOT, ME, 1),
        encrypted(REPLY, AGENT, 2, inThread),
        encrypted('$edit-done', AGENT, 5, editsReply),
      ],
      [readTerminalEdit(6)]
    );
    await f.decrypt(f.find(ROOT), clear[ROOT]);
    await f.decrypt(f.find(REPLY), clear[REPLY]);
    await f.decrypt(f.find('$edit-done'), editContent('completed'));
    expect(f.threadCount()).toBe(0);
    expect(f.totalCount()).toBe(0);
  });

  it('count a reply finished after a receipt on the terminal edit of an earlier one', async () => {
    const f = await fixture(true);
    // The reader watched the first reply to its end, then left before the follow-up finished.
    await f.deliver(
      [
        encrypted(ROOT, ME, 1),
        encrypted(REPLY, AGENT, 2, inThread),
        encrypted('$edit-done', AGENT, 5, editsReply),
        encrypted('$follow-up', ME, 7, inThread),
        encrypted('$reply-2', AGENT, 8, inThread),
        encrypted('$edit-2-done', AGENT, 9, { rel_type: 'm.replace', event_id: '$reply-2' }),
      ],
      [readTerminalEdit(6)]
    );
    for (const id of [ROOT, REPLY, '$follow-up', '$reply-2']) {
      await f.decrypt(f.find(id), id === ROOT || id === '$follow-up' ? clear[ROOT] : clear[REPLY]);
    }
    await f.decrypt(f.find('$edit-done'), editContent('completed'));
    expect(f.threadCount()).toBe(0);
    await f.decrypt(f.find('$edit-2-done'), {
      ...editContent('completed'),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply-2' },
    });
    expect(f.threadCount()).toBe(1);
  });

  it('count no follow-up reply whose terminal edit the reader has a receipt on', async () => {
    const f = await fixture(true);
    // The SDK makes up a receipt on the reader's own follow-up and prefers it to the server's
    // receipt on an edit, which no timeline holds.
    await f.deliver(
      [
        encrypted(ROOT, ME, 1),
        encrypted(REPLY, AGENT, 2, inThread),
        encrypted('$follow-up', ME, 7, inThread),
        encrypted('$reply-2', AGENT, 8, inThread),
        encrypted('$edit-2-done', AGENT, 9, { rel_type: 'm.replace', event_id: '$reply-2' }),
      ],
      [
        {
          type: 'm.receipt',
          content: {
            '$edit-2-done': { 'm.read': { [ME]: { ts: 10, thread_id: ROOT } } },
            $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } },
          },
        },
      ]
    );
    for (const id of [ROOT, REPLY, '$follow-up', '$reply-2']) {
      await f.decrypt(f.find(id), id === ROOT || id === '$follow-up' ? clear[ROOT] : clear[REPLY]);
    }
    await f.decrypt(f.find('$edit-2-done'), {
      ...editContent('completed'),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply-2' },
    });
    expect(f.threadCount()).toBe(0);
  });

  it('counts only activity after the edit named by a threaded receipt, without decryption keys', async () => {
    const f = await fixture(true);
    await f.deliver(
      [
        encrypted(ROOT, ME, 1),
        encrypted(REPLY, AGENT, 2, inThread),
        encrypted('$edit-done', AGENT, 5, editsReply),
        encrypted('$title', AGENT, 6, inThread),
      ],
      [readTerminalEdit(7)]
    );
    for (const id of [ROOT, REPLY, '$edit-done', '$title']) await f.decrypt(f.find(id), undefined);
    expect(f.threadCount()).toBe(1);
    expect(f.totalCount()).toBe(1);
  });

  it('count no reply a new session cannot decrypt while it still streams', async () => {
    const f = await fixture(true);
    // The stream status of the reply's first message is in the clear; the server counts it not.
    const pending = encrypted(REPLY, AGENT, 2, inThread);
    pending.content['io.mindroom.stream_status'] = 'pending';
    const readElsewhere = {
      type: 'm.receipt',
      content: { $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } } },
    };
    await f.deliver([encrypted(ROOT, ME, 1), pending], [readElsewhere]);
    await f.decrypt(f.find(REPLY), undefined);
    expect(f.threadCount()).toBe(0);
  });

  // Regression (P2-lane2-F005): two devices of one account showed different counts for the same
  // encrypted room (4 and 3, the server 7 with two title notices), and after a read on another
  // device a reload brought a count back (2, the server 0). The client counted events as they
  // decrypted, so the order they decrypted in and whether their thread existed yet decided it.
  const OTHER = '@colleague:example.org';
  const plain = (eventId: string, sender: string, ts: number, relation?: Record<string, unknown>) =>
    ({
      type: 'm.room.message',
      event_id: eventId,
      room_id: ROOM,
      sender,
      origin_server_ts: ts,
      unsigned: {},
      content: {
        msgtype: 'm.text',
        body: `message ${eventId}`,
        ...(relation ? { 'm.relates_to': relation } : {}),
      },
    }) as IEvent;
  const streamedReply = (eventId: string, ts: number) => {
    const reply = encrypted(eventId, AGENT, ts, inThread);
    reply.content['io.mindroom.stream_status'] = 'pending';
    return reply;
  };
  const finishingEdit = (eventId: string, replyId: string, ts: number) => {
    const edit = encrypted(eventId, AGENT, ts, { rel_type: 'm.replace', event_id: replyId });
    edit.content['io.mindroom.stream_status'] = 'completed';
    return edit;
  };
  const finishedContent = (replyId: string) => ({
    ...editContent('completed'),
    'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
  });
  const otherThreadReceipt = {
    type: 'm.receipt',
    content: { $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } } },
  };
  /** A colleague asks the agent; the agent's reply streams, finishes and gets its title. */
  const answeredQuestion = (offset = 0): IEvent[] => [
    plain(ROOT, OTHER, 10 + offset),
    streamedReply(REPLY, 11 + offset),
    finishingEdit('$done', REPLY, 15 + offset),
    encrypted('$title', AGENT, 16 + offset, inThread),
  ];
  const titleNotice = {
    msgtype: 'm.notice',
    body: 'Build status',
    'm.relates_to': inThread,
  };

  it('count the same whatever order the events decrypt in', async () => {
    const results: number[][] = [];
    for (const order of [
      [REPLY, '$done', '$title'],
      ['$done', '$title', REPLY],
    ]) {
      const f = await fixture(true);
      await f.deliver(answeredQuestion(), [otherThreadReceipt]);
      const contents: Record<string, Record<string, unknown>> = {
        [REPLY]: clear[REPLY]!,
        $done: finishedContent(REPLY),
        $title: titleNotice,
      };
      for (const id of order) await f.decrypt(f.find(id), contents[id]);
      results.push([f.room().getRoomUnreadNotificationCount(), f.threadCount()]);
      clients.splice(0).forEach((mx) => mx.stopClient());
    }
    // The colleague's question in the main timeline and the finished reply; not the title.
    expect(results).toEqual([
      [1, 1],
      [1, 1],
    ]);
  });

  it('count nothing a read on another device read, also after a reload', async () => {
    const readElsewhere = {
      type: 'm.receipt',
      content: { $title: { 'm.read': { [ME]: { ts: 20 } } } },
    };
    const f = await fixture(true);
    await f.deliver(answeredQuestion(), [otherThreadReceipt]);
    await f.decrypt(f.find(REPLY), clear[REPLY]);
    await f.decrypt(f.find('$done'), finishedContent(REPLY));
    await f.decrypt(f.find('$title'), titleNotice);
    expect(f.totalCount()).toBe(2);
    await f.deliver([], [readElsewhere]);
    expect(f.totalCount()).toBe(0);

    // A reload: the saved sync brings the events and the receipt at once, and they decrypt again.
    const reloaded = await fixture(true);
    await reloaded.deliver(answeredQuestion(), [otherThreadReceipt, readElsewhere]);
    for (const id of ['$done', REPLY, '$title']) {
      await reloaded.decrypt(
        reloaded.find(id),
        id === REPLY ? clear[REPLY] : id === '$done' ? finishedContent(REPLY) : titleNotice
      );
    }
    expect(reloaded.totalCount()).toBe(0);
  });

  // The server (mindroom-tuwunel #139) takes an event of the reader's as reading its own thread,
  // or the main timeline, and nothing else: a message sent in the room left a thread the reader
  // never opened unread on the server, while the client counted it read.
  it('take a message of the reader as reading only its own thread or the main timeline', async () => {
    const inMain = await fixture(true);
    await inMain.deliver([...answeredQuestion(), plain('$later', ME, 30)], [otherThreadReceipt]);
    await inMain.decrypt(inMain.find(REPLY), clear[REPLY]);
    await inMain.decrypt(inMain.find('$done'), finishedContent(REPLY));
    await inMain.decrypt(inMain.find('$title'), titleNotice);
    expect(inMain.room().getRoomUnreadNotificationCount()).toBe(0);
    expect(inMain.threadCount()).toBe(1);
    clients.splice(0).forEach((mx) => mx.stopClient());

    const inItsThread = await fixture(true);
    await inItsThread.deliver(
      [...answeredQuestion(), plain('$later', ME, 30, { rel_type: 'm.thread', event_id: ROOT })],
      [otherThreadReceipt]
    );
    await inItsThread.decrypt(inItsThread.find(REPLY), clear[REPLY]);
    await inItsThread.decrypt(inItsThread.find('$done'), finishedContent(REPLY));
    await inItsThread.decrypt(inItsThread.find('$title'), titleNotice);
    expect(inItsThread.threadCount()).toBe(0);
    expect(inItsThread.room().getRoomUnreadNotificationCount()).toBe(1);
  });

  it.each(['clear', 'encrypted'] as const)(
    'keeps the writer’s unopened main timeline unread through a %s link marker echo',
    async (encoding) => {
      const f = await fixture(true);
      await f.deliver([encrypted(ROOT, AGENT, 2)]);
      await f.decrypt(f.find(ROOT), { msgtype: 'm.text', body: 'An unread destination' });
      expect(f.room().getRoomUnreadNotificationCount()).toBe(1);

      const marker = encrypted('$marker', ME, 3, { rel_type: 'm.reference', event_id: ROOT });
      await f.deliver([
        encoding === 'clear'
          ? {
              ...marker,
              type: MINDROOM_THREAD_LINK,
              content: linkRecordContent({
                op: 'link',
                threadId: ROOT,
                id: 'a'.repeat(64),
                peerRoomId: '!peer:example.org',
                peerThreadId: '$peer',
              }),
            }
          : { ...marker, content: { ...marker.content, 'io.mindroom.suppress_push': true } },
      ]);
      expect(f.room().getReadReceiptForUserId(ME)).toBeNull();
      expect(f.room().hasUserReadEvent(ME, ROOT)).toBe(false);
      expect(f.room().getRoomUnreadNotificationCount()).toBe(1);
    }
  );

  // The server (mindroom-tuwunel #140, v1.9.4-mindroom.31) reads a context up to the event a
  // receipt names, not up to when it took the receipt: a reader who stopped at the thread's first
  // reply still has the replies after it unread on the server, while the client counted them read.
  it('leave unread the events after the event an older receipt names', async () => {
    const reply = (eventId: string, ts: number) =>
      plain(eventId, OTHER, ts, { rel_type: 'm.thread', event_id: ROOT });
    const f = await fixture(true);
    await f.deliver(
      [
        plain(ROOT, OTHER, 10),
        reply('$first', 11),
        reply('$second', 12),
        reply('$third', 13),
        plain('$later', OTHER, 14),
        plain('$latest', OTHER, 15),
      ],
      [otherThreadReceipt]
    );
    expect([f.room().getRoomUnreadNotificationCount(), f.threadCount()]).toEqual([3, 3]);

    // Taken after every event, on the thread's first reply.
    const readFirst = { $first: { 'm.read': { [ME]: { ts: 20, thread_id: ROOT } } } };
    await f.deliver([], [{ type: 'm.receipt', content: readFirst }]);
    expect(f.threadCount()).toBe(2);

    // An unthreaded receipt reads every context, up to its event: the main timeline's root here.
    const readRoot = { [ROOT]: { 'm.read': { [ME]: { ts: 21 } } } };
    await f.deliver([], [{ type: 'm.receipt', content: readRoot }]);
    expect([f.room().getRoomUnreadNotificationCount(), f.threadCount()]).toEqual([2, 2]);
  });

  // P3-lane2-F001: the SDK keeps one receipt for the main timeline, so a stale device's older
  // unthreaded receipt, on a reply in a thread and taken later, replaced a newer main receipt
  // and the messages between came back as unread. The server keeps both and only lowers counts.
  it('keep the main timeline read up to a main receipt when an older unthreaded one comes later', async () => {
    const reply = (eventId: string, ts: number) =>
      plain(eventId, OTHER, ts, { rel_type: 'm.thread', event_id: ROOT });
    const f = await fixture(true);
    await f.deliver(
      [
        plain(ROOT, OTHER, 10),
        reply('$a1', 11),
        plain('$m1', OTHER, 12),
        reply('$a2', 13),
        plain('$m2', OTHER, 14),
      ],
      [otherThreadReceipt]
    );
    expect([f.room().getRoomUnreadNotificationCount(), f.threadCount()]).toEqual([3, 2]);

    const readMain = { $m2: { 'm.read': { [ME]: { ts: 20, thread_id: 'main' } } } };
    await f.deliver([], [{ type: 'm.receipt', content: readMain }]);
    expect([f.room().getRoomUnreadNotificationCount(), f.threadCount()]).toEqual([0, 2]);

    const readFirstAnswer = { $a1: { 'm.read': { [ME]: { ts: 21 } } } };
    await f.deliver([], [{ type: 'm.receipt', content: readFirstAnswer }]);
    expect([f.room().getRoomUnreadNotificationCount(), f.threadCount()]).toEqual([0, 1]);
  });

  it('do not count streaming edits a new session cannot decrypt', async () => {
    const f = await fixture(true);
    // A reply in the room's main timeline (a room in room mode), read at its start.
    await f.deliver(
      [
        encrypted(ROOT, ME, 1),
        encrypted(REPLY, AGENT, 2),
        ...Array.from({ length: 5 }, (_, index) =>
          encrypted(`$edit-${index}`, AGENT, 4 + index, editsReply)
        ),
      ],
      [{ type: 'm.receipt', content: { [REPLY]: { 'm.read': { [ME]: { ts: 3 } } } } }]
    );
    await f.decrypt(f.find(REPLY), undefined);
    for (let index = 0; index < 5; index += 1) await f.decrypt(f.find(`$edit-${index}`), undefined);
    expect(f.totalCount()).toBe(0);
  });

  // Regression (P3-e2ee-F002): after a sync gap (a `limited` sync) the client counted only the
  // events it held after the reader's last read: 20 of 25, live and after a reload, where the
  // server, and the same messages in an unencrypted room, counted 25.
  const colleagueMessages = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) =>
      plain(`$msg-${from + index}`, OTHER, 100 + from + index)
    );
  const readMain = (eventId: string, ts: number) => ({
    type: 'm.receipt',
    content: { [eventId]: { 'm.read': { [ME]: { ts, thread_id: 'main' } } } },
  });

  it.each([
    { streamed: false, decryptable: true },
    { streamed: true, decryptable: true },
    { streamed: false, decryptable: false },
    { streamed: true, decryptable: false },
  ])(
    'subtracts a silent encrypted message after a sync gap (streamed: $streamed, decryptable: $decryptable)',
    async ({ streamed, decryptable }) => {
      const f = await fixture(true);
      const stopTrust = registerTrustClient(f.mx);
      const message = encrypted('$scheduled', CUSTOM_AGENT, 20);
      const edit = encrypted('$scheduled-finish', CUSTOM_AGENT, 21, {
        rel_type: 'm.replace',
        event_id: '$scheduled',
      });
      if (streamed) {
        message.content['io.mindroom.stream_status'] = 'pending';
        edit.content['io.mindroom.stream_status'] = 'completed';
      }
      const silent = streamed ? edit : message;
      if (!decryptable) silent.content['io.mindroom.silent_scheduled'] = true;
      try {
        await f.deliver(streamed ? [message, edit] : [message], [readMain('$before-gap', 10)], {
          limited: true,
          counts: { room: 1 },
        });
        expect(f.room().getLiveTimeline().getPaginationToken(Direction.Backward)).not.toBeNull();
        expect(f.room().serverUnreadNotifications?.notification_count).toBe(1);
        if (!decryptable) {
          await f.decrypt(f.find(message.event_id), undefined);
          if (streamed) await f.decrypt(f.find(edit.event_id), undefined);
          expect(f.find(silent.event_id).isDecryptionFailure()).toBe(true);
          expect(f.find(silent.event_id).getWireType()).toBe(EventType.RoomMessageEncrypted);
        } else if (streamed) {
          await f.decrypt(f.find('$scheduled'), { msgtype: 'm.notice', body: 'Thinking...' });
          await f.decrypt(f.find('$scheduled-finish'), {
            ...editContent('completed'),
            'io.mindroom.silent_scheduled': true,
            'm.relates_to': edit.content['m.relates_to'],
          });
        } else await f.decrypt(f.find('$scheduled'), SILENT_TEXT);
        expect(f.totalCount()).toBe(1);

        publishKnownMindroomAgents(f.mx, new Set([CUSTOM_AGENT]));
        await vi.waitFor(() => expect(f.totalCount()).toBe(0));
      } finally {
        stopTrust();
      }
    }
  );

  it("count the server's messages after a sync gap, also after a reload", async () => {
    const f = await fixture(true);
    await f.deliver([plain('$read', OTHER, 50)], [readMain('$read', 60)], { counts: { room: 0 } });
    expect(f.totalCount()).toBe(0);
    // 25 messages while the device was away; the sync brings the newest 20.
    f.serverHolds(colleagueMessages(1, 5));
    await f.deliver(colleagueMessages(6, 20), [], { limited: true, counts: { room: 25 } });
    expect(f.totalCount()).toBe(25);
    // A sync that leaves the count out (the server sends only changed counts) keeps it.
    await f.deliver([], [{ type: 'm.typing', content: { user_ids: [OTHER] } }]);
    expect(f.totalCount()).toBe(25);
    clients.splice(0).forEach((mx) => mx.stopClient());

    // A reload: the saved sync starts after the gap, with the receipt but not the event it names.
    const reloaded = await fixture(true);
    await reloaded.deliver(colleagueMessages(6, 20), [readMain('$read', 60)], {
      limited: true,
      counts: { room: 25 },
    });
    expect(reloaded.totalCount()).toBe(25);
  });

  it('count nothing read on this device while the server still counts it', async () => {
    const f = await fixture(true);
    await f.deliver([plain('$read', OTHER, 50)], [readMain('$read', 60)], { counts: { room: 0 } });
    await f.deliver(colleagueMessages(6, 20), [], { limited: true, counts: { room: 25 } });
    // The device reads up to the newest message; the server's count follows a sync later.
    await f.deliver([], [readMain('$msg-25', 200)]);
    expect(f.totalCount()).toBe(0);
  });

  it.each([
    { order: 'reply then finish' },
    { order: 'finish then reply', finishFirst: true },
    { order: 'reply then decrypted finish', decryptFinish: true },
    { order: 'markerless decrypted finish', markerless: true, decryptFinish: true, unread: false },
    { order: 'unknown markerless edit', markerless: true, unread: false },
    { order: 'counted synced finish then newer decrypted resume', resume: true },
    { order: 'counted synced finish then fresh resume listing', resume: true, refresh: true },
    { order: 'counted bundled finish then resume', bundledOnly: true, resume: true },
    { order: 'displaced opaque finish, listing first', relistAt: 'before' },
    { order: 'displaced opaque finish, listing last', relistAt: 'after' },
    { order: 'displaced readable finish, listing first', relistAt: 'before', decryptFinish: true },
    { order: 'displaced readable finish, listing last', relistAt: 'after', decryptFinish: true },
    {
      order: 'encrypted finish with its original on the pre-gap timeline',
      relistAt: 'after',
      indexedParent: true,
      decryptFinish: true,
    },
    {
      order: 'encrypted finish by a different sender than its indexed original',
      relistAt: 'after',
      indexedParent: true,
      wrongSender: true,
      unread: false,
    },
    {
      order: 'displaced plaintext finish with no indexed original',
      relistAt: 'after',
      plaintext: true,
    },
    {
      order: 'displaced plaintext finish then same-sender retry before the receipt',
      relistAt: 'after',
      plaintext: true,
      resume: true,
    },
    {
      order: 'displaced finish then same-sender retry after the receipt',
      relistAt: 'after',
      decryptFinish: true,
      retryAfterReceipt: true,
    },
    {
      order: 'displaced markerless decrypted correction',
      relistAt: 'after',
      markerless: true,
      decryptFinish: true,
      unread: false,
    },
    {
      order: 'displaced suppressed finish',
      relistAt: 'after',
      suppressed: true,
      unread: false,
    },
    {
      order: 'displaced finish with no SDK placement',
      relistAt: 'before',
      missingParent: true,
      unread: false,
    },
  ])(
    'checks separately synced activity for a listing-only parent ($order)',
    async ({
      finishFirst,
      decryptFinish,
      markerless,
      bundledOnly,
      resume,
      refresh,
      relistAt,
      suppressed,
      missingParent,
      retryAfterReceipt,
      indexedParent,
      wrongSender,
      plaintext,
      unread = true,
    }) => {
      const f = await fixture(true, undefined, !plaintext);
      const support = Thread.hasServerSideSupport;
      Thread.hasServerSideSupport = FeatureSupport.Stable;
      onTestFinished(() => {
        Thread.hasServerSideSupport = support;
      });
      onTestFinished(keepUnopenedThreadEditsShown(f.mx));
      const wireEvent = plaintext ? plain : encrypted;
      const root = wireEvent(ROOT, ME, 2);
      const parent = wireEvent('$listed-pending', AGENT, bundledOnly ? 35 : 20, inThread);
      parent.content['io.mindroom.stream_status'] = 'pending';
      const reply = wireEvent('$shown-ordinary', AGENT, 30, inThread);
      const replacesParent = { rel_type: 'm.replace', event_id: parent.event_id };
      const finish = wireEvent('$listed-finish', wrongSender ? OTHER : AGENT, 40, replacesParent);
      if (plaintext) finish.content = finishedContent(parent.event_id);
      if (!markerless) finish.content['io.mindroom.stream_status'] = 'completed';
      if (suppressed) finish.content['io.mindroom.suppress_push'] = true;
      if (bundledOnly) parent.unsigned = { 'm.relations': { 'm.replace': finish } };
      // Markerless, suppressed and cross-sender edits do not earn a finish notification.
      const serverAfter = markerless || suppressed || wrongSender ? 0 : 1;
      const serverBefore = serverAfter + 1;
      const deliver = (events: IEvent[], count = serverBefore, limited = false) =>
        f.deliver(events, [], {
          state: false,
          limited,
          counts: { room: 0, threads: { [ROOT]: count } },
        });
      await f.deliver([root]);
      const room = f.room();
      if (bundledOnly) {
        await deliver([reply]);
        await f.decrypt(f.find(reply.event_id), regularReply);
      }
      const relist = (latest: IEvent) => {
        const listed = {
          ...root,
          unsigned: { 'm.relations': { 'm.thread': { count: 2, latest_event: latest } } },
        };
        room.processListedThreadRoots([f.mx.getEventMapper()(listed)], true, [listed]);
      };
      relist(parent);
      const thread = room.getThread(ROOT)!;
      await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe(parent.event_id));
      expect(thread.initialEventsFetched).toBe(false);
      if (!bundledOnly) {
        expect(getRetainedThreadSummaryReply(thread)?.getId()).toBe(parent.event_id);
      }
      const preGap = thread.liveTimeline;
      if (indexedParent) {
        await deliver([parent], 0);
        expect(preGap.getEvents()).toContain(f.find(parent.event_id));
      } else if (!missingParent) {
        f.serverHolds([parent]);
      }
      const fetchParent = vi.spyOn(f.mx, 'fetchRoomEvent');
      onTestFinished(() => fetchParent.mockRestore());
      for (const event of bundledOnly ? [] : finishFirst ? [finish, reply] : [reply, finish]) {
        await deliver([event], serverBefore, indexedParent && event === reply);
        if (event === reply) {
          if (!plaintext) await f.decrypt(f.find(reply.event_id), regularReply);
          await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe(reply.event_id));
          expect(getRetainedThreadSummaryReply(thread)?.getId()).toBe(reply.event_id);
          if (relistAt === 'before') relist(reply);
        }
      }
      if (!finishFirst && !bundledOnly && !indexedParent) {
        expect(fetchParent).toHaveBeenCalledWith(ROOM, parent.event_id);
      }
      if (relistAt === 'after') relist(reply);
      expect(thread.serverThreadSummary?.latest_event?.event_id).toBe(
        relistAt ? reply.event_id : parent.event_id
      );
      if (indexedParent) {
        const original = f.find(parent.event_id);
        expect(thread.liveTimeline).not.toBe(preGap);
        expect(thread.events).not.toContain(original);
        expect(findReply(thread, parent.event_id)).toBe(original);
        expect(room.findEventById(parent.event_id)).toBe(original);
      } else {
        if (relistAt) expect(findReply(thread, parent.event_id)).toBeUndefined();
        expect(thread.findEventById(parent.event_id)).toBeUndefined();
      }
      expect(thread.findEventById(finish.event_id)).toBeUndefined();
      const detached = new MatrixEvent(parent);
      if (bundledOnly) {
        expect(getFinishingEdit(detached)).toBeUndefined();
      } else {
        const buffered = f.find(finish.event_id);
        if (missingParent) {
          expect(thread.replayEvents).not.toContain(buffered);
        } else {
          expect(thread.replayEvents).toContain(buffered);
          expect(buffered.threadRootId).toBe(ROOT);
          expect(buffered.getThread()).toBe(thread);
        }
        expect(getFinishingEdit(detached)).toBe(markerless || wrongSender ? undefined : buffered);
      }
      if (decryptFinish) {
        await f.decrypt(f.find(finish.event_id), finishedContent(parent.event_id));
        expect(f.find(finish.event_id).getClearContent()).not.toBeNull();
        expect(thread.findEventById(finish.event_id)).toBeUndefined();
        expect(getFinishingEdit(detached)).toBe(f.find(finish.event_id));
      }
      if (resume) {
        const newer = wireEvent('$listed-later', AGENT, 50, replacesParent);
        if (plaintext) {
          newer.content = { ...editContent('streaming'), 'm.relates_to': replacesParent };
          f.serverHolds([{ ...parent, unsigned: { 'm.relations': { 'm.replace': newer } } }]);
          fetchParent.mockClear();
        }
        if (bundledOnly || refresh || plaintext)
          newer.content['io.mindroom.stream_status'] = 'streaming';
        await deliver([newer]);
        const retry = f.find(newer.event_id);
        if (plaintext) {
          expect(fetchParent).toHaveBeenCalledWith(ROOM, parent.event_id);
          expect(findReply(thread, parent.event_id)).toBeUndefined();
          expect(room.findEventById(parent.event_id)).toBeUndefined();
          expect(thread.replayEvents).toEqual([retry]);
          expect(retry.getThread()).toBe(thread);
          expect(getFinishingEdit(detached)).toBe(f.find(finish.event_id));
          // The same finish must not become evidence for opaque listing callers.
          expect(getSyncedWireFinish(room, parent)).toBeUndefined();
          expect(
            hasThreadActivity(thread, threadActivityOrder(thread, finish.origin_server_ts))
          ).toBe(false);
        } else {
          await f.decrypt(retry, {
            ...editContent('streaming'),
            'm.relates_to': replacesParent,
          });
        }
        expect(thread.findEventById(newer.event_id)).toBeUndefined();
        if (refresh) {
          const updated = { ...parent, unsigned: { 'm.relations': { 'm.replace': newer } } };
          relist(updated);
          expect(thread.serverThreadSummary?.latest_event).toEqual(updated);
        }
      }
      thread.liveTimeline.setPaginationToken(null, Direction.Backward);
      room.getLiveTimeline().setPaginationToken(null, Direction.Backward);
      const post = deferred<Response>();
      f.receipt.mockReturnValue(post.promise);
      const send = vi.spyOn(f.mx.http, 'authedRequest');
      const read = markShownThreadRepliesAsRead(f.mx, ROOM, [f.find(reply.event_id)], false);
      try {
        await vi.waitFor(() =>
          expect(send).toHaveBeenCalledWith(
            'POST',
            `/rooms/${encodeURIComponent(ROOM)}/receipt/m.read/${encodeURIComponent(reply.event_id)}`,
            undefined,
            { thread_id: ROOT }
          )
        );
        await settle();
        if (plaintext || indexedParent) {
          const atQ = threadActivityOrder(thread, reply.origin_server_ts);
          expect(hasThreadActivity(thread, atQ)).toBe(unread);
        }
        expect(f.threadCount()).toBe(unread ? serverBefore : 0);
      } finally {
        post.resolve(json({}));
        await read;
        send.mockRestore();
      }
      expect(f.receipt).toHaveBeenCalledOnce();
      await deliver([], serverAfter);
      expect(f.threadCount()).toBe(unread ? serverAfter : 0);
      expect(room.serverThreadUnreadNotifications?.[ROOT]?.notification_count).toBe(serverAfter);
      if (retryAfterReceipt) {
        const retry = encrypted('$listed-retry', AGENT, 50, replacesParent);
        retry.content['io.mindroom.stream_status'] = 'streaming';
        f.serverHolds([{ ...parent, unsigned: { 'm.relations': { 'm.replace': retry } } }]);
        fetchParent.mockClear();
        await deliver([retry], serverAfter);
        const bufferedRetry = f.find(retry.event_id);
        await f.decrypt(bufferedRetry, {
          ...editContent('streaming'),
          'm.relates_to': replacesParent,
        });
        expect(fetchParent).toHaveBeenCalledWith(ROOM, parent.event_id);
        expect(findReply(thread, parent.event_id)).toBeUndefined();
        expect(room.findEventById(parent.event_id)).toBeUndefined();
        expect(thread.serverThreadSummary?.latest_event?.event_id).toBe(reply.event_id);
        expect(thread.replayEvents).toEqual([bufferedRetry]);
        expect(bufferedRetry.threadRootId).toBe(ROOT);
        expect(bufferedRetry.getThread()).toBe(thread);
        expect(getSyncedWireFinish(room, parent)).toBe(f.find(finish.event_id));
        expect(f.receipt).toHaveBeenCalledOnce();
        expect(room.serverThreadUnreadNotifications?.[ROOT]?.notification_count).toBe(1);
        expect(f.threadCount()).toBe(1);
        expect(
          hasThreadActivity(thread, threadActivityOrder(thread, finish.origin_server_ts))
        ).toBe(false);
      }
      await deliver([], 0);
      expect(f.threadCount()).toBe(0);
    }
  );

  it.each([
    { kind: 'later reply', partial: true },
    { kind: 'tied reply', partial: true },
    { kind: 'markerless finish', edit: true, partial: true },
    { kind: 'terminal edit', edit: true, status: 'completed', partial: true },
    { kind: 'terminal edit without its parent', edit: true, status: 'completed', partial: true },
    { kind: 'streaming reply', status: 'pending', partial: false },
    { kind: 'quiet reply', suppress: true, partial: false },
    { kind: 'checkpoint edit', edit: true, status: 'streaming', partial: false },
    { kind: 'quiet correction', edit: true, suppress: true, partial: false },
    { kind: 'markerless correction', edit: true, partial: true },
    { kind: 'earlier reply', partial: false },
    { kind: 'redacted reply', partial: false },
  ])(
    'recounts a Classic receipt against a listed $kind across a gap',
    async ({ kind, edit, status, suppress, partial }) => {
      const f = await fixture(true);
      const tied = kind === 'tied reply';
      const shown = encrypted(REPLY, AGENT, tied ? 30 : 20, inThread);
      const finish = encrypted('$shown-finish', AGENT, 30, editsReply);
      const newer = encrypted(
        '$later',
        AGENT,
        kind === 'earlier reply' ? 25 : kind === 'tied reply' ? 30 : 40,
        inThread
      );
      const held = encrypted('$prior', AGENT, 10, inThread);
      const laterEdit = encrypted('$later-edit', AGENT, 40, {
        rel_type: 'm.replace',
        event_id: '$prior',
      });
      const missing = edit ? laterEdit : newer;
      if (status) missing.content['io.mindroom.stream_status'] = status;
      if (suppress) missing.content['io.mindroom.suppress_push'] = true;
      const latest = edit
        ? { ...held, unsigned: { 'm.relations': { 'm.replace': laterEdit } } }
        : newer;
      const root = encrypted(ROOT, ME, 2);
      await f.deliver([root], [], { counts: { room: 0 } });
      const counts = { room: 0, threads: { [ROOT]: 2 } };
      const missingParent = kind === 'terminal edit without its parent';
      const heldEvents = missingParent
        ? [shown, finish]
        : tied
          ? [held, shown]
          : [held, shown, finish];
      await f.deliver(heldEvents, [], {
        limited: true,
        counts,
      });
      await f.decrypt(f.find(REPLY), tied ? regularReply : clear[REPLY]);
      if (!tied) await f.decrypt(f.find('$shown-finish'), editContent('completed'));
      const room = f.room();
      const thread = room.getThread(ROOT)!;
      // The held segment starts before the shown finish, as in the Classic gap repro.
      thread.liveTimeline.setPaginationToken(null, Direction.Backward);
      room.getLiveTimeline().setPaginationToken(null, Direction.Backward);
      thread.setServerThreadSummary({
        unsigned: { 'm.relations': { 'm.thread': { count: 3, latest_event: latest } } },
      });
      if (kind === 'redacted reply') room.redactedBundledEdits.add(newer.event_id);
      expect(room.findEventById(newer.event_id)).toBeUndefined();
      expect(room.findEventById(laterEdit.event_id)).toBeUndefined();
      expect(f.threadCount()).toBe(2);
      const post = deferred<Response>();
      f.receipt.mockReturnValue(post.promise);
      const send = vi.spyOn(f.mx.http, 'authedRequest');
      const read = markShownThreadRepliesAsRead(f.mx, ROOM, [f.find(REPLY)], false);
      try {
        await vi.waitFor(() =>
          expect(send).toHaveBeenCalledWith(
            'POST',
            `/rooms/${encodeURIComponent(ROOM)}/receipt/m.read/${encodeURIComponent(tied ? REPLY : '$shown-finish')}`,
            undefined,
            { thread_id: ROOT }
          )
        );
        await settle();
        expect(f.threadCount()).toBe(partial ? 2 : 0);
      } finally {
        post.resolve(json({}));
        await read;
        send.mockRestore();
      }
      if (!partial && !edit) return;
      if (partial && kind !== 'markerless correction') {
        await f.deliver([], [], { state: false, counts: { room: 0, threads: { [ROOT]: 1 } } });
        expect(f.threadCount()).toBe(1);
      }
      // Repair puts the unheld activity into the thread without a room sync.
      const repaired = f.mx.getEventMapper()(missing);
      const stillUnread = partial && kind !== 'markerless correction';
      if (edit) {
        if (!missingParent) await f.decrypt(f.find(held.event_id), clear[REPLY]);
        await f.decrypt(
          repaired,
          stillUnread
            ? finishedContent(held.event_id)
            : { ...ordinaryEdit(false), 'm.relates_to': laterEdit.content['m.relates_to'] }
        );
        if (!missingParent) f.find(held.event_id).makeReplaced(repaired);
      } else await f.decrypt(repaired, regularReply);
      if (missingParent) {
        // Place the replacement in the live SDK segment without aggregating it onto a parent.
        thread.liveTimeline.addEvent(repaired, { toStartOfTimeline: false, addToState: false });
        expect(thread.events).toContain(repaired);
        expect(thread.findEventById(held.event_id)).toBeUndefined();
      } else thread.addEvents([repaired], false);
      if (tied) {
        const placed = thread.events.map((event) => event.getId());
        expect(placed.indexOf(REPLY)).toBeGreaterThanOrEqual(0);
        expect(placed.indexOf(missing.event_id)).toBeGreaterThan(placed.indexOf(REPLY));
      }
      thread.emit(ThreadEvent.Update, thread);
      await settle();
      expect(f.threadCount()).toBe(stillUnread ? 1 : 0);
      if (missingParent) thread.addEvents([f.mx.getEventMapper()(held)], false);
      await f.deliver([], [threadReceipt(missing.event_id)], {
        state: false,
        counts: { room: 0, threads: { [ROOT]: 0 } },
      });
      expect(f.threadCount()).toBe(0);
    }
  );

  it('count a thread the server counts whose events the device does not hold', async () => {
    const f = await fixture(true);
    await f.deliver(colleagueMessages(6, 20), [readMain('$msg-25', 130)], {
      limited: true,
      counts: { room: 0, threads: { '$gap-root': 3 } },
    });
    expect(f.totalCount()).toBe(3);
  });

  // Regression (P3-e2ee-F001, P3-e2ee-F003, P3-lane5-F002): a device that signed in after an
  // agent's reply, or that was offline while it streamed, got the reply's last edits and its title
  // notice in a limited sync, without the reply's first message. It counted the title notice while
  // it could not decrypt it (1, by chance right), and nothing once the keys came: 0, live and
  // after a reload, while the server counted the finished reply and the title (2) and every
  // other device showed 1.
  const streamingEdits = (count: number, fromTs: number): IEvent[] =>
    Array.from({ length: count }, (_, index) => {
      const edit = encrypted(`$stream-${index}`, AGENT, fromTs + index, editsReply);
      edit.content['io.mindroom.stream_status'] = 'streaming';
      return edit;
    });
  const replyWindow = (): IEvent[] => [
    ...streamingEdits(18, 12),
    finishingEdit('$done', REPLY, 40),
    encrypted('$title', AGENT, 41, inThread),
  ];
  const contentOf = (eventId: string) => {
    if (eventId === '$title') return titleNotice;
    if (eventId === '$done') return finishedContent(REPLY);
    return editContent('streaming');
  };
  const replyCounts = { room: 0, threads: { [ROOT]: 2 } };

  it('count an unread finished reply whose first message came before the sync, once keys arrive', async () => {
    const f = await fixture(true);
    f.serverHolds([encrypted(ROOT, ME, 10), streamedReply(REPLY, 11)]);
    const window = replyWindow();
    await f.deliver(window, [readMain(ROOT, 10)], { limited: true, counts: replyCounts });
    for (const event of window) await f.decrypt(f.find(event.event_id), undefined);
    // Without keys the device cannot tell the title notice from a message: the server's count.
    expect(f.totalCount()).toBe(2);

    // The keys come (recovery key or verification): the server's count without the title.
    for (const event of window) await f.decrypt(f.find(event.event_id), contentOf(event.event_id));
    expect([f.totalCount(), f.threadCount()]).toEqual([1, 1]);
  });

  it('count a finished reply streamed while the device was offline, also after a reload', async () => {
    const f = await fixture(true);
    await f.deliver([encrypted(ROOT, ME, 10), streamedReply(REPLY, 11)], [readMain(ROOT, 10)], {
      counts: { room: 0 },
    });
    await f.decrypt(f.find(ROOT), clear[ROOT]);
    await f.decrypt(f.find(REPLY), clear[REPLY]);
    expect(f.totalCount()).toBe(0);
    const window = replyWindow();
    await f.deliver(window, [], { limited: true, counts: replyCounts });
    for (const event of window) await f.decrypt(f.find(event.event_id), contentOf(event.event_id));
    expect(f.totalCount()).toBe(1);
    clients.splice(0).forEach((mx) => mx.stopClient());

    // The saved sync holds what came after the gap.
    const reloaded = await fixture(true);
    reloaded.serverHolds([encrypted(ROOT, ME, 10), streamedReply(REPLY, 11)]);
    await reloaded.deliver(window, [readMain(ROOT, 10)], { limited: true, counts: replyCounts });
    for (const event of window) {
      await reloaded.decrypt(reloaded.find(event.event_id), contentOf(event.event_id));
    }
    expect(reloaded.totalCount()).toBe(1);
  });

  // Regression (P3-e2ee-F001, a new session that holds the whole room): the terminal edit of an
  // unopened thread's reply waits in the thread's buffer, where the session never decrypts it, also
  // once the keys came. Push rules read on its ciphertext take it as an edit and count nothing, so
  // the finished reply counted 0 while the server counted it.
  it('count a finished reply whose terminal edit the session never decrypts', async () => {
    const f = await fixture(true);
    const window = [
      { ...member(ME), origin_server_ts: 1 },
      encrypted(ROOT, ME, 10),
      streamedReply(REPLY, 11),
      ...replyWindow(),
    ];
    await f.deliver(window, [], { counts: replyCounts });
    // Without keys: the server's count, the title notice included.
    for (const event of window.filter((e) => e.type === 'm.room.encrypted')) {
      if (event.event_id !== '$done') await f.decrypt(f.find(event.event_id), undefined);
    }
    expect(f.totalCount()).toBe(2);
    // The keys come; the terminal edit stays as it came.
    for (const event of window.filter((e) => e.type === 'm.room.encrypted')) {
      const id = event.event_id;
      if (id === '$done') continue;
      await f.decrypt(
        f.find(id),
        id === ROOT ? clear[ROOT] : id === REPLY ? clear[REPLY] : contentOf(id)
      );
    }
    expect([f.totalCount(), f.threadCount()]).toEqual([1, 1]);
  });

  // In an encrypted room only the client can see a mention. The server bundles a reply's newest
  // edit with the reply, and that copy stays encrypted until the reply is shown, while the SDK
  // decrypts the copy the sync brought. The count read the bundled copy, so a finished reply that
  // names the reader counted, but did not highlight, until the reader opened the room.
  it('highlight a finished reply that mentions the reader while its bundled edit stays encrypted', async () => {
    const f = await fixture(true);
    const bundled = finishingEdit('$done', REPLY, 40);
    const reply = {
      ...streamedReply(REPLY, 11),
      unsigned: { 'm.relations': { 'm.replace': bundled } },
    };
    const window = [
      { ...member(ME), origin_server_ts: 1 },
      encrypted(ROOT, ME, 10),
      reply,
      finishingEdit('$done', REPLY, 40),
      encrypted('$title', AGENT, 41, inThread),
    ];
    await f.deliver(window, [], { counts: replyCounts });
    await f.decrypt(f.find(ROOT), clear[ROOT]);
    await f.decrypt(f.find(REPLY), clear[REPLY]);
    await f.decrypt(f.find('$title'), titleNotice);
    // The copy the sync brought decrypts; the bundled one on the reply does not.
    await f.decrypt(f.find('$done'), {
      ...finishedContent(REPLY),
      'm.new_content': {
        msgtype: 'm.text',
        body: 'The build passed, reader.',
        'io.mindroom.stream_status': 'completed',
        'm.mentions': { user_ids: [ME] },
      },
    });
    expect(f.find(REPLY).replacingEvent()?.getClearContent()).toBeNull();

    expect([f.totalCount(), f.threadCount()]).toEqual([1, 1]);
    expect(f.room().getThreadUnreadNotificationCount(ROOT, NotificationCountType.Highlight)).toBe(
      1
    );
  });

  // Regression: when a provisional thread summary notice arrives after a streaming reply starts
  // and receives the reader's thread receipt before the reader leaves, the later terminal edit
  // must still be counted even though the read non-streamed notice sits between them in timeline
  // order.
  it('count a finished reply when a later provisional summary notice was read while it streamed', async () => {
    const readProvisional = {
      type: 'm.receipt',
      content: { $provisional: { 'm.read': { [ME]: { ts: 4, thread_id: ROOT } } } },
    };
    const initial = [
      encrypted(ROOT, ME, 1),
      streamedReply(REPLY, 2),
      encrypted('$provisional', AGENT, 3, inThread),
    ];
    const finish = [finishingEdit('$done', REPLY, 10), encrypted('$summary', AGENT, 11, inThread)];

    const f = await fixture(true);
    await f.deliver(initial, [readProvisional]);
    await f.decrypt(f.find(ROOT), clear[ROOT]);
    await f.decrypt(f.find(REPLY), clear[REPLY]);
    await f.decrypt(f.find('$provisional'), titleNotice);
    expect([f.threadCount(), f.totalCount()]).toEqual([0, 0]);

    await f.deliver(finish, [], { counts: { room: 0, threads: { [ROOT]: 2 } } });
    await f.decrypt(f.find('$done'), finishedContent(REPLY));
    await f.decrypt(f.find('$summary'), titleNotice);
    expect([f.threadCount(), f.totalCount()]).toEqual([1, 1]);
    clients.splice(0).forEach((mx) => mx.stopClient());

    // After a reload, all events re-decrypt with the same receipt on the provisional notice.
    const reloaded = await fixture(true);
    await reloaded.deliver([...initial, ...finish], [readProvisional], {
      counts: { room: 0, threads: { [ROOT]: 2 } },
    });
    await reloaded.decrypt(reloaded.find(ROOT), clear[ROOT]);
    await reloaded.decrypt(reloaded.find(REPLY), clear[REPLY]);
    await reloaded.decrypt(reloaded.find('$provisional'), titleNotice);
    await reloaded.decrypt(reloaded.find('$done'), finishedContent(REPLY));
    await reloaded.decrypt(reloaded.find('$summary'), titleNotice);
    expect([reloaded.threadCount(), reloaded.totalCount()]).toEqual([1, 1]);
  });

  it('stay read when the receipt is on the terminal edit or a summary notice after it', async () => {
    const events = [
      encrypted(ROOT, ME, 1),
      streamedReply(REPLY, 2),
      encrypted('$provisional', AGENT, 3, inThread),
      finishingEdit('$done', REPLY, 10),
      encrypted('$summary', AGENT, 11, inThread),
    ];

    for (const [receiptEventId, receiptTs] of [
      ['$done', 10],
      ['$summary', 11],
    ] as const) {
      const f = await fixture(true);
      await f.deliver(events, [
        {
          type: 'm.receipt',
          content: { [receiptEventId]: { 'm.read': { [ME]: { ts: receiptTs, thread_id: ROOT } } } },
        },
      ]);
      await f.decrypt(f.find(ROOT), clear[ROOT]);
      await f.decrypt(f.find(REPLY), clear[REPLY]);
      await f.decrypt(f.find('$provisional'), titleNotice);
      await f.decrypt(f.find('$done'), finishedContent(REPLY));
      await f.decrypt(f.find('$summary'), titleNotice);
      expect([f.threadCount(), f.totalCount()]).toEqual([0, 0]);
      clients.splice(0).forEach((mx) => mx.stopClient());
    }
  });

  // Regression: when a legacy saved-sync timeline is trimmed past an older read receipt whose
  // `takenTs` is newer than the kept messages, preserving the target's `origin_server_ts` keeps
  // unread counts, mention highlights, suppressed notices, and `markMainTimelineAsRead` intact.
  it.each([
    ['main', 'main'],
    ['unthreaded', undefined],
  ] as const)(
    'preserves unread counts, highlights, suppressed notices, and main-timeline read after trimming past an older %s receipt',
    async (_label, threadId) => {
      const messages = Array.from({ length: 60 }, (_, index) =>
        encrypted(`$msg-${index + 1}`, OTHER, 101 + index)
      );
      const receipt = {
        type: 'm.receipt',
        content: {
          '$msg-30': {
            'm.read': {
              [ME]: threadId ? { ts: 200, thread_id: threadId } : { ts: 200 },
            },
          },
        },
      };
      const legacy = new SyncAccumulator({ maxTimelineEntries: 500 });
      legacy.accumulate({
        next_batch: 'S_60',
        rooms: {
          join: {
            [ROOM]: {
              state: { events: [encryption, member(ME), member(OTHER)] },
              timeline: { events: messages, prev_batch: 'T0', limited: false },
              ephemeral: { events: [receipt] },
              account_data: { events: [] },
              summary: {},
              unread_notifications: { notification_count: 30, highlight_count: 0 },
            },
          },
        },
      } as unknown as ISyncResponse);
      const persisted = legacy.getJSON(true);

      const loadSaved = (trim: boolean) => {
        const reloaded = new SyncAccumulator({ maxTimelineEntries: 40 });
        reloaded.accumulate(
          {
            next_batch: persisted.nextBatch,
            rooms: persisted.roomsData,
            account_data: { events: persisted.accountData },
          },
          true
        );
        if (trim) trimSavedSyncTimelines(reloaded as unknown as SavedTimelineSync);
        return reloaded.getJSON();
      };

      for (const [trim, expectedEvents] of [
        [false, 60],
        [true, 20],
      ] as const) {
        const replay = loadSaved(trim);
        const saved = replay.roomsData.join[ROOM]!;
        expect(saved.timeline.events).toHaveLength(expectedEvents);

        const f = await fixture(true, replay);
        for (const event of saved.timeline.events) {
          const content =
            event.event_id === '$msg-55'
              ? { msgtype: 'm.text', body: 'ping @me', 'm.mentions': { user_ids: [ME] } }
              : event.event_id === '$msg-58'
                ? titleNotice
                : { msgtype: 'm.text', body: `message ${event.event_id}` };
          await f.decrypt(f.find(event.event_id), content);
        }
        // Server counted 30 unread (including the encrypted notice); client suppresses `$msg-58`
        // to 29 and detects the encrypted mention in `$msg-55` as 1 highlight.
        expect(f.totalCount()).toBe(29);
        expect(f.room().getUnreadNotificationCount(NotificationCountType.Highlight)).toBe(1);

        if (trim) {
          // Reading the main timeline must still advance past the trimmed `$msg-30` receipt.
          const sendReceipt = vi.spyOn(f.mx, 'sendReceipt');
          await markMainTimelineAsRead(f.mx, ROOM, false);
          expect(sendReceipt).toHaveBeenCalledTimes(1);
          expect(sendReceipt.mock.calls[0]?.[0]?.getId()).toBe('$msg-60');

          await f.deliver([], [readMain('$msg-50', 205)]);
          expect(f.totalCount()).toBe(9);
          expect(f.room().getUnreadNotificationCount(NotificationCountType.Highlight)).toBe(1);
          await f.deliver([], [readMain('$msg-60', 210)]);
          expect(f.totalCount()).toBe(0);
          expect(f.room().getUnreadNotificationCount(NotificationCountType.Highlight)).toBe(0);
        }
        clients.splice(0).forEach((mx) => mx.stopClient());
      }
    }
  );

  it.each(['later sync', 'same sync with a bundled parent'] as const)(
    'saves a detached encrypted finish named in the %s',
    async (delivery) => {
      keepEveryReceiptInSavedSync();
      const f = await fixture(true);
      const sync = new SyncAccumulator();
      Object.assign(f.mx.store, { backend: { syncAccumulator: sync } });
      vi.spyOn(f.mx.store, 'setSyncData').mockImplementation((data) => {
        sync.accumulate(data);
        return Promise.resolve();
      });
      const root = encrypted(ROOT, ME, 10);
      const reply = streamedReply(REPLY, 11);
      const finish = finishingEdit('$done', REPLY, 15);
      const receipt = {
        type: 'm.receipt',
        content: { $done: { 'm.read': { [ME]: { ts: 20, thread_id: ROOT } } } },
      };
      if (delivery === 'later sync') {
        await f.deliver([
          root,
          reply,
          encrypted('$tail', AGENT, 14, inThread),
          finish,
          encrypted('$correction', AGENT, 16, editsReply),
        ]);
        expect(f.find(REPLY).replacingEvent()).toBeFalsy();
        expect(f.threadCount()).toBe(2);
        await f.deliver([], [receipt]);
        expect(f.threadCount()).toBe(0);
      } else {
        root.unsigned = {
          'm.relations': {
            'm.thread': { count: 1, current_user_participated: false, latest_event: reply },
          },
        };
        await f.deliver([root]);
        expect(f.room().getThread(ROOT)?.replyToEvent?.getId()).toBe(REPLY);
        expect(f.room().findEventById(REPLY)).toBeUndefined();
        await f.deliver([finish], [receipt]);
        expect(f.room().findEventById(REPLY)).toBeUndefined();
      }
      expect(f.room().findEventById('$done')).toBeUndefined();
      expect(getThreadReceiptTargetTs(ME, ROOM, ROOT, '$done')).toBe(15);
      expect(sync.getJSON().roomsData.join[ROOM]?.ephemeral.events).toEqual([
        expect.objectContaining({
          content: {
            $done: {
              'm.read': { [ME]: { ts: 20, thread_id: ROOT, [SAVED_RECEIPT_EVENT_TS_KEY]: 15 } },
            },
          },
        }),
      ]);
    }
  );

  it('recounts a rootless encrypted thread when cached root adoption proves its receipt', async () => {
    const sync = new SyncAccumulator();
    sync.accumulate({
      next_batch: 'cached',
      rooms: {
        join: {
          [ROOM]: {
            state: { events: [encryption, member(ME), member(AGENT)] },
            timeline: { events: [encrypted('$tail', AGENT, 14, inThread)], prev_batch: 'p' },
            ephemeral: {
              events: [
                {
                  type: 'm.receipt',
                  content: { $done: { 'm.read': { [ME]: { ts: 20, thread_id: ROOT } } } },
                },
              ],
            },
          },
        },
      },
    } as unknown as ISyncResponse);
    const f = await fixture(true, sync.getJSON());
    const room = f.room();
    await f.decrypt(f.find('$tail'), {
      msgtype: 'm.text',
      body: 'Reply',
      'm.relates_to': inThread,
    });
    expect(room.getThread(ROOT)?.events.map((event) => event.getId())).toContain('$tail');
    expect(room.getThread(ROOT)?.rootEvent).toBeUndefined();
    expect(f.threadCount()).toBe(1);
    expect(exactThreadReceiptState(room, ME, ROOT).readUpToTs).toBeUndefined();

    const reply = streamedReply(REPLY, 11);
    reply.unsigned = { 'm.relations': { 'm.replace': finishingEdit('$done', REPLY, 15) } };
    const root = encrypted(ROOT, ME, 10);
    root.unsigned = {
      'm.relations': { 'm.thread': { count: 2, latest_event: reply } },
    };
    adoptCachedThreadRoot(room, new MatrixEvent(root));
    expect(room.findEventById('$done')).toBeUndefined();
    expect(exactThreadReceiptState(room, ME, ROOT).readUpToTs).toBe(15);
    await settle();
    expect(f.threadCount()).toBe(0);
  });

  it('keeps an unheld terminal-edit receipt read even when followed by an encrypted title notice', async () => {
    const f = await fixture(true);
    await f.deliver(
      [
        encrypted(ROOT, ME, 10),
        streamedReply(REPLY, 11),
        finishingEdit('$done', REPLY, 15),
        encrypted('$title', AGENT, 16, inThread),
      ],
      [
        {
          type: 'm.receipt',
          content: {
            $done: { 'm.read': { [ME]: { ts: 20, thread_id: ROOT } } },
            $elsewhere: { 'm.read': { [ME]: { ts: 1, thread_id: '$other' } } },
          },
        },
      ],
      { counts: { room: 0, threads: { [ROOT]: 1 } } }
    );
    await f.decrypt(f.find(ROOT), clear[ROOT]);
    await f.decrypt(f.find(REPLY), clear[REPLY]);
    await f.decrypt(f.find('$done'), finishedContent(REPLY));
    await f.decrypt(f.find('$title'), titleNotice);
    expect([f.threadCount(), f.totalCount()]).toEqual([0, 0]);
  });
});

const earlierMention = { msgtype: 'm.text', body: 'A mention', 'm.mentions': { user_ids: [ME] } };
const regularReply = { msgtype: 'm.text', body: 'A reply' };
const ordinaryEdit = (mention: boolean) => ({
  ...regularReply,
  'm.new_content': mention ? earlierMention : regularReply,
  'm.relates_to': editsReply,
});
const terminalMention = {
  ...editContent('completed'),
  'm.new_content': { ...earlierMention, 'io.mindroom.stream_status': 'completed' },
};
const threadReceipt = (id: string) => ({
  type: 'm.receipt',
  content: { [id]: { 'm.read': { [ME]: { ts: 900, thread_id: ROOT } } } },
});

const gapTail = () => [encrypted(ROOT, ME, 2), encrypted('$tail', AGENT, 30, inThread)];

const savedGap = () => {
  const saved = new SyncAccumulator();
  saved.accumulate({
    next_batch: 'saved',
    rooms: {
      join: {
        [ROOM]: {
          state: { events: [encryption, member(ME), member(AGENT)] },
          timeline: { events: gapTail(), prev_batch: 'older', limited: true },
          unread_thread_notifications: { [ROOT]: { notification_count: 4, highlight_count: 0 } },
        },
      },
    },
  } as unknown as ISyncResponse);
  return saved.getJSON();
};

const unreadGap = async (saved?: ReturnType<typeof savedGap>) => {
  const f = await fixture(true, saved);
  const fetchPage = vi.spyOn(f.mx, 'fetchRelations');
  const decryptCopy = vi.spyOn(f.mx, 'decryptEventIfNeeded');
  const hidden = encrypted(REPLY, AGENT, 10, inThread);
  const unread = { limited: true, counts: { room: 0, threads: { [ROOT]: 4 } } };
  const start = (receipts: unknown[] = [], options = unread) =>
    f.deliver(gapTail(), receipts, options);
  const highlight = () =>
    f.room().getThreadUnreadNotificationCount(ROOT, NotificationCountType.Highlight);
  return { ...f, fetchPage, decryptCopy, hidden, unread, start, highlight };
};

const pagePastJoin = async ({ mx, room }: Awaited<ReturnType<typeof unreadGap>>) => {
  const joinedRoom = room();
  const timeline = joinedRoom.getLiveTimeline();
  const thread = joinedRoom.getThread(ROOT);
  const heldReplies = thread?.events.map((event) => event.getId());
  expect(thread?.liveTimeline.getPaginationToken(Direction.Backward) ?? null).toBeNull();
  expect(timeline.getEvents()[0]!.getTs()).toBeGreaterThan(1);
  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValueOnce({
    start: 'before-1',
    end: 'before-page',
    chunk: [encrypted('$before-join', AGENT, 0)],
  });
  // The room page crosses the reader's join at ts=1 without filling the thread's gap.
  expect(await paginateRoomHistory(mx, joinedRoom, timeline, true, 20, false)).toBe(true);
  expect(timeline.getEvents()[0]?.getId()).toBe('$before-join');
  expect(thread?.events.map((event) => event.getId())).toEqual(heldReplies);
};

const redactionOf = (id: string): IEvent => ({
  ...encrypted('$redaction', AGENT, 40),
  type: 'm.room.redaction',
  redacts: id,
  content: { redacts: id },
});

const holdRelationsPage = ({ fetchPage }: Awaited<ReturnType<typeof unreadGap>>) => {
  type Page = Awaited<ReturnType<MatrixClient['fetchRelations']>>;
  let complete!: (page: Page) => void;
  fetchPage.mockReturnValueOnce(
    new Promise<Page>((resolve) => {
      complete = resolve;
    })
  );
  return complete;
};

// Hold just this Retry-After timer, without changing the SDK's sync or the other test timers.
const holdRetryDelay = (ms: number) => {
  const timeout = globalThis.setTimeout;
  const resume: (() => void)[] = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay !== ms) return timeout(callback, delay, ...args);
    const handle = timeout(() => undefined, delay);
    resume.push(() => {
      clearTimeout(handle);
      callback(...args);
    });
    return handle;
  });
  return resume;
};

describe('unloaded encrypted thread mentions', () => {
  afterEach(() => {
    clearThreadReceiptTargets(ME);
    stopCounts.splice(0).forEach((stop) => stop());
    clients.splice(0).forEach((mx) => mx.stopClient());
    vi.restoreAllMocks();
  });

  it('starts recovery only once an encrypted thread needs it', async () => {
    const recover = vi.spyOn(recoveryModule, 'recoverThreadMentions');
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [] });
    await f.start([], { limited: true, counts: { room: 0, threads: { [ROOT]: 0 } } });
    expect(recover).not.toHaveBeenCalled();
    await f.deliver([encrypted('$new-tail', AGENT, 40, inThread)], [], {
      counts: f.unread.counts,
      state: false,
    });
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
    expect(recover).toHaveBeenCalledOnce();
  });

  it('does not install recovery if the client closes during the import', async () => {
    const loaded = vi.fn();
    const recover = vi.fn();
    let finish!: () => void;
    const loading = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.doMock('./threadMentionRecovery', async () => {
      loaded();
      await loading;
      return { recoverThreadMentions: recover };
    });
    try {
      const f = await unreadGap();
      f.fetchPage.mockResolvedValue({ chunk: [] });
      await f.start();
      expect(f.fetchPage).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
      closeClient(f.mx);
      finish();
      await settle();
      expect(recover).not.toHaveBeenCalled();
    } finally {
      finish();
      vi.doUnmock('./threadMentionRecovery');
    }
  });

  it('retries a failed import on count-only reconnect after a cached start', async () => {
    const attempted = vi.fn();
    vi.doMock('./threadMentionRecovery', () => {
      attempted();
      throw new Error('chunk not available');
    });
    try {
      const f = await unreadGap(savedGap());
      expect(f.mx.getSyncState()).toBe(SyncState.Prepared);
      f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
      f.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
      });
      const roomEvent = vi.fn();
      f.mx.on(ClientEvent.Event, roomEvent);
      f.mx.on(RoomEvent.Timeline, roomEvent);
      const countsOnly = { counts: f.unread.counts, state: false };
      await f.deliver([], [], countsOnly);
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledOnce());
      expect(f.fetchPage).not.toHaveBeenCalled();
      f.failSync();
      await vi.waitFor(() => expect(f.mx.getSyncState()).toBe(SyncState.Reconnecting));
      vi.doUnmock('./threadMentionRecovery');
      f.mx.retryImmediately();
      await f.deliver([], [], countsOnly);
      await vi.waitFor(() => expect(f.mx.getSyncState()).toBe(SyncState.Syncing));
      expect(roomEvent).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(f.highlight()).toBe(1));
    } finally {
      vi.doUnmock('./threadMentionRecovery');
    }
  });

  it('installs recovery after its import resolves during a stop and restart', async () => {
    const loaded = vi.fn();
    let finish!: () => void;
    const loading = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.doMock('./threadMentionRecovery', async (original) => {
      loaded();
      await loading;
      return original();
    });
    try {
      const f = await unreadGap();
      f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
      f.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
      });
      await f.start();
      await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
      f.mx.stopClient();
      f.failSync();
      finish();
      await settle();
      expect(f.fetchPage).not.toHaveBeenCalled();
      await f.mx.startClient({ threadSupport: true });
      await f.deliver([], [], { counts: f.unread.counts, state: false });
      await vi.waitFor(() => expect(f.mx.getSyncState()).toBe(SyncState.Syncing));
      await vi.waitFor(() => expect(f.highlight()).toBe(1));
      expect(loaded).toHaveBeenCalledOnce();
    } finally {
      finish();
      vi.doUnmock('./threadMentionRecovery');
    }
  });

  it('stops trying the import after three syncing failures', async () => {
    const attempted = vi.fn();
    vi.doMock('./threadMentionRecovery', () => {
      attempted();
      throw new Error('chunk not available');
    });
    try {
      const f = await unreadGap();
      await f.start();
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledOnce());
      const countsOnly = { counts: f.unread.counts, state: false };
      await f.deliver([], [], countsOnly);
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledTimes(2));
      await f.deliver([], [], countsOnly);
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledTimes(3));
      await f.deliver([], [], countsOnly);
      await f.deliver([], [], countsOnly);
      expect(attempted).toHaveBeenCalledTimes(3);
      expect(f.fetchPage).not.toHaveBeenCalled();
      expect(f.threadCount()).toBe(4);
      expect(f.highlight()).toBe(0);
    } finally {
      vi.doUnmock('./threadMentionRecovery');
    }
  });

  it('probes the first unread thread registered after sync without another room event', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [] });
    await f.deliver([encrypted(ROOT, ME, 2)], [], f.unread);
    expect(f.room().getThread(ROOT)).toBeNull();
    expect(f.fetchPage).not.toHaveBeenCalled();
    f.room().createThread(ROOT, f.find(ROOT), [], false);
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
  });

  it.each([false, true])('bounds the probe (read point on page one: %s)', async (read) => {
    const f = await unreadGap();
    f.decryptCopy.mockResolvedValue(undefined);
    f.fetchPage
      .mockResolvedValueOnce({ chunk: [f.hidden], next_batch: 'second' })
      .mockResolvedValueOnce({ chunk: [], next_batch: 'third' })
      .mockResolvedValueOnce({ chunk: [], next_batch: 'fourth' })
      .mockResolvedValue({ chunk: [] });
    await f.start(read ? [threadReceipt(REPLY)] : []);
    expect(f.fetchPage.mock.calls.map(([, , , , options]) => options?.from)).toEqual(
      read ? [undefined] : [undefined, 'second', 'third']
    );
  });

  it('waits for live sync before loading recovery for a thread from saved sync', async () => {
    const recover = vi.spyOn(recoveryModule, 'recoverThreadMentions');
    const f = await fixture(true, savedGap());
    expect(recover).not.toHaveBeenCalled();
    expect(f.threadCount()).toBeGreaterThan(0);
    expect(f.relations).not.toHaveBeenCalled();
    await f.deliver([], [], { counts: { room: 0, threads: { [ROOT]: 4 } }, state: false });
    await vi.waitFor(() => expect(f.relations).toHaveBeenCalledOnce());
  });

  it('recovers a mention privately, leaves the total alone, and clears on another device’s receipt', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden], next_batch: 'older' });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
    });
    const announced = vi.fn();
    f.mx.on(MatrixEventEvent.Decrypted, announced);
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    expect(f.fetchPage).toHaveBeenCalledExactlyOnceWith(ROOM, ROOT, 'm.thread', null, {
      dir: Direction.Backward,
      limit: 100,
      localTimeoutMs: 8000,
      abortSignal: expect.any(AbortSignal),
    });
    expect(f.threadCount()).toBe(4);
    expect(f.room().findEventById(REPLY)).toBeUndefined();
    expect(f.room().getThread(ROOT)?.findEventById(REPLY)).toBeUndefined();
    expect(f.decryptCopy.mock.calls.find(([event]) => event.getId() === REPLY)?.[0].event).not.toBe(
      f.hidden
    );
    expect(announced.mock.calls.every(([event]) => event.getId() !== REPLY)).toBe(true);
    expect(f.hidden.type).toBe('m.room.encrypted');
    expect(f.hidden.content).not.toHaveProperty('body');
    await f.deliver([], [threadReceipt(REPLY)], { counts: f.unread.counts });
    expect(f.highlight()).toBe(0);
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it('keeps a recovered mention after paging back past the read point until a threaded receipt', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    expect(f.threadCount()).toBe(4);

    await pagePastJoin(f);
    expect(f.threadCount()).toBe(1);
    expect(f.highlight()).toBe(1);

    await f.deliver([], [threadReceipt(REPLY)], { counts: f.unread.counts, state: false });
    expect(f.highlight()).toBe(0);
    expect(f.threadCount()).toBe(1);
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it('recovers after a room page lands before the reader chunk loads', async () => {
    const loading = vi.fn();
    let load!: () => void;
    const gate = new Promise<void>((resolve) => {
      load = resolve;
    });
    vi.doMock('./threadMentionRecovery', async (original) => {
      loading();
      await gate;
      return original();
    });
    try {
      const f = await unreadGap();
      f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
      f.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
      });
      await f.start();
      await vi.waitFor(() => expect(loading).toHaveBeenCalledOnce());
      expect(f.fetchPage).not.toHaveBeenCalled();
      await pagePastJoin(f);
      load();
      await vi.waitFor(() => expect(f.highlight()).toBe(1));
      expect(f.fetchPage).toHaveBeenCalledOnce();

      await f.deliver([], [threadReceipt('$tail')], {
        counts: { room: 0, threads: { [ROOT]: 0 } },
        state: false,
      });
      expect(f.highlight()).toBe(0);
      await f.deliver([encrypted('$new-reply', AGENT, 60, inThread)], [], {
        counts: f.unread.counts,
        state: false,
      });
      // Unread again, but with no new gap, so the old eligibility must not start another read.
      expect(f.threadCount()).toBe(1);
      expect(f.fetchPage).toHaveBeenCalledOnce();
    } finally {
      load();
      vi.doUnmock('./threadMentionRecovery');
    }
  });

  it.each([
    { registered: true, counts: undefined },
    { registered: false, counts: { room: 0, threads: { [ROOT]: 0 } } },
    { registered: false, counts: undefined },
  ])(
    'forgets a gap on count-only sync before the reader loads (%j)',
    async ({ registered, counts }) => {
      const recover = vi.fn(recoveryModule.recoverThreadMentions);
      let load!: () => void;
      const gate = new Promise<void>((resolve) => {
        load = resolve;
      });
      vi.doMock('./threadMentionRecovery', async () => {
        await gate;
        return { recoverThreadMentions: recover };
      });
      try {
        const f = await unreadGap();
        f.fetchPage.mockResolvedValue({ chunk: [] });
        const events = registered ? gapTail() : [encrypted('$room-tail', ME, 30)];
        await f.deliver(events, [], f.unread);
        expect(f.threadCount()).toBe(4);
        expect(Boolean(f.room().getThread(ROOT))).toBe(registered);
        await pagePastJoin(f);
        await f.deliver([], [], { counts, state: false });
        expect(f.room().serverThreadUnreadNotifications?.[ROOT]?.notification_count ?? 0).toBe(0);
        // Unread again before the reader loads, with the room still past the read point.
        f.serverHolds([encrypted(ROOT, ME, 2)]);
        await f.deliver([encrypted('$new-reply', AGENT, 60, inThread)], [], {
          counts: f.unread.counts,
          state: false,
        });
        expect(f.room().getThread(ROOT)).not.toBeNull();
        expect(f.threadCount()).toBe(registered ? 2 : 1);
        load();
        await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
        await settle();
        expect(f.fetchPage).not.toHaveBeenCalled();
      } finally {
        load();
        vi.doUnmock('./threadMentionRecovery');
      }
    }
  );

  it('recovers after a room page lands while another thread holds the reader queue', async () => {
    const f = await unreadGap();
    const unblock = holdRelationsPage(f);
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
    });
    const other = '$other';
    try {
      await f.deliver(
        [
          ...gapTail(),
          encrypted(other, ME, 31),
          encrypted('$other-tail', AGENT, 50, { rel_type: 'm.thread', event_id: other }),
        ],
        [],
        { ...f.unread, counts: { room: 0, threads: { [ROOT]: 4, [other]: 2 } } }
      );
      await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
      expect(f.fetchPage.mock.calls[0]?.[1]).toBe(other);
      await pagePastJoin(f);
      expect(f.fetchPage).toHaveBeenCalledOnce();
      unblock({ chunk: [] });
      await vi.waitFor(() => expect(f.highlight()).toBe(1));
      expect(f.fetchPage.mock.calls.map(([, id]) => id)).toEqual([other, ROOT]);
    } finally {
      unblock({ chunk: [] });
    }
  });

  it('recovers after a room page for a thread previously known only from its server count', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
    });
    await f.deliver([encrypted('$room-tail', ME, 30)], [], f.unread);
    const room = f.room();
    expect(room.getThread(ROOT)).toBeNull();
    expect(room.findEventById(ROOT)).toBeUndefined();
    expect(f.threadCount()).toBe(4);
    await pagePastJoin(f);
    expect(f.fetchPage).not.toHaveBeenCalled();
    room.createThread(ROOT, new MatrixEvent(encrypted(ROOT, ME, 2)), [], false);
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it('finds the older hidden mention after a room page and redaction of the newer hit', async () => {
    const f = await unreadGap();
    const newer = encrypted('$newer-mention', AGENT, 20, inThread);
    f.fetchPage
      .mockResolvedValueOnce({ chunk: [newer, f.hidden] })
      .mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY || copy.getId() === newer.event_id)
        await f.decrypt(copy, earlierMention);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    await pagePastJoin(f);
    await f.deliver([redactionOf(newer.event_id)], [], { counts: f.unread.counts, state: false });
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    await f.deliver([], [threadReceipt(REPLY)], { counts: f.unread.counts, state: false });
    expect(f.highlight()).toBe(0);
  });

  it.each([
    { streamed: false, forked: true },
    { streamed: true, forked: true },
    { streamed: true, forked: false },
  ])(
    'recovers a pre-gap reply’s mention (streamed: $streamed, forked: $forked)',
    async ({ streamed, forked }) => {
      const f = await unreadGap();
      if (streamed) f.hidden.content['io.mindroom.stream_status'] = 'pending';
      const content = streamed ? clear[REPLY] : earlierMention;
      await f.deliver([encrypted(ROOT, ME, 2), f.hidden]);
      const original = f.find(REPLY);
      await f.decrypt(original, content);
      const thread = f.room().getThread(ROOT)!;
      const before = thread.liveTimeline;
      expect(thread.events).toContain(original);
      expect(f.highlight()).toBe(streamed ? 0 : 1);

      // The streaming reply finishes while offline; only the detached read brings the bundled edit.
      const finish = encrypted('$finish', AGENT, 20, editsReply);
      finish.content['io.mindroom.stream_status'] = 'completed';
      const recovered = streamed
        ? { ...f.hidden, unsigned: { 'm.relations': { 'm.replace': finish } } }
        : f.hidden;
      f.fetchPage.mockResolvedValue({ chunk: [recovered] });
      f.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() === REPLY) await f.decrypt(copy, content);
        if (copy.getId() === finish.event_id) await f.decrypt(copy, terminalMention);
      });
      const roomBefore = f.room().getLiveTimeline();
      const latest = encrypted('$after-gap-reply', AGENT, 41, inThread);
      const unrelated = encrypted('$after-gap-message', AGENT, 40);
      await f.deliver(forked ? [unrelated, latest] : [unrelated], [], {
        ...f.unread,
        state: false,
      });
      expect(f.room().getLiveTimeline()).not.toBe(roomBefore);
      if (forked) {
        const liveReply = f.find(latest.event_id);
        await f.decrypt(liveReply, regularReply);
        expect(thread.liveTimeline).not.toBe(before);
        expect(thread.events).toContain(liveReply);
        expect(thread.events.map((event) => event.getId())).not.toContain(REPLY);
      } else {
        expect(thread.liveTimeline).toBe(before);
        expect(thread.events).toContain(original);
        expect(getFinishingEdit(original)).toBeUndefined();
      }
      expect(thread.findEventById(REPLY)).toBe(original);
      await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(f.highlight()).toBe(1));
    }
  );

  it.each([false, true])('uses a bundled terminal edit (already read: %s)', async (read) => {
    const f = await unreadGap();
    const finish = encrypted('$finish', AGENT, 20, editsReply);
    f.hidden.unsigned = { 'm.relations': { 'm.replace': finish } };
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, clear[REPLY]);
      if (copy.getId() === '$finish')
        await f.decrypt(copy, {
          ...editContent('completed'),
          'm.new_content': { ...earlierMention, 'io.mindroom.stream_status': 'completed' },
        });
    });
    await f.start(read ? [threadReceipt('$finish')] : []);
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
    await settle();
    expect(f.highlight()).toBe(read ? 0 : 1);
    if (!read) {
      await f.deliver([], [threadReceipt('$finish')], { counts: f.unread.counts });
      expect(f.highlight()).toBe(0);
    }
  });

  it.each([false, true])(
    'replaces a redacted mention (redaction targets a terminal edit: %s)',
    async (streamed) => {
      const f = await unreadGap();
      const finish = encrypted('$finish', AGENT, 20, editsReply);
      if (streamed) f.hidden.unsigned = { 'm.relations': { 'm.replace': finish } };
      f.fetchPage.mockResolvedValueOnce({ chunk: [f.hidden] }).mockResolvedValue({ chunk: [] });
      f.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() === REPLY) await f.decrypt(copy, streamed ? clear[REPLY] : earlierMention);
        if (copy.getId() === '$finish')
          await f.decrypt(copy, {
            ...editContent('completed'),
            'm.new_content': { ...earlierMention, 'io.mindroom.stream_status': 'completed' },
          });
      });
      await f.start();
      await vi.waitFor(() => expect(f.highlight()).toBe(1));
      await f.deliver([redactionOf(streamed ? '$finish' : REPLY)], [], { counts: f.unread.counts });
      await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledTimes(2));
      expect(f.highlight()).toBe(0);
      await f.deliver([encrypted('$next', AGENT, 50, inThread)], [], { counts: f.unread.counts });
      expect(f.fetchPage).toHaveBeenCalledTimes(2);
    }
  );

  it('ignores a stale reply in a relations response after its redaction syncs', async () => {
    const f = await unreadGap();
    const complete = holdRelationsPage(f);
    const decrypted = vi.fn();
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() !== REPLY) return;
      await f.decrypt(copy, earlierMention);
      decrypted();
    });
    await f.start();
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
    await f.deliver([redactionOf(REPLY)], [], { counts: f.unread.counts });
    complete({ chunk: [f.hidden] });
    await vi.waitFor(() => expect(decrypted).toHaveBeenCalledOnce());
    expect(f.highlight()).toBe(0);
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it('drops a hit on a count-only sync that omits the thread', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    await f.deliver([], [], { state: false });
    expect(f.highlight()).toBe(0);
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it('aborts recovery on live sync after the SDK unregisters a thread', async () => {
    const f = await unreadGap();
    const finish = holdRelationsPage(f);
    try {
      await f.start();
      await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
      const signal = f.fetchPage.mock.calls[0]?.[4]?.abortSignal;
      expect(signal?.aborted).toBe(false);
      const room = f.room();
      expect(room.getThread(ROOT)).not.toBeNull();
      // The SDK no longer lists or returns a thread once it unregisters it.
      vi.spyOn(room, 'getThreads').mockReturnValue([]);
      vi.spyOn(room, 'getThread').mockReturnValue(null);
      await f.deliver([], [], { state: false });
      expect(signal?.aborted).toBe(true);
      expect(f.fetchPage).toHaveBeenCalledOnce();
    } finally {
      finish({ chunk: [] });
      await settle();
    }
  });

  it('recovers a new mention after the thread is read and its room has another sync gap', async () => {
    const f = await unreadGap();
    const later = encrypted('$later-mention', AGENT, 50, inThread);
    f.fetchPage
      .mockResolvedValueOnce({ chunk: [f.hidden] })
      .mockResolvedValueOnce({ chunk: [later] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY || copy.getId() === '$later-mention')
        await f.decrypt(copy, earlierMention);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    await f.deliver([], [threadReceipt('$tail')], { counts: { room: 0, threads: { [ROOT]: 0 } } });
    expect(f.highlight()).toBe(0);
    expect(f.threadCount()).toBe(0);
    expect(f.fetchPage).toHaveBeenCalledOnce();
    await f.deliver([encrypted('$later-tail', AGENT, 60, inThread)], [], f.unread);
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    expect(f.fetchPage).toHaveBeenCalledTimes(2);
  });

  it('rechecks a detached copy when its key arrives, without a second request', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, undefined);
    });
    await f.start();
    const getCopy = () => f.decryptCopy.mock.calls.find(([event]) => event.getId() === REPLY)?.[0];
    await vi.waitFor(() => expect(getCopy()?.isDecryptionFailure()).toBe(true));
    expect(f.highlight()).toBe(0);
    await f.decrypt(getCopy()!, earlierMention);
    expect(f.highlight()).toBe(1);
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'recovers a late terminal mention (server count reached zero: %s)',
    async (read) => {
      const f = await unreadGap();
      const readReply = encrypted('$read-reply', AGENT, 20, inThread);
      f.fetchPage.mockResolvedValue({ chunk: read ? [readReply, f.hidden] : [f.hidden] });
      let detached: MatrixEvent | undefined;
      f.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() !== REPLY) return;
        detached = copy;
        await f.decrypt(copy, clear[REPLY]);
      });
      await f.start();
      await vi.waitFor(() => expect(detached?.getClearContent()).toBeTruthy());
      expect(f.highlight()).toBe(0);

      if (read) {
        await f.decrypt(f.find('$tail'), { ...regularReply, msgtype: 'm.notice' });
        await f.deliver([], [threadReceipt(readReply.event_id)], {
          counts: { room: 0, threads: { [ROOT]: 0 } },
          state: false,
        });
        expect(f.threadCount()).toBe(0);
        expect(f.fetchPage).toHaveBeenCalledOnce();
      }

      const finish = encrypted('$finish', AGENT, 40, editsReply);
      finish.content['io.mindroom.stream_status'] = 'completed';
      await f.deliver([finish], [], { counts: f.unread.counts, state: false });
      expect(f.room().findEventById(REPLY)).toBeUndefined();
      expect(f.room().getThread(ROOT)?.findEventById(REPLY)).toBeUndefined();
      expect(getFinishingEdit(detached!)).toBe(f.find('$finish'));
      expect(f.highlight()).toBe(0);
      await f.decrypt(f.find('$finish'), terminalMention);
      expect(f.highlight()).toBe(1);
      expect(f.fetchPage).toHaveBeenCalledTimes(read ? 2 : 1);
      await f.deliver([], [threadReceipt('$finish')], { counts: f.unread.counts, state: false });
      expect(f.highlight()).toBe(0);
      expect(f.fetchPage).toHaveBeenCalledTimes(read ? 2 : 1);
    }
  );

  it('keeps the newest effective mention on a page after a partial receipt', async () => {
    const f = await unreadGap();
    f.hidden.unsigned = {
      'm.relations': { 'm.replace': encrypted('$finish', AGENT, 25, editsReply) },
    };
    const ordinary = encrypted('$ordinary', AGENT, 20, inThread);
    f.fetchPage.mockResolvedValue({ chunk: [ordinary, f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, clear[REPLY]);
      if (copy.getId() === '$ordinary') await f.decrypt(copy, earlierMention);
      if (copy.getId() === '$finish') await f.decrypt(copy, terminalMention);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    await f.deliver([], [threadReceipt('$ordinary')], { counts: f.unread.counts, state: false });
    expect(f.fetchPage).toHaveBeenCalledOnce();
    expect(f.highlight()).toBe(1);
    await f.deliver([], [threadReceipt('$finish')], { counts: f.unread.counts, state: false });
    expect(f.highlight()).toBe(0);
  });

  it.each([false, true])(
    'observes push actions after an ordinary edit of a held reply (initial mention: %s)',
    async (initialMention) => {
      const f = await fixture(true);
      stopCounts.push(keepUnopenedThreadEditsShown(f.mx));
      const highlight = () =>
        f.room().getThreadUnreadNotificationCount(ROOT, NotificationCountType.Highlight);
      await f.deliver([encrypted(ROOT, ME, 2), encrypted(REPLY, AGENT, 10, inThread)]);
      await f.decrypt(f.find(REPLY), initialMention ? earlierMention : regularReply);
      expect(highlight()).toBe(Number(initialMention));
      await f.deliver([encrypted('$edit', AGENT, 20, editsReply)], [], { state: false });
      await f.decrypt(f.find('$edit'), ordinaryEdit(!initialMention));
      expect(f.find(REPLY).getContent().body).toBe(
        initialMention ? regularReply.body : earlierMention.body
      );
      expect(highlight()).toBe(Number(initialMention));
    }
  );

  it.each([false, true])(
    'uses an ordinary bundled edit like a freshly decrypted held reply (initial mention: %s)',
    async (initialMention) => {
      const content = initialMention ? earlierMention : regularReply;
      const edit = encrypted('$edit', AGENT, 20, editsReply);
      const bundle = { 'm.relations': { 'm.replace': edit } };
      const held = await fixture(true);
      const original = { ...encrypted(REPLY, AGENT, 10, inThread), unsigned: bundle };
      await held.deliver([encrypted(ROOT, ME, 2), original]);
      const applied = held.find(REPLY).replacingEvent();
      expect(applied?.getId()).toBe('$edit');
      await held.decrypt(applied!, ordinaryEdit(!initialMention));
      await held.decrypt(held.find(REPLY), content);
      const expected = Number(!initialMention);
      expect(
        held.room().getThreadUnreadNotificationCount(ROOT, NotificationCountType.Highlight)
      ).toBe(expected);

      const detached = await unreadGap();
      detached.hidden.unsigned = bundle;
      detached.fetchPage.mockResolvedValue({ chunk: [detached.hidden] });
      detached.decryptCopy.mockImplementation(async (copy) => {
        if (copy.getId() === REPLY) await detached.decrypt(copy, content);
        if (copy.getId() === '$edit') await detached.decrypt(copy, ordinaryEdit(!initialMention));
      });
      await detached.start();
      await vi.waitFor(() => expect(detached.fetchPage).toHaveBeenCalledOnce());
      await settle();
      expect(detached.room().findEventById(REPLY)).toBeUndefined();
      expect(detached.highlight()).toBe(expected);
    }
  );

  it('finds an older mention behind a provisional hit that an edit removes', async () => {
    const f = await unreadGap();
    f.hidden.unsigned = {
      'm.relations': { 'm.replace': encrypted('$edit', AGENT, 20, editsReply) },
    };
    const older = encrypted('$older', AGENT, 5, inThread);
    f.fetchPage
      .mockResolvedValueOnce({ chunk: [f.hidden], next_batch: 'older' })
      .mockResolvedValue({ chunk: [older] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === '$edit') await f.decrypt(copy, undefined);
      if (copy.getId() === REPLY || copy.getId() === '$older')
        await f.decrypt(copy, earlierMention);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    const edit = f.decryptCopy.mock.calls.find(([copy]) => copy.getId() === '$edit')![0];
    await f.decrypt(edit, ordinaryEdit(false));
    expect(f.highlight()).toBe(1);
    expect(f.fetchPage).toHaveBeenCalledTimes(2);
  });

  it('clears a detached mention when its ordinary replacement decrypts later', async () => {
    const f = await unreadGap();
    const edit = encrypted('$edit', AGENT, 20, editsReply);
    f.hidden.unsigned = { 'm.relations': { 'm.replace': edit } };
    f.fetchPage.mockResolvedValue({ chunk: [f.hidden] });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() === REPLY) await f.decrypt(copy, earlierMention);
      if (copy.getId() === '$edit') await f.decrypt(copy, undefined);
    });
    await f.start();
    await vi.waitFor(() => expect(f.highlight()).toBe(1));
    const copyOf = (id: string) =>
      f.decryptCopy.mock.calls.find(([event]) => event.getId() === id)![0];
    expect(copyOf(REPLY).getPushActions()?.tweaks?.highlight).toBe(true);
    expect(copyOf('$edit').isDecryptionFailure()).toBe(true);

    await f.decrypt(copyOf('$edit'), ordinaryEdit(false));
    expect(copyOf(REPLY).getContent().body).toBe(regularReply.body);
    expect(f.fetchPage).toHaveBeenCalledOnce();
    expect(f.highlight()).toBe(0);
  });

  it('bounds a relations request and retries the SDK local timeout', async () => {
    const f = await unreadGap();
    const resume = holdRetryDelay(1000);
    f.fetchPage
      .mockRejectedValueOnce(new DOMException('Timed out', 'AbortError'))
      .mockResolvedValue({ chunk: [] });
    await f.start();
    await vi.waitFor(() => expect(resume).toHaveLength(1));
    expect(f.fetchPage.mock.calls[0]?.[4]).toMatchObject({
      localTimeoutMs: 8000,
      abortSignal: expect.any(AbortSignal),
    });
    resume[0]!();
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledTimes(2));
  });

  it('retains at most one pending copy when a later page fails and retries', async () => {
    const f = await unreadGap();
    const waiting = new Set<MatrixEvent>();
    vi.spyOn(f.mx, 'getCrypto').mockReturnValue({
      eventDecryptor: {
        getEventsPendingRoomKey: () => [...waiting],
        removeEventFromPendingList: (copy: MatrixEvent) => waiting.delete(copy),
      },
    } as unknown as NonNullable<ReturnType<MatrixClient['getCrypto']>>);
    const rateLimit = new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 5 }, 429);
    let older = 0;
    f.fetchPage.mockImplementation(async (_room, _thread, _relation, _type, options) => {
      if (!options?.from) return { chunk: [f.hidden], next_batch: 'older' };
      if (++older < 3) throw rateLimit;
      return { chunk: [] };
    });
    f.decryptCopy.mockImplementation(async (copy) => {
      if (copy.getId() !== REPLY) return;
      waiting.add(copy);
      await f.decrypt(copy, undefined);
    });
    await f.start();
    await vi.waitFor(() => expect(older).toBe(3));
    expect(waiting.size).toBe(1);
    const [latest] = waiting;
    expect(latest?.isDecryptionFailure()).toBe(true);
    if (latest) await f.decrypt(latest, earlierMention);
    expect(f.highlight()).toBe(1);
  });

  it('grows the wait for transient failures and stops retrying until a timeline reset', async () => {
    const f = await unreadGap();
    const waits: number[] = [];
    const timeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay !== undefined && [1000, 2000, 4000, 8000].includes(delay)) {
        waits.push(delay);
        return timeout(callback, 10, ...args);
      }
      return timeout(callback, delay, ...args);
    });
    f.fetchPage.mockRejectedValue(new MatrixError({ errcode: 'M_UNKNOWN' }, 503));
    await f.start();
    await vi.waitFor(() => expect(f.fetchPage.mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(waits.slice(0, 3)).toEqual([1000, 2000, 4000]);
    await f.deliver([], [], { counts: f.unread.counts, state: false });
    expect(f.fetchPage).toHaveBeenCalledTimes(4);
    f.fetchPage.mockResolvedValue({ chunk: [] });
    await f.deliver([encrypted('$new-tail', AGENT, 50, inThread)], [], f.unread);
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledTimes(5));
  });

  it('does not fetch in a muted room, even with a stale server count', async () => {
    const f = await unreadGap();
    await f.mx.getPushRules();
    f.mx.pushRules?.global.override?.unshift({
      rule_id: ROOM,
      default: false,
      enabled: true,
      ...roomMuteRule(ROOM),
    });
    await f.start();
    expect(f.highlight()).toBe(0);
    expect(f.fetchPage).not.toHaveBeenCalled();
  });

  it.each(['muted', 'deleted'])('does not retry after the room is %s', async (change) => {
    const f = await unreadGap();
    const delay = 1379;
    const resume = holdRetryDelay(delay);
    f.fetchPage
      .mockRejectedValueOnce(
        new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: delay }, 429)
      )
      .mockResolvedValue({ chunk: [] });
    await f.start();
    await vi.waitFor(() => expect(resume).toHaveLength(1));
    expect(f.fetchPage).toHaveBeenCalledOnce();

    if (change === 'muted') {
      const rule = { rule_id: ROOM, default: false, enabled: true, ...roomMuteRule(ROOM) };
      await f.deliverPushRules({
        global: { ...pushRules.global, override: [rule, ...pushRules.global.override] },
      });
      expect(isRoomMuted(f.mx.pushRules, ROOM)).toBe(true);
    } else {
      f.mx.store.removeRoom(ROOM);
      f.mx.emit(ClientEvent.DeleteRoom, ROOM);
    }
    resume[0]!();
    await settle();
    expect(f.fetchPage).toHaveBeenCalledOnce();
  });

  it('uses one request across streaming edits, then one more after a room timeline reset', async () => {
    const f = await unreadGap();
    f.fetchPage.mockResolvedValue({ chunk: [] });
    await f.start();
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
    for (const i of [1, 2, 3]) {
      const edit = encrypted(`$stream-${i}`, AGENT, 30 + i, { ...editsReply, event_id: '$tail' });
      edit.content['io.mindroom.stream_status'] = 'streaming';
      // eslint-disable-next-line no-await-in-loop -- edits arrive in separate syncs
      await f.deliver([edit], [], { counts: { room: 0, threads: { [ROOT]: 4 + i } } });
    }
    expect(f.fetchPage).toHaveBeenCalledTimes(1);
    await f.deliver([encrypted('$new-tail', AGENT, 50, inThread)], [], f.unread);
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledTimes(2));
  });

  it('honors a rate limit before any queued thread or retry starts', async () => {
    const f = await unreadGap();
    f.fetchPage
      .mockRejectedValueOnce(
        new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 600 }, 429)
      )
      .mockResolvedValue({ chunk: [] });
    const second = '$second';
    await f.deliver(
      [
        encrypted(ROOT, ME, 2),
        encrypted(second, ME, 3),
        encrypted('$second-tail', AGENT, 20, { rel_type: 'm.thread', event_id: second }),
        encrypted('$tail', AGENT, 30, inThread),
      ],
      [],
      { ...f.unread, counts: { room: 0, threads: { [ROOT]: 4, [second]: 2 } } }
    );
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
    expect(f.fetchPage.mock.calls[0]?.[1]).toBe(ROOT);
    f.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    await settle();
    expect(f.fetchPage).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledTimes(3), 2000);
  });

  it('holds the client queue on a rate limit that exhausts the failing thread', async () => {
    const f = await unreadGap();
    const delay = 1379;
    const resume = holdRetryDelay(delay);
    const second = '$second';
    let tries = 0;
    f.fetchPage.mockImplementation(async (_room, thread) => {
      if (thread !== ROOT) return { chunk: [] };
      throw new MatrixError(
        { errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: ++tries === 4 ? delay : 5 },
        429
      );
    });
    await f.deliver(
      [
        encrypted(ROOT, ME, 2),
        encrypted(second, ME, 3),
        encrypted('$second-tail', AGENT, 20, { rel_type: 'm.thread', event_id: second }),
        encrypted('$tail', AGENT, 30, inThread),
      ],
      [],
      { ...f.unread, counts: { room: 0, threads: { [ROOT]: 4, [second]: 2 } } }
    );
    await vi.waitFor(() => expect(tries).toBe(4));
    const requested = () => f.fetchPage.mock.calls.map(([, thread]) => thread);
    expect(requested()).toEqual([ROOT, ROOT, ROOT, ROOT]);
    expect(resume).toHaveLength(1);
    resume[0]!();
    await vi.waitFor(() => expect(requested()).toEqual([ROOT, ROOT, ROOT, ROOT, second]));
  });

  it('discards an in-flight response on client close', async () => {
    const f = await unreadGap();
    const finish = holdRelationsPage(f);
    await f.start();
    await vi.waitFor(() => expect(f.fetchPage).toHaveBeenCalledOnce());
    closeClient(f.mx);
    expect(f.fetchPage.mock.calls[0]?.[4]?.abortSignal?.aborted).toBe(true);
    finish({ chunk: [f.hidden] });
    await settle();
    expect(f.decryptCopy.mock.calls.every(([event]) => event.getId() !== REPLY)).toBe(true);
    expect(f.highlight()).toBe(0);
  });
});
