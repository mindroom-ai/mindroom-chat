// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { installOverlayFocus } from '../../lib/overlayFocus';
import '../../ui/__tests__/kitSetup';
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
  vi.mocked(loadRoomThreads).mockClear();
  vi.mocked(sendForward).mockReset();
  act(() => setKnownMindroomAgents(viewerId, new Set()));
});

function setup(
  encrypted = false,
  liveEvent?: MatrixEvent,
  config?: ClientConfig,
  {
    size = ScreenSize.Desktop,
    opener,
    sourceIsThreadRoot,
  }: { size?: ScreenSize; opener?: HTMLElement; sourceIsThreadRoot?: boolean } = {}
) {
  const { mx, room } = makeUiRoom();
  const plain = new Room('!plain', mx, viewerId);
  const secure = new Room('!encrypted', mx, viewerId);
  plain.name = 'Plain room';
  secure.name = 'Secure chat';
  room.name = 'Source room';
  const targets = [plain, secure, room];
  for (const target of targets) {
    target.currentState.setStateEvents([
      new MatrixEvent({
        room_id: target.roomId,
        type: 'm.room.create',
        state_key: '',
        sender: viewerId,
        content: { room_version: '11' },
      }),
    ]);
    vi.spyOn(target, 'getMyMembership').mockReturnValue('join');
    vi.spyOn(target, 'hasEncryptionStateEvent').mockReturnValue(
      target === secure || (target === room && encrypted)
    );
    vi.spyOn(target, 'loadMembersIfNeeded').mockReturnValue(new Promise(() => undefined));
  }
  const mockThread = (target: Room, id: string, body: string) => {
    vi.spyOn(target, 'getThreads').mockReturnValue([
      {
        id,
        rootEvent: makeUiEvent({}, { content: { msgtype: 'm.text', body } }),
        liveTimeline: { getEvents: () => [] },
      } as unknown as Thread,
    ]);
  };
  mockThread(secure, '$root', 'Project kickoff');
  mockThread(room, '$same-room-root', 'Source thread');
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => targets.find((r) => r.roomId === id) ?? null);
  const event = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Forward me' } });
  if (liveEvent) vi.spyOn(room, 'findEventById').mockReturnValue(liveEvent);
  const onClose = vi.fn();
  const { unmount } = render(
    <ClientConfigProvider value={config}>
      <MatrixClientProvider value={mx}>
        <ScreenSizeProvider value={size}>
          <ForwardMessageDialog
            event={event}
            room={room}
            onClose={onClose}
            opener={opener}
            sourceIsThreadRoot={sourceIsThreadRoot}
          />
        </ScreenSizeProvider>
      </MatrixClientProvider>
    </ClientConfigProvider>
  );
  return { mx, event, onClose, unmount };
}

const agentConfirmationLabel = 'Allow agents in this destination to respond';
const threadTrigger = () => screen.getByRole('button', { name: 'Send to' });
const threadMenu = () => within(screen.getByRole('menu', { name: 'Send to' }));
const roomButton = (name: string) => screen.getByRole('button', { name });
const chooseRoom = (name: string) => fireEvent.click(roomButton(name));
const sourceSwitch = () =>
  screen.getByRole<HTMLButtonElement>('switch', { name: 'Include source link' });
const sourceLinkChecked = () => sourceSwitch().getAttribute('aria-checked');
const chooseThread = (name: string) => {
  fireEvent.click(threadTrigger());
  fireEvent.click(threadMenu().getByRole('menuitemradio', { name }));
};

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

it('shows an initial instead of a room icon for a direct message without an avatar', () => {
  setup();
  const avatar = roomButton('Secure chat').querySelector('[data-avatar-fallback-id]');
  expect(avatar?.textContent).toBe('S');
  expect(avatar?.querySelector('svg')).toBeNull();
});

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
  chooseRoom('Plain room');
  expect(screen.queryByRole('checkbox')).toBeNull();
  vi.mocked(sendForward).mockResolvedValue('$forwarded');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
  expect(sendForward).toHaveBeenCalledWith(
    mx,
    expect.objectContaining({
      targetRoomId: '!plain',
      allowAgentTrigger: false,
      includeSourceLink: false,
      linkSchemes,
    })
  );
  expect(onClose).toHaveBeenCalledOnce();
});

it('does not preview raw tool markers when there is no shareable text', () => {
  const body = '🔧 `read_file` [1]';
  setup(false, makeUiEvent({}, { content: { msgtype: 'm.text', body } }));
  expect(screen.getByRole('status').textContent).toMatch(/has no text that can be forwarded/);
  expect(screen.queryByText(body)).toBeNull();
});

it.each(['Cancel forwarding', 'Cancel'])(
  'aborts a stalled forward with %s and ignores a late result',
  async (label) => {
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
    chooseRoom('Secure chat');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(signal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => finish('$late'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(false);
  }
);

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
  chooseRoom('Plain room');
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel forwarding' }).disabled
  ).toBe(false);
  act(() => dispatch?.());
  expect(screen.queryByRole('button', { name: 'Cancel forwarding' })).toBeNull();
  const close = screen.getByRole<HTMLButtonElement>('button', { name: 'Close' });
  expect(close.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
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
  chooseRoom('Plain room');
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
  chooseThread('Project kickoff');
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
  chooseRoom('Plain room');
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
  chooseRoom('Secure chat');
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(sendForward).not.toHaveBeenCalled();
});

it('uses one selectable button for each destination and describes encrypted rooms', () => {
  setup();
  const plain = roomButton('Plain room');
  const secure = roomButton('Secure chat');
  expect(plain).toBe(screen.getByText('Plain room').closest('button'));
  expect(secure).toBe(screen.getByText('Secure chat').closest('button'));
  const lock = within(secure).getByRole('img', { name: 'Encrypted' });
  expect(secure.getAttribute('aria-describedby')).toBe(lock.id);

  fireEvent.click(plain);
  expect(plain.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(secure);
  expect(secure.getAttribute('aria-pressed')).toBe('true');
  expect(plain.getAttribute('aria-pressed')).toBe('false');
});

it('requires a new selection when search hides the selected room and thread', () => {
  setup();
  const query = screen.getByRole('searchbox');
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  chooseRoom('Secure chat');
  chooseThread('Project kickoff');

  fireEvent.change(query, { target: { value: 'secure' } });
  expect(threadTrigger().textContent).toBe('Project kickoff');
  expect(send.disabled).toBe(false);
  fireEvent.click(sourceSwitch());
  expect(sourceLinkChecked()).toBe('true');

  fireEvent.change(query, { target: { value: 'plain' } });
  expect(screen.queryByRole('button', { name: 'Secure chat' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send to' })).toBeNull();
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(sendForward).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(document.activeElement).toBe(query);
  expect(roomButton('Secure chat').getAttribute('aria-pressed')).toBe('false');
  expect(send.disabled).toBe(true);
  chooseRoom('Secure chat');
  expect(threadTrigger().textContent).toBe('Room timeline');
  expect(send.disabled).toBe(false);
  expect(sourceLinkChecked()).toBe('false');
});

it('lists threads as a cold destination loads and stops loading when it is left', () => {
  const { mx, unmount } = setup();
  const target = mx.getRoom('!plain')!;
  const getThreads = vi.spyOn(target, 'getThreads');
  chooseRoom('Plain room');
  fireEvent.click(threadTrigger());
  expect(threadMenu().getAllByRole('menuitemradio')).toHaveLength(1);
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
      rootEvent: makeUiEvent(
        {},
        {
          event_id: '$older',
          room_id: target.roomId,
          content: { msgtype: 'm.text', body: 'Older thread' },
        }
      ),
    } as unknown as Thread,
  ]);
  act(() => onProgress?.());
  fireEvent.click(threadMenu().getByRole('menuitemradio', { name: 'Older thread' }));
  expect(threadTrigger().textContent).toBe('Older thread');
  getThreads.mockReturnValue([]);
  act(() => onProgress?.());
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
  fireEvent.click(threadTrigger());
  const missing = threadMenu().getByRole<HTMLButtonElement>('menuitemradio', {
    name: /This destination is no longer available/,
    checked: true,
  });
  expect(missing.disabled).toBe(true);
  fireEvent.click(threadMenu().getByRole('menuitemradio', { name: 'Room timeline' }));

  chooseRoom('Secure chat');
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
  chooseRoom('Secure chat');
  fireEvent.click(threadTrigger());
  expect(threadMenu().getAllByRole('menuitemradio')).toHaveLength(1);

  const root = new MatrixEvent({
    event_id: '$cold-root',
    room_id: target.roomId,
    type: 'm.room.encrypted',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'ciphertext' },
  });
  getThreads.mockReturnValue([{ id: '$cold-root', rootEvent: root } as unknown as Thread]);
  const [, onProgress] = vi.mocked(loadRoomThreads).mock.calls[0]!;
  act(() => onProgress?.());
  expect(threadMenu().getByRole('menuitemradio', { name: 'Untitled thread' })).toBeTruthy();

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
  expect(threadMenu().getByRole('menuitemradio', { name: 'Untitled thread' })).toBeTruthy();
  await notifyDecrypted(root);
  expect(threadMenu().getByRole('menuitemradio', { name: 'Decrypted thread title' })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

  const secureListener = listeners().find((listener) => !initialListeners.includes(listener));
  expect(secureListener).toBeDefined();
  chooseRoom('Plain room');
  expect(listeners()).not.toContain(secureListener);
  expect(listeners()).toHaveLength(initialListeners.length + 1);
  unmount();
  expect(listeners()).toEqual(initialListeners);
});

it('filters destinations, offers room timeline by default, and presents errors without closing', async () => {
  const liveEvent = makeUiEvent({}, { content: { msgtype: 'm.text', body: 'Live message' } });
  const { mx, onClose } = setup(false, liveEvent, undefined, { sourceIsThreadRoot: true });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'secure' } });
  expect(screen.queryByRole('button', { name: 'Plain room' })).toBeNull();
  fireEvent.click(
    within(screen.getByRole('region', { name: 'Direct messages' })).getByRole('button', {
      name: 'Secure chat',
    })
  );
  expect(threadTrigger().textContent).toBe('Room timeline');
  chooseThread('Project kickoff');
  fireEvent.click(sourceSwitch());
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
  expect(sourceSwitch().disabled).toBe(true);
  expect(sendForward).toHaveBeenCalledWith(
    mx,
    expect.objectContaining({
      sourceEvent: liveEvent,
      sourceIsThreadRoot: true,
      includeSourceLink: true,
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
  chooseRoom('Plain room');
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

it('defaults source sharing per destination and resets explicit choices on room and thread changes', () => {
  setup();
  chooseRoom('Source room');
  expect(sourceLinkChecked()).toBe('true');
  fireEvent.click(sourceSwitch());
  expect(sourceLinkChecked()).toBe('false');
  chooseThread('Source thread');
  expect(sourceLinkChecked()).toBe('true');
  fireEvent.click(sourceSwitch());
  chooseThread('Room timeline');
  expect(sourceLinkChecked()).toBe('true');
  fireEvent.click(sourceSwitch());
  chooseRoom('Plain room');
  expect(sourceLinkChecked()).toBe('false');
  fireEvent.click(sourceSwitch());
  chooseRoom('Source room');
  expect(sourceLinkChecked()).toBe('true');
  chooseRoom('Plain room');
  expect(sourceLinkChecked()).toBe('false');
  chooseRoom('Secure chat');
  expect(sourceLinkChecked()).toBe('false');
  fireEvent.click(sourceSwitch());
  chooseThread('Project kickoff');
  expect(sourceLinkChecked()).toBe('false');
});

it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
  'pins the cross-room disclosure only while sharing the source link on %s',
  (size) => {
    setup(false, undefined, undefined, { size });
    const disclosureText =
      /Including the link shares the source room and message IDs.*even people who don't have access/;
    const send = screen.getByRole('button', { name: 'Send' });
    const footer = send.parentElement?.parentElement;
    expect(screen.queryByText(disclosureText)).toBeNull();
    chooseRoom('Plain room');
    const disclosureId = screen.getByText(disclosureText).id;
    expect(disclosureId).not.toBe('');
    const expectDisclosure = (sourceLinkOn: boolean) => {
      const disclosure = screen.getByText(disclosureText);
      const switchRow = sourceSwitch().parentElement;
      expect(sourceLinkChecked()).toBe(String(sourceLinkOn));
      expect(disclosure.id).toBe(disclosureId);
      expect(sourceSwitch().getAttribute('aria-describedby')).toBe(disclosureId);
      expect(switchRow?.nextElementSibling).toBe(sourceLinkOn ? null : disclosure);
      expect(footer?.contains(disclosure)).toBe(sourceLinkOn);
    };
    expectDisclosure(false);
    fireEvent.click(sourceSwitch());
    expectDisclosure(true);
    fireEvent.click(sourceSwitch());
    expectDisclosure(false);
    chooseRoom('Source room');
    expect(screen.queryByText(disclosureText)).toBeNull();
    expect(sourceSwitch().hasAttribute('aria-describedby')).toBe(false);
  }
);

it('checks source-link bytes while preserving the preview of a valid message', () => {
  setup();
  chooseRoom('Plain room');
  fireEvent.change(screen.getByRole('textbox', { name: 'Add a note (optional)' }), {
    target: { value: 'x'.repeat(MAX_EVENT_CONTENT_BYTES - 140) },
  });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  expect(send.disabled).toBe(false);
  fireEvent.click(sourceSwitch());
  const feedback = screen.getByRole('status');
  expect(feedback.textContent).toMatch(/too large to forward/);
  expect(feedback.parentElement).toBe(send.parentElement?.parentElement);
  expect(screen.getByLabelText('Message to forward').textContent).toBe('Forward me');
  expect(send.disabled).toBe(true);
  fireEvent.click(sourceSwitch());
  expect(send.disabled).toBe(false);
});

it('on desktop, focuses search and restores the explicit opener when ModalLayer closes', async () => {
  const stopTracking = installOverlayFocus();
  const { unmount: removeOpener } = render(<button type="button">Message actions</button>);
  const opener = roomButton('Message actions');
  try {
    // The message menu is already gone, so the opener is not the currently focused element.
    expect(document.activeElement).toBe(document.body);
    const { onClose, unmount } = setup(false, undefined, undefined, { opener });
    const dialog = screen.getByRole('dialog', { name: 'Forward message' });
    expect(dialog.closest('[data-modal-layer]')).not.toBeNull();
    const search = within(dialog).getByRole('searchbox');
    await waitFor(() => expect(document.activeElement).toBe(search));
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  } finally {
    stopTracking();
    removeOpener();
  }
});

it('on mobile, dismisses the thread menu before the sheet and restores the explicit opener', async () => {
  const stopTracking = installOverlayFocus();
  const { unmount: removeOpener } = render(<button type="button">Message actions</button>);
  const opener = roomButton('Message actions');
  try {
    const { onClose, unmount } = setup(false, undefined, undefined, {
      size: ScreenSize.Mobile,
      opener,
    });
    const dialog = screen.getByRole('dialog', { name: 'Forward message' });
    expect(dialog.closest('[data-modal-layer]')).toBeNull();
    expect(document.activeElement).not.toBe(within(dialog).getByRole('searchbox'));
    chooseRoom('Secure chat');
    const trigger = threadTrigger();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const timeline = threadMenu().getByRole('menuitemradio', {
      name: 'Room timeline',
      checked: true,
    });
    expect(document.activeElement).toBe(timeline);
    fireEvent.keyDown(timeline, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  } finally {
    stopTracking();
    removeOpener();
  }
});
