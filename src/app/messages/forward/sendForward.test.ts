import { MatrixEvent, Room, type Thread } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { agentId, makeUiEvent, makeUiRoom, viewerId } from '../../ui-actions/testUtils';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { buildForwardContent, ForwardError } from './forwardContent';
import { forwardMedia } from './forwardMedia';
import { sendForward } from './sendForward';

vi.mock('./forwardMedia', () => ({ forwardMedia: vi.fn() }));
afterEach(() => vi.resetAllMocks());

function setup(
  event = makeUiEvent(
    {},
    { content: { msgtype: 'm.notice', body: 'Source text', 'm.mentions': { room: true } } }
  )
) {
  const { mx, room: source } = makeUiRoom();
  vi.spyOn(mx, 'isLoggedIn').mockReturnValue(true);
  const destination = new Room('!destination:example.org', mx, viewerId);
  const membersLoaded = vi.spyOn(destination, 'membersLoaded').mockReturnValue(true);
  const membership = vi.spyOn(destination, 'getMyMembership').mockReturnValue('join');
  vi.spyOn(source, 'getMyMembership').mockReturnValue('join');
  vi.spyOn(mx, 'getRoom').mockImplementation((id) =>
    id === source.roomId ? source : id === destination.roomId ? destination : null
  );
  const root = new MatrixEvent({ event_id: '$targetRoot', room_id: destination.roomId });
  vi.spyOn(destination, 'getThread').mockImplementation((id) =>
    id === '$targetRoot' ? ({ rootEvent: root } as Thread) : null
  );
  const sourceEncrypted = vi.spyOn(source, 'hasEncryptionStateEvent').mockReturnValue(false);
  const targetEncrypted = vi.spyOn(destination, 'hasEncryptionStateEvent').mockReturnValue(false);
  const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$forwarded' });
  const txn = vi.spyOn(mx, 'makeTxnId').mockReturnValue('forward-txn');
  const args = { sourceEvent: event, targetRoomId: destination.roomId, getActiveClient: () => mx };
  const addAgent = (id = agentId) =>
    destination.currentState.setStateEvents([
      new MatrixEvent({
        room_id: destination.roomId,
        type: 'm.room.member',
        state_key: id,
        sender: id,
        content: { membership: 'join' },
      }),
    ]);
  const reject = (state: 'm.room.power_levels' | 'm.room.tombstone') =>
    destination.currentState.setStateEvents([
      new MatrixEvent({
        type: state,
        state_key: '',
        room_id: destination.roomId,
        content: { events_default: 50, replacement_room: source.roomId },
      }),
    ]);
  return {
    mx,
    source,
    destination,
    sourceEncrypted,
    targetEncrypted,
    membersLoaded,
    membership,
    send,
    txn,
    args,
    addAgent,
    reject,
  };
}

it('sends to an ordinary room without agent confirmation', async () => {
  const { mx, send, args } = setup();
  await expect(sendForward(mx, args)).resolves.toBe('$forwarded');
  expect(send).toHaveBeenCalledWith(
    args.targetRoomId,
    null,
    expect.objectContaining({ body: '> Source text' }),
    'forward-txn'
  );
});

it.each([agentId, '@mindroom_assistant:remote.example'])(
  'requires opt-in for destination agent %s',
  async (id) => {
    const { mx, send, args, addAgent } = setup();
    addAgent(id);
    await expect(sendForward(mx, args)).rejects.toMatchObject({
      code: 'agentConfirmationRequired',
    });
    expect(send).not.toHaveBeenCalled();
    await expect(sendForward(mx, { ...args, allowAgentTrigger: true })).resolves.toBe('$forwarded');
  }
);

it('checks for agents after loading a cold destination roster', async () => {
  const { mx, send, args, addAgent, destination, membersLoaded } = setup();
  membersLoaded.mockReturnValue(false);
  vi.spyOn(destination, 'loadMembersIfNeeded').mockImplementation(async () => {
    addAgent();
    membersLoaded.mockReturnValue(true);
    return true;
  });
  await expect(sendForward(mx, args)).rejects.toMatchObject({ code: 'agentConfirmationRequired' });
  expect(send).not.toHaveBeenCalled();
});

it('does not dispatch if an agent joins while forwarding an attachment without opt-in', async () => {
  const event = makeUiEvent(
    {},
    { content: { msgtype: 'm.image', body: 'Picture', url: 'mxc://example.org/file' } }
  );
  const { mx, send, args, addAgent } = setup(event);
  vi.mocked(forwardMedia).mockImplementation(async () => {
    addAgent();
    return { url: 'mxc://example.org/forward' };
  });
  await expect(sendForward(mx, args)).rejects.toMatchObject({ code: 'agentConfirmationRequired' });
  expect(send).not.toHaveBeenCalled();
});

it('does not dispatch after cancellation during attachment preparation', async () => {
  const event = makeUiEvent(
    {},
    { content: { msgtype: 'm.image', body: 'Picture', url: 'mxc://example.org/file' } }
  );
  const { mx, send, args } = setup(event);
  const controller = new AbortController();
  const onDispatch = vi.fn();
  let finish!: (media: { url: string }) => void;
  vi.mocked(forwardMedia).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const attempt = sendForward(mx, { ...args, signal: controller.signal, onDispatch });
  expect(forwardMedia).toHaveBeenCalledOnce();
  controller.abort();
  finish({ url: 'mxc://example.org/forward' });
  await expect(attempt).rejects.toMatchObject({ name: 'AbortError' });
  expect(onDispatch).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('sends one clean event, adding only the explicit destination-thread relation, and guards double submits', async () => {
  const { mx, destination, send, txn, args } = setup();
  let finish!: (result: { event_id: string }) => void;
  send.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const onDispatch = vi.fn(() => expect(send).not.toHaveBeenCalled());
  const options = { ...args, targetThreadRootId: '$targetRoot', note: 'Note', onDispatch };
  const attempt = sendForward(mx, options);
  expect(onDispatch).toHaveBeenCalledOnce();
  await expect(sendForward(mx, options)).rejects.toThrow('busy');
  finish({ event_id: '$forwarded' });
  await expect(attempt).resolves.toBe('$forwarded');
  expect(txn).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    destination.roomId,
    '$targetRoot',
    {
      msgtype: 'm.text',
      body: 'Note\n\n> Source text',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>Note</p><blockquote><p><span style="white-space:pre-wrap">Source text</span></p></blockquote>',
      'm.mentions': {},
      'io.mindroom.exact_mentions': true,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: '$targetRoot',
        is_falling_back: true,
        'm.in_reply_to': { event_id: '$targetRoot' },
      },
    },
    'forward-txn'
  );
});

it('keeps generated HTML only when it fits with the destination thread relation', async () => {
  const source = (body: string) =>
    ({
      kind: 'text',
      msgtype: 'm.text',
      content: { body },
    }) as const;
  const options = { sourceEncrypted: false };
  const overhead = contentBytes(buildForwardContent(source('x'), options)) - 2;
  const body = 'x'.repeat(Math.floor((MAX_EVENT_CONTENT_BYTES - overhead) / 2));
  expect(buildForwardContent(source(body), options)).toHaveProperty('formatted_body');
  const event = makeUiEvent({}, { content: { msgtype: 'm.text', body } });
  const { mx, send, args } = setup(event);

  await expect(sendForward(mx, { ...args, targetThreadRootId: '$targetRoot' })).resolves.toBe(
    '$forwarded'
  );
  const sent = send.mock.calls[0]?.[2];
  expect(sent).toMatchObject({
    body: `> ${body}`,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$targetRoot' },
  });
  expect(sent).not.toHaveProperty('format');
  expect(sent).not.toHaveProperty('formatted_body');
});

it('does not send a tool-only reply or expose its private trace, even with a forwarding note', async () => {
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.text',
        body: '🔧 `read_file` [1]',
        'io.mindroom.tool_trace': {
          version: 2,
          events: [
            {
              type: 'tool_call_completed',
              tool_name: 'read_file',
              args_preview: '{"room_id":"!private:example.org"}',
              result_preview: 'Private room name: Dispatch',
            },
          ],
        },
      },
    }
  );
  const { mx, args, send } = setup(event);
  await expect(sendForward(mx, { ...args, note: 'FYI' })).rejects.toMatchObject({
    code: 'noShareableText',
  });
  expect(send).not.toHaveBeenCalled();
});

it('rejects expired accounts, room departures, missing threads, and encrypted-room text', async () => {
  const { mx, args, send, sourceEncrypted, membership, targetEncrypted } = setup();
  await expect(sendForward(mx, { ...args, getActiveClient: () => undefined })).rejects.toThrow(
    'inactive'
  );
  vi.mocked(mx.isLoggedIn).mockReturnValueOnce(false);
  await expect(sendForward(mx, args)).rejects.toThrow('inactive');
  await expect(sendForward(mx, { ...args, targetThreadRootId: '$removed' })).rejects.toThrow(
    'invalidTarget'
  );
  membership.mockReturnValueOnce('leave');
  await expect(sendForward(mx, args)).rejects.toThrow('invalidTarget');
  sourceEncrypted.mockReturnValue(true);
  targetEncrypted.mockReturnValue(true);
  await expect(sendForward(mx, args)).rejects.toThrow('encryptedText');
  expect(send).not.toHaveBeenCalled();
});

it('does not send a nested encrypted long-text sidecar from a plaintext room', async () => {
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.file',
        body: 'Preview',
        'm.new_content': {
          file: { url: 'mxc://example.org/sidecar', v: 'v2' },
          'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
        },
      },
    }
  );
  const { mx, args, send } = setup(event);
  await expect(sendForward(mx, args)).rejects.toThrow(new ForwardError('encryptedText'));
  expect(send).not.toHaveBeenCalled();
});

it.each(['m.room.power_levels', 'm.room.tombstone'] as const)(
  'rechecks %s before sending',
  async (type) => {
    const { mx, args, send, reject } = setup();
    reject(type);
    await expect(sendForward(mx, args)).rejects.toThrow('invalidTarget');
    expect(send).not.toHaveBeenCalled();
  }
);

it('checks redaction of the live event copy, not just the dialog snapshot', async () => {
  const { mx, source, args, send } = setup();
  const deleted = makeUiEvent({}, { unsigned: { redacted_because: {} } });
  vi.spyOn(source, 'findEventById').mockReturnValue(deleted);
  await expect(sendForward(mx, args)).rejects.toThrow('invalidSource');
  expect(send).not.toHaveBeenCalled();
});

it('revalidates the room encryption after asynchronous media preparation', async () => {
  const event = makeUiEvent(
    {},
    { content: { msgtype: 'm.image', body: 'Picture', url: 'mxc://example.org/file' } }
  );
  const { mx, args, send, sourceEncrypted, targetEncrypted } = setup(event);
  sourceEncrypted.mockReturnValue(true);
  await expect(sendForward(mx, args)).rejects.toThrow('encrypted_to_plaintext');
  expect(forwardMedia).not.toHaveBeenCalled();
  targetEncrypted.mockReturnValue(true);
  vi.mocked(forwardMedia).mockImplementation(async () => {
    targetEncrypted.mockReturnValue(false);
    return {
      file: {
        url: 'mxc://example.org/forward',
        v: 'v2',
        key: { alg: 'A256CTR', kty: 'oct', k: 'unrelated', key_ops: ['encrypt', 'decrypt'] },
        iv: 'iv',
        hashes: { sha256: 'hash' },
      },
    };
  });
  await expect(sendForward(mx, args)).rejects.toThrow('encrypted_to_plaintext');
  expect(send).not.toHaveBeenCalled();
});

it('links the edited event being forwarded, never an edit ID or an inherited source', async () => {
  const sourceKey = 'io.mindroom.forward_source';
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.text',
        body: 'Initial text',
        [sourceKey]: { room_id: '!earlier:example.org', event_id: '$earlier' },
        'm.relates_to': { rel_type: 'm.thread', event_id: '$sourceRoot' },
      },
    }
  );
  event.makeReplaced(
    makeUiEvent(
      {},
      {
        event_id: '$replacement',
        content: {
          'm.new_content': { msgtype: 'm.text', body: 'Revised text' },
          'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        },
      }
    )
  );
  const { mx, send, args, source } = setup(event);
  await sendForward(mx, args);
  const on = { ...args, includeSourceLink: true, targetThreadRootId: '$targetRoot' };
  await sendForward(mx, on);
  expect(send.mock.calls[0]?.[2]).not.toHaveProperty([sourceKey]);
  expect(send.mock.calls[1]?.[2]).toMatchObject({
    body: '> Revised text',
    [sourceKey]: { room_id: source.roomId, event_id: event.getId(), thread_root_id: '$sourceRoot' },
    'm.relates_to': { rel_type: 'm.thread', event_id: '$targetRoot' },
  });
});

it('links a thread root, without mistaking a reply fallback for its thread', async () => {
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.text',
        body: 'Root',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$other' } },
      },
    }
  );
  const { mx, source, send, args } = setup(event);
  const options = { ...args, includeSourceLink: true };
  await sendForward(mx, options);
  const rootId = event.getId();
  vi.spyOn(source, 'getThread').mockImplementation((id) =>
    id === rootId ? ({ rootEvent: event } as Thread) : null
  );
  await sendForward(mx, options);
  expect(send.mock.calls[0]?.[2]).toHaveProperty(['io.mindroom.forward_source'], {
    room_id: source.roomId,
    event_id: rootId,
  });
  expect(send.mock.calls[1]?.[2]).toHaveProperty(['io.mindroom.forward_source'], {
    room_id: source.roomId,
    event_id: rootId,
    thread_root_id: rootId,
  });
});

it('links a cached fork-prefix root without an SDK thread only when opted in', async () => {
  const event = makeUiEvent(
    {},
    { event_id: '$cachedRoot', content: { msgtype: 'm.text', body: 'Parent root' } }
  );
  const { mx, source, send, args } = setup(event);
  expect(event.isThreadRoot).toBe(false);
  expect(source.getThread('$cachedRoot')).toBeNull();
  const options = { ...args, sourceIsThreadRoot: true, targetThreadRootId: '$targetRoot' };
  const sourceKey = 'io.mindroom.forward_source';
  await sendForward(mx, options);
  await sendForward(mx, { ...options, includeSourceLink: true });
  expect(send.mock.calls[0]?.[2]).not.toHaveProperty([sourceKey]);
  expect(send.mock.calls[1]?.[2]).toHaveProperty([sourceKey], {
    room_id: source.roomId,
    event_id: '$cachedRoot',
    thread_root_id: '$cachedRoot',
  });
});

it('links a plain reply in the thread where the SDK placed it', async () => {
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.text',
        body: 'Reply to the update',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$threadReply' } },
      },
    }
  );
  const { mx, source, send, args } = setup(event);
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const root = makeUiEvent(
    {},
    { event_id: '$sourceRoot', content: { msgtype: 'm.text', body: 'Schedule' } }
  );
  const reply = makeUiEvent(
    {},
    {
      event_id: '$threadReply',
      content: {
        msgtype: 'm.text',
        body: 'Update',
        'm.relates_to': { rel_type: 'm.thread', event_id: root.getId() },
      },
    }
  );
  await source.addLiveEvents([root], { addToState: false });
  source.createThread('$sourceRoot', root, [reply], false);
  await source.addLiveEvents([event], { addToState: false });
  expect(event.threadRootId).toBe('$sourceRoot');
  expect(event.getRelation()).toBeNull();

  await sendForward(mx, { ...args, includeSourceLink: true });
  expect(send.mock.calls[0]?.[2]).toHaveProperty(['io.mindroom.forward_source'], {
    room_id: source.roomId,
    event_id: event.getId(),
    thread_root_id: '$sourceRoot',
  });
});

it('revalidates and carries only the selected attachment source through encryption', async () => {
  const event = makeUiEvent(
    {},
    {
      content: { msgtype: 'm.image', body: 'Picture', url: 'mxc://example.org/file' },
    }
  );
  const { mx, args, send, sourceEncrypted, targetEncrypted, source } = setup(event);
  sourceEncrypted.mockReturnValue(true);
  targetEncrypted.mockReturnValue(true);
  const file = {
    url: 'mxc://example.org/forward',
    v: 'v2',
    key: { alg: 'A256CTR', kty: 'oct', k: 'synthetic', key_ops: ['encrypt', 'decrypt'] },
    iv: 'iv',
    hashes: { sha256: 'hash' },
  };
  vi.mocked(forwardMedia).mockResolvedValue({ file });
  await sendForward(mx, { ...args, includeSourceLink: true });
  expect(send.mock.calls[0]?.[2]).toMatchObject({
    file,
    'io.mindroom.forward_source': { room_id: source.roomId, event_id: event.getId() },
  });
  expect(send.mock.calls[0]?.[2]).not.toHaveProperty('url');
  vi.mocked(forwardMedia).mockImplementation(async () => {
    const redacted = makeUiEvent({}, { unsigned: { redacted_because: {} } });
    vi.spyOn(source, 'findEventById').mockReturnValue(redacted);
    return { file };
  });
  await expect(sendForward(mx, { ...args, includeSourceLink: true })).rejects.toThrow(
    'invalidSource'
  );
  expect(send).toHaveBeenCalledTimes(1);
});
