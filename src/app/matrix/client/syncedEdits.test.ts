import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  type MatrixClient,
} from 'matrix-js-sdk';
import { EventEmitter } from 'events';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  getCurrentReplyPhase,
  getFinishingEdit,
  getSyncedEdit,
  hasStreamEnded,
  keepSyncedEdits,
  onSyncedEditForgotten,
  rememberRelistedFinish,
} from './syncedEdits';
import { isEventStreaming } from '../../event-store/threads/useThreadStreamingState';
import { getSerializedReplacementEvent } from '../editEvent';
import { registerTrustClient } from '../protocol/agentTrustStore';
import {
  getRenderableAnnotationsByKey,
  isAgentStopButton,
  isStaleStopReactionKey,
} from '../protocol/stopReaction';
import { installEventContentGuard, trustAgentsOfViewer } from '../protocol/untrustedContent';
import { getEditedEvent } from '../room';

// Regression (P2-e2ee-F002): a device without the room's keys showed a stopped reply as streaming
// for good. The SDK never puts an edit it cannot decrypt on its reply, but MindRoom keeps each
// edit's stream status outside the encrypted payload.

const AGENT = '@mindroom_helper:example.org';
const FOREIGN_AGENT = '@mindroom_x:evil.org';

beforeAll(() => {
  installEventContentGuard();
  trustAgentsOfViewer('@viewer:example.org');
});

const reply = new MatrixEvent({
  type: 'm.room.encrypted',
  event_id: '$reply',
  room_id: '!room:example.org',
  sender: AGENT,
  origin_server_ts: 1,
  content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
});

const edit = (eventId: string, ts: number, status: string, sender = AGENT) =>
  new MatrixEvent({
    type: 'm.room.encrypted',
    event_id: eventId,
    room_id: '!room:example.org',
    sender,
    origin_server_ts: ts,
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'opaque',
      'io.mindroom.stream_status': status,
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    },
  });

const decrypt = async (
  event: MatrixEvent,
  content: Record<string, unknown> = { msgtype: 'm.text', body: 'done' }
) => {
  await event.attemptDecryption({
    decryptEvent: async () => ({ clearEvent: { type: 'm.room.message', content } }),
  } as never);
  return event;
};

describe('reply status from the event content guard', () => {
  const streaming = { msgtype: 'm.text', body: 'Hello', 'io.mindroom.stream_status': 'streaming' };
  const timelineSet = {
    relations: { getChildEventsForEvent: () => undefined },
  } as unknown as Parameters<typeof isEventStreaming>[2];

  it.each(['@alice:example.org', FOREIGN_AGENT])(
    'ignores a plaintext stream status from %s',
    (sender) => {
      const message = new MatrixEvent({
        ...reply.event,
        type: 'm.room.message',
        sender,
        content: streaming,
      });
      expect(isEventStreaming(message, undefined, timelineSet)).toBe(false);
    }
  );

  it('never treats a foreign sender’s encrypted reaction as a Stop button', async () => {
    const message = new MatrixEvent({
      ...reply.event,
      sender: FOREIGN_AGENT,
      content: { ...reply.event.content, ...streaming },
    });
    const reaction = new MatrixEvent({ type: 'm.reaction', sender: FOREIGN_AGENT });
    expect(getCurrentReplyPhase(message)).toBeUndefined();
    await decrypt(message, streaming);
    expect(isAgentStopButton('🛑', [reaction], message)).toBe(false);
    expect(isStaleStopReactionKey('🛑', message)).toBe(false);
  });

  it('keeps ordinary reactions on a decrypted federated reply that finished for unread accounting', async () => {
    const sender = '@mindroom_bot:other.example';
    const message = new MatrixEvent({ ...reply.event, sender });
    const finish = edit('$done', 2, 'completed', sender);
    const reaction = new MatrixEvent({ type: 'm.reaction', sender: '@alice:example.org' });
    const annotations = [['🛑', new Set([reaction])]];
    const relations = {
      getSortedAnnotationsByKey: () => annotations,
    } as unknown as Parameters<typeof getRenderableAnnotationsByKey>[0];
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => null,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    mx.emit(ClientEvent.Event, finish);
    expect(getFinishingEdit(message)).toBe(finish);
    expect(getCurrentReplyPhase(message)).toBeUndefined();
    expect(isStaleStopReactionKey('🛑', message)).toBe(true);

    await decrypt(message, streaming);
    await decrypt(finish, {
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Done',
        'io.mindroom.stream_status': 'completed',
      },
    });
    message.makeReplaced(finish);
    expect(getCurrentReplyPhase(message)).toBeUndefined();
    expect(isStaleStopReactionKey('🛑', message)).toBe(false);
    expect(getRenderableAnnotationsByKey(relations, message)).toEqual(annotations);
    expect(isEventStreaming(message, relations, timelineSet)).toBe(false);
    expect(getFinishingEdit(message)).toBe(finish);
  });

  it('prefers decrypted status to a stale clear envelope from a trusted sender', async () => {
    const message = new MatrixEvent({
      ...reply.event,
      content: { ...reply.event.content, ...streaming },
    });
    await decrypt(message, { ...streaming, 'io.mindroom.stream_status': 'completed' });
    expect(isEventStreaming(message, undefined, timelineSet)).toBe(false);
    expect(isStaleStopReactionKey('🛑', message)).toBe(true);
  });

  it('reads roomless bundled edits from an anchored custom agent through the SDK and detached readers', () => {
    const viewer = '@viewer:example.org';
    const sender = '@custom:example.org';
    const roomId = '!room:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
    const room = new Room(roomId, mx, viewer);
    mx.store.storeRoom(room);
    const state = (type: string, content: Record<string, unknown>, stateKey = '') =>
      new MatrixEvent({ type, sender: AGENT, content, state_key: stateKey, room_id: roomId });
    room.currentState.setStateEvents([
      state('m.room.create', { room_version: '12' }),
      state('m.room.power_levels', {}),
      state('io.mindroom.router', { user_id: AGENT }),
      state('io.mindroom.accounts', { accounts: [sender] }, AGENT),
    ]);
    const dispose = registerTrustClient(mx);
    const stop = keepSyncedEdits(mx);
    try {
      const message = new MatrixEvent({ ...reply.event, sender });
      const bundled = new MatrixEvent({
        ...edit('$bundled', 2, 'streaming', sender).event,
        room_id: undefined,
      });
      message.makeReplaced(bundled);
      expect(bundled.getRoomId()).toBeUndefined();
      expect(bundled.getClearContent()).toBeNull();
      expect(getCurrentReplyPhase(message)).toBe('live');
      const reaction = new MatrixEvent({ type: 'm.reaction', sender });
      expect(isAgentStopButton('🛑', [reaction], message)).toBe(true);

      const detached = (replacement: MatrixEvent['event']) =>
        new MatrixEvent({
          ...reply.event,
          sender,
          unsigned: { 'm.relations': { 'm.replace': replacement } },
        });
      const encryptedTarget = detached(bundled.event);
      expect(encryptedTarget.replacingEvent()).toBeNull();
      expect(
        getCurrentReplyPhase(encryptedTarget, getSerializedReplacementEvent(encryptedTarget))
      ).toBe('live');

      const clearBundle = {
        ...bundled.event,
        type: 'm.room.message',
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
          'm.new_content': {
            msgtype: 'm.text',
            body: 'Still working',
            'io.mindroom.stream_status': 'streaming',
          },
        },
      };
      const clearTarget = detached(clearBundle);
      const timeline = room.getUnfilteredTimelineSet();
      expect(clearTarget.replacingEvent()).toBeNull();
      const shown = getEditedEvent('$reply', clearTarget, timeline);
      expect(shown?.getOriginalContent()['m.new_content']).toMatchObject({
        body: 'Still working',
        'io.mindroom.stream_status': 'streaming',
      });
      expect(isEventStreaming(clearTarget, undefined, timeline)).toBe(true);
      expect(clearBundle.room_id).toBeUndefined();
    } finally {
      stop();
      dispose();
    }
  });
});

describe('the edit that finished a reply', () => {
  it('is known from its status in the clear, without the room keys', () => {
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => null,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    expect(getFinishingEdit(reply)).toBeUndefined();

    mx.emit(ClientEvent.Event, edit('$streaming', 2, 'streaming'));
    expect(getFinishingEdit(reply)).toBeUndefined();

    // Only the reply's sender can finish it.
    mx.emit(ClientEvent.Event, edit('$forged', 3, 'completed', '@someone:example.org'));
    expect(getFinishingEdit(reply)).toBeUndefined();

    mx.emit(ClientEvent.Event, edit('$stopped', 4, 'cancelled'));
    expect(getFinishingEdit(reply)?.getId()).toBe('$stopped');
    // The newest edit, whoever sent it; the rows keep to their sender's.
    expect(getSyncedEdit('$reply')?.getId()).toBe('$stopped');
  });
});

it('prefers a same-timestamp replacement with a lower event ID to the original reply', () => {
  const mx = Object.assign(new EventEmitter(), {
    getRoom: () => null,
  }) as unknown as MatrixClient;
  keepSyncedEdits(mx);
  mx.emit(ClientEvent.Event, edit('$edit', reply.getTs(), 'streaming'));
  expect(getCurrentReplyPhase(reply)).toBe('live');
});

describe('the copy of a finishing edit the client counts by', () => {
  it('is the newest edit, and of two copies of one edit the one the client can read', async () => {
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => null,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    const withBundle = new MatrixEvent({ ...reply.event });
    // The server's copy bundled with the reply stays encrypted; the sync's copy decrypts.
    withBundle.makeReplaced(edit('$done', 5, 'completed'));
    const synced = edit('$done', 5, 'completed');
    mx.emit(ClientEvent.Event, synced);
    await decrypt(synced);
    expect(getFinishingEdit(withBundle)).toBe(synced);

    // A newer finishing edit wins, readable or not.
    const later = edit('$later', 6, 'completed');
    withBundle.makeReplaced(later);
    expect(getFinishingEdit(withBundle)).toBe(later);
  });
});

describe('a redacted edit the client kept', () => {
  it('no longer says whether the reply still streams', () => {
    const room = { redactedBundledEdits: new Set<string>() };
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => room,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    mx.emit(ClientEvent.Event, edit('$streaming', 2, 'streaming'));
    expect(getCurrentReplyPhase(reply)).toBe('live');

    // The room takes a redaction of the edit, which it knew only from the reply's bundle.
    room.redactedBundledEdits.add('$streaming');

    expect(getSyncedEdit('$reply')).toBeUndefined();
    expect(getCurrentReplyPhase(reply)).toBeUndefined();
  });

  it('stays forgotten once the account forgets the room and joins it again', () => {
    let room = { redactedBundledEdits: new Set<string>() };
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => room,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    mx.emit(ClientEvent.Event, edit('$streaming', 2, 'streaming'));
    // The redaction comes with the sync, and the room takes it.
    room.redactedBundledEdits.add('$streaming');
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        type: 'm.room.redaction',
        event_id: '$redaction',
        room_id: '!room:example.org',
        sender: AGENT,
        origin_server_ts: 3,
        redacts: '$streaming',
        content: { redacts: '$streaming' },
      })
    );

    // Forgetting the room drops it with its record; joining it again brings a new room.
    mx.emit(ClientEvent.DeleteRoom, '!room:example.org');
    room = { redactedBundledEdits: new Set<string>() };

    expect(getSyncedEdit('$reply')).toBeUndefined();
  });
});

describe('an encrypted retry the client cannot decrypt', () => {
  it.each([
    ['a late finish', 100, false],
    ['a redacted finish', 200, true],
  ] as const)('streams again after %s', async (_, finishTs, redact) => {
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => null,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    const finish = edit('$a-finish', finishTs, 'completed');
    const retry = edit('$z-retry', 200, 'streaming');
    const reaction = new MatrixEvent({ type: 'm.reaction', sender: AGENT });
    const timelineSet = {
      relations: { getChildEventsForEvent: () => undefined },
    } as unknown as Parameters<typeof isEventStreaming>[2];

    mx.emit(ClientEvent.Event, finish);
    if (redact) {
      finish.makeRedacted(
        new MatrixEvent({ type: 'm.room.redaction', sender: AGENT, redacts: '$a-finish' }),
        {} as Parameters<MatrixEvent['makeRedacted']>[1]
      );
    }
    expect(hasStreamEnded(reply)).toBe(true);
    expect(getCurrentReplyPhase(reply)).toBe('ended');
    expect(isEventStreaming(reply, undefined, timelineSet)).toBe(false);
    expect(isStaleStopReactionKey('🛑', reply)).toBe(true);

    mx.emit(ClientEvent.Event, retry);
    await retry.attemptDecryption({
      decryptEvent: () => Promise.reject(new Error('missing key')),
    } as never);
    expect(retry.isDecryptionFailure()).toBe(true);
    if (!redact) {
      await decrypt(finish);
      mx.emit(MatrixEventEvent.Decrypted, finish);
    }
    expect(getCurrentReplyPhase(reply)).toBe('live');
    expect(hasStreamEnded(reply)).toBe(false);
    expect(isEventStreaming(reply, undefined, timelineSet)).toBe(true);
    expect(isStaleStopReactionKey('🛑', reply)).toBe(false);
    expect(isAgentStopButton('🛑', [reaction], reply)).toBe(true);

    // Opening the original reply, even with the old finish applied, still allows stopping the retry.
    const readable = await decrypt(new MatrixEvent({ ...reply.event }));
    if (!redact) readable.makeReplaced(finish);
    expect(isStaleStopReactionKey('🛑', readable)).toBe(false);
    expect(isAgentStopButton('🛑', [reaction], readable)).toBe(true);

    mx.emit(ClientEvent.Event, edit('$approval', 300, 'approval_pending'));
    expect(isAgentStopButton('🛑', [reaction], reply)).toBe(false);
    expect(isStaleStopReactionKey('🛑', reply)).toBe(true);
    expect(getCurrentReplyPhase(readable)).toBe('paused');
    expect(hasStreamEnded(readable)).toBe(false);
    expect(isEventStreaming(readable, undefined, timelineSet)).toBe(false);
    expect(isStaleStopReactionKey('🛑', readable)).toBe(false);
    expect(isAgentStopButton('🛑', [reaction], readable)).toBe(false);
  });
});

// Regression (P3-webkit-cards-F004): the agent redacted the edit that finished its streamed reply.
// The reply went back to the edit before, which says it streams, and the card of every device that
// had watched it read "streaming" until a reload.
describe('a finishing edit that is redacted', () => {
  const plain = (eventId: string, ts: number, content: Record<string, unknown>) =>
    new MatrixEvent({
      type: 'm.room.message',
      event_id: eventId,
      room_id: '!room:example.org',
      sender: AGENT,
      origin_server_ts: ts,
      content,
    });
  const streamedEdit = (eventId: string, ts: number, status: string) =>
    plain(eventId, ts, {
      msgtype: 'm.text',
      body: `* ${eventId}`,
      'm.new_content': { msgtype: 'm.text', body: eventId, 'io.mindroom.stream_status': status },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$streamed' },
      'io.mindroom.stream_status': status,
    });
  const timelineSet = {
    relations: { getChildEventsForEvent: () => undefined },
  } as unknown as Parameters<typeof isEventStreaming>[2];

  it('leaves the reply finished, until a newer revision streams', () => {
    const room = { redactedBundledEdits: new Set<string>() };
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => room,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    const reply = plain('$streamed', 1, {
      msgtype: 'm.text',
      body: 'Thinking...',
      'io.mindroom.stream_status': 'streaming',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    });
    const middle = streamedEdit('$middle', 2, 'streaming');
    const finish = streamedEdit('$finish', 3, 'completed');
    [middle, finish].forEach((edit) => mx.emit(ClientEvent.Event, edit));
    reply.makeReplaced(finish);
    expect(isEventStreaming(reply, undefined, timelineSet)).toBe(false);

    // The redaction strips the finishing edit, and the reply shows the edit before it again.
    finish.makeRedacted(
      plain('$redaction', 4, { redacts: '$finish' }),
      {} as Parameters<MatrixEvent['makeRedacted']>[1]
    );
    reply.makeReplaced(middle);
    expect(getFinishingEdit(reply)).toBeUndefined();
    expect(isEventStreaming(reply, undefined, timelineSet)).toBe(false);

    // A revision after the finish streams again.
    const resumed = streamedEdit('$resumed', 5, 'streaming');
    mx.emit(ClientEvent.Event, resumed);
    reply.makeReplaced(resumed);
    expect(isEventStreaming(reply, undefined, timelineSet)).toBe(true);
  });
});

describe('relisted finishes', () => {
  const start = () => {
    const roomId = '!room:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId: AGENT });
    const room = new Room(roomId, mx, AGENT, { timelineSupport: true });
    mx.store.storeRoom(room);
    mx.clientRunning = true;
    const stop = keepSyncedEdits(mx);
    const message = (id: string, content: Record<string, unknown>, ts = 1) =>
      new MatrixEvent({
        event_id: id,
        room_id: roomId,
        sender: AGENT,
        origin_server_ts: ts,
        type: 'm.room.message',
        content: { msgtype: 'm.text', ...content },
      });
    const held = message('$pending', {
      body: 'Thinking…',
      'io.mindroom.stream_status': 'pending',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    });
    const replacement = (id: string, status?: string, targetId = '$pending') =>
      message(
        id,
        {
          'm.new_content': {
            msgtype: 'm.text',
            body: id,
            ...(status && { 'io.mindroom.stream_status': status }),
          },
          'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
        },
        2
      );
    const finish = replacement('$finish', 'completed');
    const recover = () => rememberRelistedFinish(mx, '$pending', finish);
    const shown = () => getEditedEvent('$pending', held, undefined)?.getContent()['m.new_content'];
    return { mx, room, message, held, replacement, finish, recover, shown, stop };
  };

  it('withdraws a displaced finish when the SDK accepts its redaction', async () => {
    const { room, message, held, finish, recover, shown, stop } = start();
    const root = message('$root', { body: 'Question' });
    const thread = room.createThread('$root', root, [], false);
    const listReply = (reply: MatrixEvent) =>
      thread.setServerThreadSummary({
        unsigned: {
          'm.relations': {
            'm.thread': {
              count: 2,
              latest_event: reply.event,
              'io.mindroom.latest_reply': reply.event,
            },
          },
        },
      });
    listReply(
      new MatrixEvent({
        ...held.event,
        unsigned: { 'm.relations': { 'm.replace': structuredClone(finish.event) } },
      })
    );
    const changed: string[] = [];
    const unwatch = onSyncedEditForgotten((id) => changed.push(id));
    try {
      recover();
      listReply(
        message('$newer-reply', { body: 'New reply', 'm.relates_to': held.getRelation() }, 3)
      );
      expect(shown()).toMatchObject({ body: '$finish', 'io.mindroom.stream_status': 'completed' });
      const redact = new MatrixEvent({
        ...message('$redaction', { redacts: '$finish' }, 4).event,
        type: 'm.room.redaction',
        redacts: '$finish',
      });
      await room.addLiveEvents([redact], { addToState: false });
      expect(redact.getAssociatedId()).toBe('$finish');
      expect(shown()).toBeUndefined();
      expect(getFinishingEdit(held)).toBeUndefined();
      expect(hasStreamEnded(held)).toBe(true);
      expect(changed).toContain('$pending');
    } finally {
      unwatch();
      stop();
    }
  });

  it('keeps terminal activity through a tied correction but permits a later resume', () => {
    const { mx, held, replacement, recover, shown, stop } = start();
    try {
      recover();
      mx.emit(ClientEvent.Event, replacement('$z-correction'));
      expect(shown()).toMatchObject({ body: '$z-correction' });
      expect(getFinishingEdit(held)?.getId()).toBe('$finish');
      expect(hasStreamEnded(held)).toBe(true);
      mx.emit(ClientEvent.Event, replacement('$zz-resume', 'streaming'));
      expect(hasStreamEnded(held)).toBe(false);
    } finally {
      stop();
    }
  });

  it.each(['eviction', 'supersession', 'delete', 'stop'] as const)(
    'releases its SDK lease on %s',
    (cause) => {
      const { mx, room, finish, replacement, recover, stop } = start();
      try {
        recover();
        expect(room.getKnownEvent('$finish')).toBe(finish);
        switch (cause) {
          case 'delete':
            mx.emit(ClientEvent.DeleteRoom, room.roomId);
            break;
          case 'stop':
            stop();
            break;
          case 'supersession':
            mx.emit(ClientEvent.Event, replacement('$z-terminal', 'completed'));
            break;
          case 'eviction':
            for (let i = 0; i < 5000; i += 1)
              mx.emit(ClientEvent.Event, replacement(`$edit-${i}`, 'completed', `$reply-${i}`));
            break;
        }
        expect(room.getKnownEvent('$finish')).toBeUndefined();
        expect(getSyncedEdit('$pending', mx)?.getId()).toBe(
          cause === 'supersession' ? '$z-terminal' : undefined
        );
      } finally {
        stop();
      }
    }
  );

  it('reuses an SDK row and does not release another owner’s row', () => {
    const { mx, room, finish, shown, stop } = start();
    try {
      room.addKnownEvent(finish);
      rememberRelistedFinish(mx, '$pending', new MatrixEvent(structuredClone(finish.event)));
      expect(shown()).toMatchObject({ body: '$finish' });
      expect(getSyncedEdit('$pending', mx)).toBe(finish);
    } finally {
      stop();
    }
    expect(room.getKnownEvent('$finish')).toBe(finish);
  });
});

// Each map keeps 5,000 messages (`REMEMBERED_LIMIT`). A full map was emptied at once, so the edit
// that finished a reply nobody can decrypt went with it, and the reply read as streaming again.
describe('a full map of kept edits', () => {
  const LIMIT = 5000;
  const editOf = (messageId: string, eventId: string, ts: number, status: string) => {
    const event = edit(eventId, ts, status);
    event.event.content = {
      ...event.event.content,
      'm.relates_to': { rel_type: 'm.replace', event_id: messageId },
    };
    return event;
  };
  const start = () => {
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => null,
    }) as unknown as MatrixClient;
    keepSyncedEdits(mx);
    return mx;
  };
  /** Finishing edits of `count` other messages, `$other<from>` onwards. */
  const fill = (mx: MatrixClient, from: number, count: number) => {
    for (let i = from; i < from + count; i += 1) {
      mx.emit(ClientEvent.Event, editOf(`$other${i}`, `$edit${i}`, 2, 'completed'));
    }
  };

  it('drops its oldest message only, and keeps the edit that finished a newer one', () => {
    const mx = start();
    fill(mx, 0, LIMIT - 1);
    mx.emit(ClientEvent.Event, edit('$stopped', 4, 'cancelled'));
    // Every map is full now; the next message is one too many.
    fill(mx, LIMIT, 1);

    expect(getSyncedEdit('$reply')?.getId()).toBe('$stopped');
    expect(getFinishingEdit(reply)?.getId()).toBe('$stopped');
    expect(getCurrentReplyPhase(reply)).toBe('ended');
    expect(hasStreamEnded(reply)).toBe(true);
    expect(getSyncedEdit('$other0')).toBeUndefined();
    expect(getSyncedEdit('$other1')?.getId()).toBe('$edit1');
    expect(getSyncedEdit(`$other${LIMIT}`)?.getId()).toBe(`$edit${LIMIT}`);
  });

  it('tells its listeners each message a full map drops, until they stop listening', () => {
    const mx = start();
    const forgotten: string[] = [];
    const stop = onSyncedEditForgotten((messageId) => forgotten.push(messageId));
    fill(mx, 0, LIMIT);
    expect(forgotten).toEqual([]);

    // Three maps keep a finishing edit, and each drops its oldest message.
    fill(mx, LIMIT, 1);
    expect(forgotten).toEqual(['$other0', '$other0', '$other0']);

    stop();
    fill(mx, LIMIT + 1, 1);
    expect(forgotten).toHaveLength(3);
  });

  it('counts a message as new again when it gets a newer edit', () => {
    const mx = start();
    fill(mx, 0, 1);
    mx.emit(ClientEvent.Event, edit('$streaming', 2, 'streaming'));
    fill(mx, 1, LIMIT - 2);
    // The second oldest message of the full maps gets its finishing edit.
    mx.emit(ClientEvent.Event, edit('$stopped', 4, 'cancelled'));
    // Two more messages: the two oldest go, and the reply is no longer one of them.
    fill(mx, LIMIT, 2);

    expect(getSyncedEdit('$reply')?.getId()).toBe('$stopped');
    expect(getSyncedEdit('$other0')).toBeUndefined();
    expect(getSyncedEdit('$other1')).toBeUndefined();
    expect(getSyncedEdit('$other2')?.getId()).toBe('$edit2');
  });
});
