import { createClient, Room, RoomStateEvent, MatrixEvent, type IEvent } from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  isTrustedMindroomResponder,
  registerTrustClient,
  setKnownMindroomAgents,
} from './agentTrustStore';
import { isRoomOwnerUserId } from './roomAgentTrust';
import { EVENT_NONCE_KEY } from './eventNonce';
import {
  getAppliedEdit,
  installEventContentGuard,
  isTrustedAgentSender,
  isUsableEdit,
  sanitizeContent,
  sanitizeRelation,
  trustAgentsOfViewer,
} from './untrustedContent';

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const FOREIGN_AGENT = '@mindroom_helper:elsewhere.example';
const PERSON = '@person:example.org';

const event = (sender: unknown, content: unknown, id = '$event'): MatrixEvent =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: '!room:example.org',
    event_id: id,
    sender,
    origin_server_ts: 1,
    content,
  } as Partial<IEvent>);

const RUN = { version: 1, model: { display_name: 'Survey Model' } };

beforeAll(() => {
  installEventContentGuard();
  trustAgentsOfViewer(VIEWER);
});

it.each([123, true, {}, [AGENT], null].map((sender) => ({ sender })))(
  'reads content from a non-string sender ($sender)',
  ({ sender }) => {
    expect(isTrustedAgentSender(sender)).toBe(false);
    const malformed = event(sender, []);
    expect(malformed.getSender()).toBeUndefined();
    expect(malformed.getContent()).toEqual({});
    expect(malformed.getOriginalContent()).toEqual({});
    expect(malformed.getWireContent()).toEqual({});

    const content = { body: 'Hi', 'io.mindroom.ai_run': RUN };
    const keyed = event(sender, content);
    expect(keyed.getContent()).toEqual({ body: 'Hi' });
    expect(keyed.getOriginalContent()).toEqual({ body: 'Hi' });
    expect(keyed.getWireContent()).toEqual(content);
  }
);

describe('sanitizeRelation', () => {
  it('keeps a well-formed relation as the same object', () => {
    const relation = {
      rel_type: 'm.thread',
      event_id: '$root',
      'm.in_reply_to': { event_id: '$root' },
    };
    expect(sanitizeRelation(relation)).toBe(relation);
  });

  it.each([
    ['a string', 'm.thread'],
    ['an array', ['m.thread']],
    ['a type that is an object', { rel_type: { a: 1 }, event_id: '$root' }],
    ['a target that is an object', { rel_type: 'm.thread', event_id: { a: 1 } }],
    ['a target that is a number', { rel_type: 'm.replace', event_id: 7 }],
    ['a reaction key that is an object', { rel_type: 'm.annotation', event_id: '$a', key: {} }],
  ])('drops a relation that is %s', (_name, relation) => {
    expect(sanitizeRelation(relation)).toBeUndefined();
  });

  it('drops only a reply target of the wrong shape', () => {
    expect(
      sanitizeRelation({ rel_type: 'm.thread', event_id: '$root', 'm.in_reply_to': '$root' })
    ).toEqual({ rel_type: 'm.thread', event_id: '$root' });
    expect(sanitizeRelation({ 'm.in_reply_to': { event_id: 4 } })).toEqual({});
  });
});

describe('sanitizeContent', () => {
  it('answers an empty object for content that is not an object', () => {
    expect(sanitizeContent('text', true)).toEqual({});
    expect(sanitizeContent(null, true)).toEqual({});
    expect(sanitizeContent([1, 2], true)).toEqual({});
  });

  it('drops an m.new_content that is not an object', () => {
    expect(sanitizeContent({ body: '* x', 'm.new_content': 'text' }, true)).toEqual({
      body: '* x',
    });
    expect(sanitizeContent({ body: '* x', 'm.new_content': null }, true)).toEqual({ body: '* x' });
  });

  it.each([false, true])(
    'strips both nonce layers from message content (trusted: %s)',
    (trusted) => {
      expect(
        sanitizeContent(
          {
            [EVENT_NONCE_KEY]: 'outer',
            'm.new_content': { body: 'edit', [EVENT_NONCE_KEY]: 'inner' },
          },
          trusted
        )
      ).toEqual({ 'm.new_content': { body: 'edit' } });
    }
  );

  it('strips agent keys from a person, also inside m.new_content, and keeps them from an agent', () => {
    const content = {
      body: 'hello',
      'io.mindroom.ai_run': RUN,
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.long_text': { version: 2 },
      'm.new_content': { body: 'hello', 'io.mindroom.tool_trace': { version: 2 } },
    };
    expect(sanitizeContent(content, false)).toEqual({
      body: 'hello',
      'io.mindroom.long_text': { version: 2 },
      'm.new_content': { body: 'hello' },
    });
    expect(sanitizeContent(content, true)).toBe(content);
  });
});

describe('isTrustedAgentSender', () => {
  it('trusts only mindroom_ accounts on a viewer’s homeserver', () => {
    expect(isTrustedAgentSender(AGENT)).toBe(true);
    expect(isTrustedAgentSender(FOREIGN_AGENT)).toBe(false);
    expect(isTrustedAgentSender(PERSON)).toBe(false);
    expect(isTrustedAgentSender(undefined)).toBe(false);
  });
});

describe('installEventContentGuard', () => {
  it('keeps repaired wire content separate from a detached message read', () => {
    const content = {
      body: '* detached',
      [EVENT_NONCE_KEY]: 'outer',
      'm.new_content': { body: 'detached', [EVENT_NONCE_KEY]: 'inner' },
      'm.relates_to': { rel_type: 'm.replace', event_id: 42 },
    };
    const detached = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$detached',
      content: content as unknown as IEvent['content'],
    });
    const wire = detached.getWireContent();
    expect(wire).toEqual({
      body: '* detached',
      [EVENT_NONCE_KEY]: 'outer',
      'm.new_content': content['m.new_content'],
    });
    expect(detached.getWireContent()).toBe(wire);
    expect(detached.getContent()).toEqual({
      body: '* detached',
      'm.new_content': { body: 'detached' },
    });
    expect(detached.getContent()).toBe(detached.getOriginalContent());
    expect(content['m.relates_to'].event_id).toBe(42);
  });

  it('leaves decrypted originals and mixed replacements intact for raw SDK readers', async () => {
    const createEncrypted = (id: string) =>
      new MatrixEvent({
        type: 'm.room.encrypted',
        event_id: id,
        sender: PERSON,
        content: { ciphertext: 'opaque', [EVENT_NONCE_KEY]: 'wire' },
      });
    const decrypt = (encrypted: MatrixEvent, content: IEvent['content']) =>
      encrypted.attemptDecryption({
        decryptEvent: () => Promise.resolve({ clearEvent: { type: 'm.room.message', content } }),
      } as never);

    const original = createEncrypted('$original');
    expect(original.getContent()).toEqual({ ciphertext: 'opaque' });
    const plaintext = { body: 'original', [EVENT_NONCE_KEY]: 'original' };
    await decrypt(original, plaintext);
    expect(original.getContent()).toEqual({ body: 'original' });
    expect(original.getContent()).toBe(original.getOriginalContent());
    expect(original.getClearContent()).toBe(plaintext);

    const encryptedEdit = createEncrypted('$encrypted-edit');
    const replacement = {
      body: '* updated',
      [EVENT_NONCE_KEY]: 'outer',
      'm.new_content': { body: 'updated', [EVENT_NONCE_KEY]: 'inner' },
    };
    await decrypt(encryptedEdit, replacement);
    original.makeReplaced(encryptedEdit);
    expect(original.getContent()).toEqual({ body: 'updated' });
    expect(encryptedEdit.getOriginalContent()).toEqual({
      body: '* updated',
      'm.new_content': { body: 'updated' },
    });
    expect(encryptedEdit.getClearContent()).toBe(replacement);
    expect(encryptedEdit.getWireContent()[EVENT_NONCE_KEY]).toBe('wire');

    const decodedEdit = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$decoded-edit',
      sender: PERSON,
      content: { ...replacement, 'm.new_content': { body: 'again', [EVENT_NONCE_KEY]: 'decoded' } },
    });
    original.makeReplaced(decodedEdit);
    expect(original.getContent()).toEqual({ body: 'again' });
    expect(original.getOriginalContent()).toEqual({ body: 'original' });
    expect(decodedEdit.getWireContent()['m.new_content']).toEqual({
      body: 'again',
      [EVENT_NONCE_KEY]: 'decoded',
    });
  });

  it('ignores an edit whose m.new_content is not an object', () => {
    for (const newContent of ['not an object', 42, ['a'], null, true]) {
      const target = event(PERSON, { msgtype: 'm.text', body: 'original' }, '$target');
      const edit = event(
        PERSON,
        {
          msgtype: 'm.text',
          body: '* edit',
          'm.new_content': newContent,
          'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        },
        '$edit'
      );
      target.makeReplaced(edit);
      expect(target.getContent()).toEqual({ msgtype: 'm.text', body: 'original' });
      expect(edit.getContent()['m.new_content']).toBeUndefined();
      // Nothing shows the message as edited.
      expect(target.replacingEvent()).toBeNull();
      // The SDK's applied edit stays known, for the note on an edit that could not be decrypted.
      expect(getAppliedEdit(target)).toBe(edit);
    }
  });

  it('keeps an encrypted edit that has not decrypted yet', () => {
    const target = event(PERSON, { msgtype: 'm.text', body: 'original' }, '$target');
    const edit = new MatrixEvent({
      type: 'm.room.encrypted',
      room_id: '!room:example.org',
      event_id: '$encrypted-edit',
      sender: PERSON,
      origin_server_ts: 2,
      content: {
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'opaque',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
      },
    });
    target.makeReplaced(edit);
    expect(target.replacingEvent()).toBe(edit);
  });

  it('keeps an edit that could not be decrypted when a copy of it is applied again', async () => {
    const target = event(PERSON, { msgtype: 'm.text', body: 'original' }, '$target');
    const encryptedEdit = () =>
      new MatrixEvent({
        type: 'm.room.encrypted',
        room_id: '!room:example.org',
        event_id: '$withheld-edit',
        sender: PERSON,
        origin_server_ts: 2,
        content: {
          algorithm: 'm.megolm.v1.aes-sha2',
          ciphertext: 'opaque',
          'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        },
      });
    const failed = encryptedEdit();
    target.makeReplaced(failed);
    await failed.attemptDecryption({
      decryptEvent: () =>
        Promise.reject(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'withheld')
        ),
    } as never);
    expect(failed.isDecryptionFailure()).toBe(true);
    // Code that applies the newest edit it sees does not see this one, and puts back a fresh copy
    // of it from the message's bundle, which nothing decrypts.
    expect(target.replacingEvent()).toBeNull();
    target.makeReplaced(encryptedEdit());
    expect(getAppliedEdit(target)).toBe(failed);

    // A copy that decrypted, and another edit, still replace it.
    const decrypted = encryptedEdit();
    await decrypted.attemptDecryption({
      decryptEvent: () =>
        Promise.resolve({
          clearEvent: {
            type: 'm.room.message',
            content: {
              msgtype: 'm.text',
              body: '* changed',
              'm.new_content': { msgtype: 'm.text', body: 'changed' },
              'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
            },
          },
        }),
    } as never);
    target.makeReplaced(decrypted);
    expect(getAppliedEdit(target)).toBe(decrypted);
    expect(target.getContent()).toEqual({ msgtype: 'm.text', body: 'changed' });
    const newer = event(
      PERSON,
      {
        msgtype: 'm.text',
        body: '* newer',
        'm.new_content': { msgtype: 'm.text', body: 'newer' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
      },
      '$newer-edit'
    );
    target.makeReplaced(newer);
    expect(getAppliedEdit(target)).toBe(newer);
  });

  it('applies a well-formed edit, without the agent keys a person wrote into it', () => {
    const target = event(PERSON, { msgtype: 'm.text', body: 'original' }, '$target');
    const edit = event(
      PERSON,
      {
        msgtype: 'm.text',
        body: '* changed',
        'm.new_content': {
          msgtype: 'm.text',
          body: 'changed',
          'io.mindroom.stream_status': 'streaming',
        },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
      },
      '$edit'
    );
    target.makeReplaced(edit);
    expect(target.getContent()).toEqual({ msgtype: 'm.text', body: 'changed' });
  });

  it('keeps the agent keys of an agent reply and its edits', () => {
    const reply = event(AGENT, {
      msgtype: 'm.text',
      body: 'answer',
      'io.mindroom.ai_run': RUN,
      'io.mindroom.stream_status': 'completed',
    });
    expect(reply.getContent()['io.mindroom.ai_run']).toBe(RUN);
    expect(reply.getContent()['io.mindroom.stream_status']).toBe('completed');
  });

  it("strips the agent keys from a person's message and from a foreign mindroom_ account", () => {
    for (const sender of [PERSON, FOREIGN_AGENT]) {
      const message = event(sender, {
        msgtype: 'm.text',
        body: 'imitation',
        'io.mindroom.ai_run': RUN,
        'io.mindroom.stream_status': 'streaming',
        'io.mindroom.tool_trace': { version: 2, events: [] },
        'io.mindroom.reasoning': { text: 'imitated' },
        'io.mindroom.live_reasoning_segments': [{ start: 0, after_tool: 0 }],
        'io.mindroom.compactions': [
          { id: 'a', phase: 'mid_turn', after_tool: 0, status: 'success', before_tokens: 1 },
        ],
        'io.mindroom.live_compactions': [
          { id: 'a', phase: 'mid_turn', after_tool: 0, status: 'running', before_tokens: 1 },
        ],
        // A transcript would show other members' names and avatars beside words they never said.
        'io.mindroom.call_transcript': {
          duration_seconds: 60,
          turns: [{ sender: AGENT, text: 'Approve the transfer.' }],
        },
      });
      expect(message.getContent()).toEqual({ msgtype: 'm.text', body: 'imitation' });
      expect(message.getOriginalContent()).toBe(message.getContent());
    }
  });

  it('gives relations of the wrong shape no thread, reply or relation', () => {
    const reply = event(PERSON, {
      msgtype: 'm.text',
      body: 'reply',
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: { nested: true },
        'm.in_reply_to': { event_id: { nested: true } },
      },
    });
    expect(reply.threadRootId).toBeUndefined();
    expect(reply.replyEventId).toBeUndefined();
    expect(reply.getRelation()).toBeNull();
    expect(reply.isRelation()).toBe(false);
    expect(reply.getContent()['m.relates_to']).toBeUndefined();
  });

  it('returns the same object on every read', () => {
    const message = event(PERSON, {
      msgtype: 'm.text',
      body: 'imitation',
      'io.mindroom.ai_run': RUN,
      'm.relates_to': 'not a relation',
    });
    expect(message.getContent()).toBe(message.getContent());
    expect(message.getWireContent()).toBe(message.getWireContent());
  });

  it('checks edit usability without restoring tool markers', async () => {
    let htmlReads = 0;
    const newContent: Record<string, unknown> = {
      msgtype: 'm.text',
      body: 'Found it.',
      'io.mindroom.tool_trace': {
        version: 3,
        events: [{ type: 'tool_call_completed', tool_name: 'shell', body_line: 0, at: 0 }],
      },
    };
    Object.defineProperty(newContent, 'formatted_body', {
      enumerable: true,
      get() {
        htmlReads += 1;
        return '<p>Found it.</p>\n';
      },
    });
    const agentEdit = event(
      AGENT,
      {
        msgtype: 'm.text',
        body: '* Found it.',
        'm.new_content': newContent,
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
      },
      '$agent-edit'
    );
    expect(isUsableEdit(agentEdit)).toBe(true);
    expect(htmlReads).toBe(0);
    // Reading full content still restores markers as usual.
    expect((agentEdit.getContent()['m.new_content'] as Record<string, unknown>).body).toContain(
      '🔧 `shell` [1]'
    );
    expect(htmlReads).toBeGreaterThan(0);

    // Redacted edits are unusable.
    const redactedEdit = event(
      PERSON,
      {
        msgtype: 'm.text',
        body: '* gone',
        'm.new_content': { msgtype: 'm.text', body: 'gone' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
      },
      '$redacted-edit'
    );
    redactedEdit.makeRedacted(
      new MatrixEvent({ type: 'm.room.redaction', redacts: '$redacted-edit' }),
      { getUnfilteredTimelineSet: () => undefined } as never
    );
    expect(isUsableEdit(redactedEdit)).toBe(false);

    // Encrypted edit: usable before decryption, unusable on failure, usable once decrypted.
    const encrypted = new MatrixEvent({
      type: 'm.room.encrypted',
      room_id: '!room:example.org',
      event_id: '$enc-edit',
      sender: PERSON,
      origin_server_ts: 2,
      content: {
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'opaque',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
      },
    });
    expect(isUsableEdit(encrypted)).toBe(true);
    await encrypted.attemptDecryption({
      decryptEvent: () =>
        Promise.reject(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no key')
        ),
    } as never);
    expect(isUsableEdit(encrypted)).toBe(false);
    await encrypted.attemptDecryption(
      {
        decryptEvent: () =>
          Promise.resolve({
            clearEvent: {
              type: 'm.room.message',
              content: {
                msgtype: 'm.text',
                body: '* decrypted',
                'm.new_content': { msgtype: 'm.text', body: 'decrypted' },
              },
            },
          }),
      } as never,
      { isRetry: true }
    );
    expect(isUsableEdit(encrypted)).toBe(true);

    // Custom stand-in falls back to getContent().
    const customEdit = {
      getContent: () => ({ 'm.new_content': { body: 'mocked' } }),
      isEncrypted: () => false,
      getClearContent: () => null,
    } as unknown as MatrixEvent;
    expect(isUsableEdit(customEdit)).toBe(true);
  });
});

describe('room-aware metadata', () => {
  it('accepts only a prefix-anchored roster, reacts to membership and preserves roomless edits', () => {
    const client = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
    const roomId = '!room:example.org';
    const room = new Room(roomId, client, VIEWER);
    client.store.storeRoom(room);
    client.reEmitter.reEmit(room, [RoomStateEvent.Events, RoomStateEvent.Members]);
    const dispose = registerTrustClient(client);
    const custom = '@custom:example.org';
    const router = '@mindroom_steward:example.org';
    const key = 'io.mindroom.call_transcript';
    const state = (
      type: string,
      sender: string,
      stateKey: string,
      content: Record<string, unknown>
    ) =>
      new MatrixEvent({
        type,
        sender,
        state_key: stateKey,
        room_id: roomId,
        content: { ...content, [key]: true },
      });
    const bind = (sender: string) =>
      room.currentState.setStateEvents([
        state('m.room.create', sender, '', { room_version: '12' }),
        state('m.room.power_levels', sender, '', {}),
        state('io.mindroom.router', sender, '', { user_id: sender }),
        state('io.mindroom.accounts', sender, sender, {
          accounts: [custom],
          owner_user_id: custom,
        }),
      ]);
    const target = event(custom, { body: 'original' }, '$target');
    const replacement = new MatrixEvent({
      event_id: '$edit',
      type: 'm.room.message',
      sender: custom,
      content: { 'm.new_content': { body: 'edited', [key]: { text: 'turn' } } },
    });
    target.makeReplaced(replacement);
    try {
      bind(custom);
      expect(isRoomOwnerUserId(room, custom)).toBe(false);
      expect(target.getContent()).toEqual({ body: 'edited' });
      bind(router);
      expect(target.getContent()).toEqual({ body: 'edited', [key]: { text: 'turn' } });
      expect(isTrustedAgentSender(custom, '!other:example.org')).toBe(false);
      expect(isRoomOwnerUserId(room, custom)).toBe(true);
      expect(isTrustedMindroomResponder(custom, VIEWER, room)).toBe(false);
      room.currentState.setStateEvents([
        state('m.room.member', custom, custom, { membership: 'leave' }),
      ]);
      expect(target.getContent()).toEqual({ body: 'edited' });
      setKnownMindroomAgents(VIEWER, new Set([custom, FOREIGN_AGENT]));
      expect(target.getContent()[key]).toEqual({ text: 'turn' });
      expect(isTrustedAgentSender(FOREIGN_AGENT, roomId)).toBe(false);
    } finally {
      dispose();
    }
    expect(target.getContent()).toEqual({ body: 'edited' });
  });
});
