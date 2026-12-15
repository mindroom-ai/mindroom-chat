// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ClientEvent,
  createClient,
  EventTimelineSet,
  MatrixEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, expect, it, vi } from 'vitest';
import { PinHistoryCard } from './PinHistoryCard';
import { installEventContentGuard } from '../../matrix/protocol/untrustedContent';

const USER = '@river:example.org';
const AUTHOR = '@fern:example.org';
const ROOM = '!garden:example.org';
const TARGET = '$pin';
const STALE = 'Bring the old seed tray.';
const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
const openPin = vi.fn();

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../matrix/session/useSessionStore', () => ({ useActiveSession: () => undefined }));
vi.mock('./useOpenPin', () => ({ useOpenPin: () => openPin }));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

const raw = (body = STALE) => ({
  event_id: TARGET,
  room_id: ROOM,
  origin_server_ts: 1,
  sender: AUTHOR,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body },
});

const knownReply = () => {
  const event = raw();
  return new MatrixEvent({
    ...event,
    content: {
      ...event.content,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  });
};

const mount = (room: Room, ignored = new Set<string>()) =>
  render(
    <QueryClientProvider client={client}>
      <PinHistoryCard room={room} actor={USER} at={1} target={TARGET} ignored={ignored} />
    </QueryClientProvider>
  );

// jsdom does not synthesize the button's zero-detail click on Enter.
const pressEnter = (button: HTMLElement) => {
  if (fireEvent.keyDown(button, { key: 'Enter' })) fireEvent.click(button, { detail: 0 });
  fireEvent.keyUp(button, { key: 'Enter' });
};

afterEach(() => {
  cleanup();
  client.clear();
  openPin.mockClear();
  vi.restoreAllMocks();
});

it('refreshes a mounted preview after a room timeline reset that missed the redaction', async () => {
  const room = new Room(ROOM, mx, USER);
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(raw());
  const ordinaryKey = [ROOM, TARGET, undefined];
  const ordinary = new MatrixEvent(raw());
  client.setQueryData(ordinaryKey, ordinary);
  mount(room);
  await screen.findByRole('button', { name: /Bring the old seed tray/ });

  fetch.mockResolvedValue({
    ...raw(),
    content: {},
    unsigned: {
      redacted_because: {
        type: 'm.room.redaction',
        event_id: '$delete',
        room_id: ROOM,
        sender: AUTHOR,
        origin_server_ts: 2,
        content: { redacts: TARGET },
        unsigned: {},
      },
    },
  });
  await act(async () => {
    room.emit(RoomEvent.TimelineReset, room, new EventTimelineSet(room), false);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  act(() => {
    room.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), false);
  });

  await screen.findByRole('button', { name: /This message has been deleted/i });
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  expect(client.getQueryData(ordinaryKey)).toBe(ordinary);
});

it('keeps focus without a stale body or keyboard activation while refetching', async () => {
  const room = new Room(ROOM, mx, USER);
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(raw());
  let resolve!: (event: ReturnType<typeof raw>) => void;
  const deferred = new Promise<ReturnType<typeof raw>>((done) => {
    resolve = done;
  });
  mount(room);
  const button = await screen.findByRole('button', { name: /Bring the old seed tray/ });
  button.focus();

  fetch.mockReturnValueOnce(deferred);
  act(() => {
    void client.refetchQueries();
  });
  await screen.findByText('Loading message…');
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(button.tabIndex).toBe(-1);
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  pressEnter(button);
  expect(openPin).not.toHaveBeenCalled();

  await act(async () => {
    resolve(raw('Bring the new seed tray.'));
  });
  expect(await screen.findByRole('button', { name: /Bring the new seed tray/ })).toBe(button);
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute('aria-disabled')).not.toBe('true');
  expect(button.tabIndex).toBe(0);
  pressEnter(button);
  expect(openPin).toHaveBeenCalledExactlyOnceWith(TARGET, undefined);
});

it('cannot open a failed preview when only a detached copy names an ignored sender', async () => {
  const room = new Room(ROOM, mx, USER);
  room.addKnownEvent(new MatrixEvent(raw()));
  expect(room.findTimelineEventById(TARGET)).toBeUndefined();
  expect(room.findEventById(TARGET)?.getSender()).toBe(AUTHOR);
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue({ errcode: 'M_NOT_FOUND' });
  mount(room, new Set([AUTHOR]));

  const button = await screen.findByRole('button', { name: /Message unavailable/ });
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(button.tabIndex).toBe(-1);
  fireEvent.click(button);
  expect(openPin).not.toHaveBeenCalled();
});

it.each(['an unknown event', 'known room state'])(
  'does not offer a jump to %s after a failed read',
  async (target) => {
    const room = new Room(ROOM, mx, USER);
    if (target === 'known room state') {
      const state = new MatrixEvent({ ...raw(), type: 'm.room.name', state_key: '' });
      room.getUnfilteredTimelineSet().addLiveEvent(state, { addToState: false });
      expect(room.findEventById(TARGET)).toBe(state);
    }
    vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue({ errcode: 'M_NOT_FOUND' });
    mount(room);

    const button = await screen.findByRole('button', { name: /Message unavailable/ });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.tabIndex).toBe(-1);
    expect(screen.queryByText(STALE, { exact: false })).toBeNull();
    fireEvent.click(button);
    expect(openPin).not.toHaveBeenCalled();
  }
);

it.each([false, true])(
  'honors server ignore without retrying (local reply: %s)',
  async (local) => {
    const room = new Room(ROOM, mx, USER);
    if (local) room.addKnownEvent(knownReply());
    const fetch = vi
      .spyOn(mx, 'fetchRoomEvent')
      .mockRejectedValueOnce({ errcode: 'M_SENDER_IGNORED' })
      .mockResolvedValue(raw());
    mount(room);

    const button = await screen.findByRole('button', { name: /Message unavailable/ });
    expect(fetch).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.tabIndex).toBe(-1);
    expect(screen.queryByText(STALE, { exact: false })).toBeNull();
    pressEnter(button);
    expect(openPin).not.toHaveBeenCalled();
  }
);

it('opens a known reply in its thread when fetching the pin preview fails', async () => {
  const room = new Room(ROOM, mx, USER);
  room.addKnownEvent(knownReply());
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue({ errcode: 'M_NOT_FOUND' });
  mount(room);

  const button = await screen.findByRole('button', { name: /Message unavailable/ });
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  fireEvent.click(button);
  expect(openPin).toHaveBeenCalledExactlyOnceWith(TARGET, '$root');
});

const replacement = (body: string) => ({
  event_id: '$edit',
  sender: AUTHOR,
  origin_server_ts: 2,
  unsigned: {},
  type: 'm.room.message',
  content: {
    'm.relates_to': { rel_type: 'm.replace', event_id: TARGET },
    'm.new_content': { msgtype: 'm.text', body },
  },
});

it('keeps a thread jump without edit keys or superseded text and recovers on the same mount', async () => {
  installEventContentGuard();
  const room = new Room(ROOM, mx, USER);
  const edit = replacement('Use the new tray.');
  let fail!: (error: DecryptionError) => void;
  const pending = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const decryptEvent = vi
    .fn<(event: MatrixEvent) => Promise<unknown>>()
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ clearEvent: { type: edit.type, content: edit.content } });
  const crypto = { decryptEvent } as unknown as NonNullable<ReturnType<typeof mx.getCrypto>>;
  vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto);
  vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue({
    ...raw(),
    content: { ...raw().content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
    unsigned: {
      'm.relations': {
        'm.replace': {
          ...edit,
          type: 'm.room.encrypted',
          content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'sealed' },
        },
      },
    },
  });
  mount(room);
  const button = await screen.findByRole('button', { name: /Message from/ });
  expect(button.tabIndex).toBe(0);
  button.focus();
  pressEnter(button);
  expect(openPin).toHaveBeenCalledExactlyOnceWith(TARGET, '$root');
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  await act(async () => {
    fail(new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no key'));
  });
  expect(screen.getByRole('button', { name: /Message from/ })).toBe(button);
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(openPin).toHaveBeenCalledTimes(2);
  expect(openPin).toHaveBeenLastCalledWith(TARGET, '$root');
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  const [applied] = decryptEvent.mock.calls[0]!;
  await act(async () => {
    await applied.attemptDecryption(
      crypto as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]
    );
  });
  expect(await screen.findByRole('button', { name: /Use the new tray/ })).toBe(button);
});

it('drops an in-flight response bundling an edit redacted before the response arrived', async () => {
  const room = new Room(ROOM, mx, USER);
  const edit = replacement('Withdrawn edit');
  const stale = { ...raw(), unsigned: { 'm.relations': { 'm.replace': edit } } };
  let finish!: (event: typeof stale) => void;
  const response = new Promise<typeof stale>((resolve) => {
    finish = resolve;
  });
  const fetch = vi
    .spyOn(mx, 'fetchRoomEvent')
    .mockReturnValueOnce(response)
    .mockResolvedValue(raw());
  mount(room);
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const signal = fetch.mock.calls[0]?.[2]?.abortSignal;
  expect(signal?.aborted).toBe(false);
  await act(async () => {
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        type: 'm.room.redaction',
        event_id: '$remove-edit',
        room_id: ROOM,
        redacts: '$edit',
      })
    );
    expect(signal?.aborted).toBe(true);
    finish(stale);
  });
  await screen.findByText(/Bring the old seed tray/);
  expect(screen.queryByText(/Withdrawn edit/)).toBeNull();
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  focusManager.setFocused(undefined);
  expect(fetch).toHaveBeenCalledTimes(2);
});
