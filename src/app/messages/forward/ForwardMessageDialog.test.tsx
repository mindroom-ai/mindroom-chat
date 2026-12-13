// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import {
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomMemberEvent,
  type IEvent,
  type Thread,
} from 'matrix-js-sdk';
import { flushSync } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { agentId, makeUiEvent, makeUiRoom, viewerId } from '../../ui-actions/testUtils';
import { ForwardMessageDialog } from './ForwardMessageDialog';
import { sendForward } from './sendForward';

vi.mock('../../event-store/threads/roomThreadList', () => ({
  loadRoomThreads: vi.fn(() => new Promise<void>(() => undefined)),
}));
vi.mock('../../matrix/state/archivedRooms', async () => {
  const { atom } = await import('jotai');
  return { navigationRoomsAtom: atom(['!plain', '!encrypted', '!room:example.org']) };
});
vi.mock('../../matrix/state/mDirectList', async () => {
  const { atom } = await import('jotai');
  return { mDirectAtom: atom(new Set(['!encrypted'])) };
});
vi.mock('./sendForward', () => ({ sendForward: vi.fn() }));
vi.unmock('../../ui/glass/GlassPrimitives');
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(loadRoomThreads).mockClear();
  vi.mocked(sendForward).mockReset();
  setKnownMindroomAgents(viewerId, new Set());
});

function setup(encrypted = false, liveEvent?: MatrixEvent, config?: ClientConfig) {
  const { mx, room } = makeUiRoom();
  vi.spyOn(room, 'getThreads').mockReturnValue([
    { id: '$same-room-root', rootEvent: makeUiEvent() } as unknown as Thread,
  ]);
  const targets = ['!plain', '!encrypted', room.roomId].map((id, index) => {
    const target = id === room.roomId ? room : new Room(id, mx, viewerId);
    target.name = ['Plain room', 'Secure chat', 'Source room'][index]!;
    target.currentState.setStateEvents([
      new MatrixEvent({
        room_id: id,
        type: 'm.room.create',
        state_key: '',
        sender: viewerId,
        content: { room_version: '11' },
      }),
    ]);
    vi.spyOn(target, 'getMyMembership').mockReturnValue('join');
    vi.spyOn(target, 'hasEncryptionStateEvent').mockReturnValue(
      index === 1 || (id === room.roomId && encrypted)
    );
    vi.spyOn(target, 'loadMembersIfNeeded').mockReturnValue(new Promise(() => undefined));
    return target;
  });
  vi.spyOn(targets[1]!, 'getThreads').mockReturnValue([
    {
      id: '$root',
      rootEvent: makeUiEvent(),
      liveTimeline: { getEvents: () => [] },
    } as unknown as Thread,
  ]);
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => targets.find((r) => r.roomId === id) ?? null);
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  const event = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Forward me' } });
  if (liveEvent) vi.spyOn(room, 'findEventById').mockReturnValue(liveEvent);
  const onClose = vi.fn();
  const { unmount } = render(
    <ClientConfigProvider value={config}>
      <MatrixClientProvider value={mx}>
        <ForwardMessageDialog event={event} room={room} onClose={onClose} />
      </MatrixClientProvider>
    </ClientConfigProvider>
  );
  return { mx, event, onClose, unmount };
}

const agentConfirmationLabel = 'Allow agents in this destination to respond';

function changeMembership(
  mx: ReturnType<typeof makeUiRoom>['mx'],
  room: Room,
  id: string,
  membership: 'join' | 'leave'
) {
  const event = new MatrixEvent({
    room_id: room.roomId,
    sender: id,
    state_key: id,
    type: 'm.room.member',
    content: { membership },
  });
  act(() => {
    const previous = room.getMember(id)?.membership;
    room.currentState.setStateEvents([event]);
    mx.emit(RoomMemberEvent.Membership, event, room.getMember(id)!, previous);
  });
}

it('shows a clean, unquoted preview and lets ordinary destinations send without confirmation', async () => {
  const event = makeUiEvent(
    {},
    {
      content: {
        msgtype: 'm.text',
        body: '> <@alice:example.org> Original reply fallback\n\nForward me',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$parent' } },
      },
    }
  );
  const linkSchemes = ['obsidian'];
  const { mx, onClose } = setup(false, event, {
    messageRendering: { additionalAllowedUriSchemes: linkSchemes },
  });
  expect(screen.getByLabelText('Message to forward').textContent).toBe('Forward me');
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  vi.mocked(sendForward).mockResolvedValue('$forwarded');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
  expect(sendForward).toHaveBeenCalledWith(
    mx,
    expect.objectContaining({ targetRoomId: '!plain', allowAgentTrigger: false, linkSchemes })
  );
  expect(onClose).toHaveBeenCalledOnce();
});

it('does not preview raw tool markers when there is no shareable text', () => {
  const body = '🔧 `read_file` [1]';
  setup(false, makeUiEvent({}, { content: { msgtype: 'm.text', body } }));
  expect(screen.getByRole('status').textContent).toMatch(/has no text that can be forwarded/);
  expect(screen.queryByText(body)).toBeNull();
});

it('cancels a stalled attachment forward and ignores a late result', async () => {
  const event = makeUiEvent(
    {},
    { content: { msgtype: 'm.image', body: 'photo.jpg', url: 'mxc://example.org/photo' } }
  );
  const { onClose } = setup(false, event);
  let signal: AbortSignal | undefined;
  let finish!: (eventId: string) => void;
  vi.mocked(sendForward).mockImplementation((_mx, options) => {
    signal = options.signal;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  fireEvent.click(screen.getByRole('button', { name: 'Secure chat' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel forwarding' }));
  expect(signal?.aborted).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
  await act(async () => finish('$late'));
  expect(onClose).toHaveBeenCalledOnce();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(false);
});

it('locks dismissal once delivery starts and unlocks it on a send error', async () => {
  const { onClose } = setup();
  let dispatch: (() => void) | undefined;
  let signal: AbortSignal | undefined;
  let fail!: (error: Error) => void;
  vi.mocked(sendForward).mockImplementation((_mx, options) => {
    dispatch = options.onDispatch;
    signal = options.signal;
    return new Promise((_resolve, reject) => {
      fail = reject;
    });
  });
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel forwarding' }).disabled
  ).toBe(false);
  act(() => dispatch?.());
  expect(screen.queryByRole('button', { name: 'Cancel forwarding' })).toBeNull();
  const close = screen.getByRole<HTMLButtonElement>('button', { name: 'Close' });
  expect(close.disabled).toBe(true);
  fireEvent.click(close);
  fireEvent.keyDown(close, { key: 'Escape' });
  expect(signal?.aborted).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => fail(new Error('offline')));
  expect(screen.getByRole('alert').textContent).toMatch(/Could not forward/);
  expect(close.disabled).toBe(false);
});

it('requires consent when a federated MindRoom agent joins the destination', () => {
  const { mx } = setup();
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  changeMembership(mx, mx.getRoom('!plain')!, '@mindroom_assistant:remote.example', 'join');
  expect(
    screen.getByRole<HTMLInputElement>('checkbox', { name: agentConfirmationLabel }).checked
  ).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
});

it('requires informed opt-in per destination and thread, and resets it when an agent leaves', async () => {
  const { mx } = setup();
  const room = mx.getRoom('!encrypted')!;
  changeMembership(mx, room, agentId, 'join');
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  const chooseRoom = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const checkbox = () =>
    screen.getByRole<HTMLInputElement>('checkbox', { name: agentConfirmationLabel });
  const expectConfirmationRequired = () => {
    expect(checkbox().checked).toBe(false);
    expect(send.disabled).toBe(true);
  };
  chooseRoom('Secure chat');
  expectConfirmationRequired();
  fireEvent.click(sourceSwitch());
  expectConfirmationRequired();
  expect(screen.getByText(/AI agent in this destination may automatically reply/)).toBeTruthy();
  fireEvent.click(send);
  expect(sendForward).not.toHaveBeenCalled();
  fireEvent.click(checkbox());
  expect(send.disabled).toBe(false);
  chooseRoom('Plain room');
  expect(screen.queryByRole('checkbox')).toBeNull();
  chooseRoom('Secure chat');
  expectConfirmationRequired();
  fireEvent.click(checkbox());
  fireEvent.change(screen.getByRole('combobox', { name: 'Send to' }), {
    target: { value: '$root' },
  });
  expectConfirmationRequired();
  fireEvent.click(checkbox());
  changeMembership(mx, room, agentId, 'leave');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(send.disabled).toBe(false);
  changeMembership(mx, room, agentId, 'join');
  expectConfirmationRequired();
  fireEvent.click(checkbox());
  vi.mocked(sendForward).mockResolvedValue('$forwarded');
  await act(async () => fireEvent.click(send));
  expect(sendForward).toHaveBeenCalledWith(
    mx,
    expect.objectContaining({
      targetRoomId: '!encrypted',
      targetThreadRootId: '$root',
      allowAgentTrigger: true,
    })
  );
});

it('refreshes consent when a member becomes a trusted agent', () => {
  const { mx } = setup();
  const member = '@research:example.org';
  changeMembership(mx, mx.getRoom('!plain')!, member, 'join');
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  act(() => setKnownMindroomAgents(viewerId, new Set([member])));
  expect(
    screen.getByRole<HTMLInputElement>('checkbox', { name: agentConfirmationLabel }).checked
  ).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
});

it('explains why encrypted text cannot be sent even after selecting an encrypted room', () => {
  setup(true);
  expect(screen.getByText(/Text from encrypted rooms cannot be forwarded/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Plain room' }).disabled).toBe(true);
  expect(screen.getByText(/only go to an encrypted room/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Secure chat' }));
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(sendForward).not.toHaveBeenCalled();
});

it('requires a new selection when search hides the selected room and thread', () => {
  setup();
  const query = screen.getByRole('searchbox');
  const secureChat = () => screen.getByRole('button', { name: 'Secure chat' });
  const threadPicker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Send to' });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  fireEvent.click(secureChat());
  fireEvent.change(threadPicker(), { target: { value: '$root' } });

  fireEvent.change(query, { target: { value: 'secure' } });
  expect(threadPicker().value).toBe('$root');
  expect(send.disabled).toBe(false);
  fireEvent.click(sourceSwitch());
  expect(sourceSwitch().getAttribute('aria-checked')).toBe('true');

  fireEvent.change(query, { target: { value: 'plain' } });
  expect(screen.queryByRole('button', { name: 'Secure chat' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Send to' })).toBeNull();
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(sendForward).not.toHaveBeenCalled();

  fireEvent.change(query, { target: { value: '' } });
  expect(secureChat().getAttribute('aria-pressed')).toBe('false');
  expect(send.disabled).toBe(true);
  fireEvent.click(secureChat());
  expect(threadPicker().value).toBe('');
  expect(send.disabled).toBe(false);
  expect(sourceSwitch().getAttribute('aria-checked')).toBe('false');
});

it('lists threads as a cold destination loads and stops loading when it is left', () => {
  const { mx, unmount } = setup();
  const target = mx.getRoom('!plain')!;
  const getThreads = vi.spyOn(target, 'getThreads');
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  const picker = within(screen.getByRole('combobox', { name: 'Send to' }));
  expect(picker.getAllByRole('option')).toHaveLength(1);
  expect(loadRoomThreads).toHaveBeenCalledExactlyOnceWith(
    target,
    expect.any(Function),
    expect.any(AbortSignal)
  );
  const [, onProgress, signal] = vi.mocked(loadRoomThreads).mock.calls[0]!;
  expect(signal?.aborted).toBe(false);
  getThreads.mockReturnValue([
    {
      id: '$older',
      rootEvent: makeUiEvent({}, { event_id: '$older', room_id: target.roomId }),
    } as unknown as Thread,
  ]);
  act(() => onProgress?.());
  expect(picker.getAllByRole<HTMLOptionElement>('option').map(({ value }) => value)).toEqual([
    '',
    '$older',
  ]);

  fireEvent.click(screen.getByRole('button', { name: 'Secure chat' }));
  expect(signal?.aborted).toBe(true);
  const [, , nextSignal] = vi.mocked(loadRoomThreads).mock.calls[1]!;
  expect(nextSignal?.aborted).toBe(false);
  unmount();
  expect(nextSignal?.aborted).toBe(true);
});

it('refreshes a cold encrypted destination thread title only on decryption in that room', async () => {
  const { mx, unmount } = setup();
  const target = mx.getRoom('!encrypted')!;
  const getThreads = vi.spyOn(target, 'getThreads').mockReturnValue([]);
  const listeners = () => mx.listeners(MatrixEventEvent.Decrypted);
  const initialListeners = listeners();
  fireEvent.click(screen.getByRole('button', { name: 'Secure chat' }));
  const picker = within(screen.getByRole('combobox', { name: 'Send to' }));
  expect(picker.getAllByRole('option')).toHaveLength(1);

  const root = new MatrixEvent({
    event_id: '$cold-root',
    room_id: target.roomId,
    type: 'm.room.encrypted',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'ciphertext' },
  });
  getThreads.mockReturnValue([{ id: '$cold-root', rootEvent: root } as unknown as Thread]);
  const [, onProgress] = vi.mocked(loadRoomThreads).mock.calls[0]!;
  act(() => onProgress?.());
  expect(picker.getByRole('option', { name: 'Untitled thread' })).toBeTruthy();

  await root.attemptDecryption({
    decryptEvent: async () => ({
      clearEvent: {
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Decrypted thread title' },
      },
    }),
  } as never);
  const notifyDecrypted = (decrypted: MatrixEvent) =>
    act(async () => {
      mx.emit(MatrixEventEvent.Decrypted, decrypted);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });

  await notifyDecrypted(new MatrixEvent({ room_id: '!plain' }));
  expect(picker.getByRole('option', { name: 'Untitled thread' })).toBeTruthy();
  await notifyDecrypted(root);
  expect(picker.getByRole('option', { name: 'Decrypted thread title' })).toBeTruthy();

  const secureListener = listeners().find((listener) => !initialListeners.includes(listener));
  expect(secureListener).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  expect(listeners()).not.toContain(secureListener);
  expect(listeners()).toHaveLength(initialListeners.length + 1);
  unmount();
  expect(listeners()).toEqual(initialListeners);
});

it('filters destinations, offers room timeline by default, and presents errors without closing', async () => {
  const liveEvent = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Live message' } });
  const { mx, onClose } = setup(false, liveEvent);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'secure' } });
  expect(screen.queryByRole('button', { name: 'Plain room' })).toBeNull();
  fireEvent.click(
    within(screen.getByRole('region', { name: 'Direct messages' })).getByRole('button', {
      name: 'Secure chat',
    })
  );
  const thread = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Send to' });
  expect(thread.value).toBe('');
  fireEvent.change(thread, { target: { value: '$root' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Add a note (optional)' }), {
    target: { value: 'note' },
  });
  let fail!: (error: Error) => void;
  vi.mocked(sendForward).mockReturnValue(
    new Promise<string>((_resolve, reject) => {
      fail = reject;
    })
  );
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sending…' }).disabled).toBe(true);
  expect(sendForward).toHaveBeenCalledWith(
    mx,
    expect.objectContaining({
      sourceEvent: liveEvent,
      targetRoomId: '!encrypted',
      targetThreadRootId: '$root',
      note: 'note',
    })
  );
  await act(async () => fail(new Error('offline')));
  expect(screen.getByRole('alert').textContent).toBe('Could not forward this message. Try again.');
  expect(onClose).not.toHaveBeenCalled();
});

it('blocks forwarding when the live timeline event is redacted while the dialog is open', async () => {
  const liveEvent = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Live message' } });
  const { event } = setup(false, liveEvent);
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  expect(send.disabled).toBe(false);
  const redaction = new MatrixEvent({ type: 'm.room.redaction', redacts: liveEvent.getId() });
  await act(async () => {
    // Reproduce a render during the SDK notification, before it marks the event redacted.
    flushSync(() => {
      liveEvent.emit(MatrixEventEvent.BeforeRedaction, liveEvent, redaction);
    });
    liveEvent.setUnsigned({ redacted_because: redaction.event as IEvent });
  });
  expect(event.isRedacted()).toBe(false);
  expect(screen.getByRole('status').textContent).toBe(
    'This message is no longer available to forward.'
  );
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(sendForward).not.toHaveBeenCalled();
});

const sourceSwitch = () => screen.getByRole('switch', { name: 'Include source link' });

it('defaults source sharing per destination and resets explicit choices on room and thread changes', () => {
  setup();
  const choose = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const chooseThread = (value: string) =>
    fireEvent.change(screen.getByRole('combobox', { name: 'Send to' }), { target: { value } });
  const checked = () => sourceSwitch().getAttribute('aria-checked');
  choose('Source room');
  expect(checked()).toBe('true');
  fireEvent.click(sourceSwitch());
  expect(checked()).toBe('false');
  chooseThread('$same-room-root');
  expect(checked()).toBe('true');
  fireEvent.click(sourceSwitch());
  chooseThread('');
  expect(checked()).toBe('true');
  fireEvent.click(sourceSwitch());
  choose('Plain room');
  expect(checked()).toBe('false');
  const disclosure = document.getElementById(sourceSwitch().getAttribute('aria-describedby')!);
  expect(disclosure?.textContent).toMatch(
    /source room and message IDs.*even people who don't have access/
  );
  fireEvent.click(sourceSwitch());
  choose('Source room');
  expect(checked()).toBe('true');
  choose('Plain room');
  expect(checked()).toBe('false');
  choose('Secure chat');
  expect(checked()).toBe('false');
  fireEvent.click(sourceSwitch());
  chooseThread('$root');
  expect(checked()).toBe('false');
});

it('keeps the full cross-room disclosure with Send before and after opting in', () => {
  setup();
  const disclosure = () => screen.queryByText(/Including the link shares the source room/);
  const send = screen.getByRole('button', { name: 'Send' });
  expect(disclosure()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  const warning = disclosure();
  expect(warning).not.toBeNull();
  expect(sourceSwitch().getAttribute('aria-describedby')).toBe(warning?.id);
  expect(send.parentElement?.contains(warning)).toBe(true);
  fireEvent.click(sourceSwitch());
  expect(disclosure()).toBe(warning);
  expect(send.parentElement?.contains(warning)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Source room' }));
  expect(disclosure()).toBeNull();
  expect(sourceSwitch().hasAttribute('aria-describedby')).toBe(false);
});

it('checks source-link bytes while preserving the preview of a valid message', () => {
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Plain room' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Add a note (optional)' }), {
    target: { value: 'x'.repeat(MAX_EVENT_CONTENT_BYTES - 140) },
  });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  expect(send.disabled).toBe(false);
  fireEvent.click(sourceSwitch());
  expect(screen.getByRole('status').textContent).toMatch(/too large to forward/);
  expect(screen.getByLabelText('Message to forward').textContent).toBe('Forward me');
  expect(send.disabled).toBe(true);
});
