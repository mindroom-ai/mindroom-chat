// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, EventTimelineSet, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { PinHistoryCard } from './PinHistoryCard';

const USER = '@river:example.org';
const AUTHOR = '@fern:example.org';
const ROOM = '!garden:example.org';
const TARGET = '$pin';
const STALE = 'Bring the old seed tray.';
const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
const client = new QueryClient();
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

it('opens a known reply in its thread when fetching the pin preview fails', async () => {
  const room = new Room(ROOM, mx, USER);
  const event = raw();
  room.addKnownEvent(
    new MatrixEvent({
      ...event,
      content: {
        ...event.content,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    })
  );
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue({ errcode: 'M_NOT_FOUND' });
  mount(room);

  const button = await screen.findByRole('button', { name: /Message unavailable/ });
  expect(screen.queryByText(STALE, { exact: false })).toBeNull();
  fireEvent.click(button);
  expect(openPin).toHaveBeenCalledExactlyOnceWith(TARGET, '$root');
});
