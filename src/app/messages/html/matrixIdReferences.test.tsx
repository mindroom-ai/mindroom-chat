// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import { adoptCachedThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { getMatrixToRoom, getMatrixToRoomEvent } from '../../matrix/matrix-to';
import { renderTextWithLatex } from './react-custom-html-parser';

const SOURCE = '!studio:example.org';
const TARGET = '!orchard:example.org:8448';
const V12 = `!${'Ab_-'.repeat(10)}AbQ`;
const SENDER = '@gardener:example.org';
const INVITE = '!shed:example.org';
const ROOT = '$RootReference0001';
const REPLY = '$ReplyReference001';
const MESSAGE = '$message:example.org:8448';
const REDACTED = '$RedactedReference01';
const REACTION = '$ReactionReference01';
const EDIT = '$EditReference0001';
const HISTORICAL = '$HistoricalReference';
const ME = '@reader:example.org';

const rooms = (destination = TARGET, lazyLoadMembers = false) => {
  const client = createClient({ baseUrl: 'https://example.org', userId: ME });
  const addRoom = (id: string, name: string, membership = KnownMembership.Join) => {
    const room = new Room(id, client, ME, { lazyLoadMembers });
    room.updateMyMembership(membership);
    room.name = name;
    client.store.storeRoom(room);
    return room;
  };
  const source = addRoom(SOURCE, 'Studio');
  const target = addRoom(destination, 'بستان www.example.org or maps@example.org');
  addRoom(INVITE, 'Shed', KnownMembership.Invite);
  addRoom('!unnamed:example.org', '!unnamed:example.org');
  const add = (room: Room, id: string, fields: Partial<MatrixEvent['event']> = {}) => {
    const event = new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: SENDER,
      type: 'm.room.message',
      origin_server_ts: 42,
      content: { msgtype: 'm.text', body: 'Water the pear trees' },
      ...fields,
    });
    room.addKnownEvent(event);
    return event;
  };
  const root = add(target, ROOT);
  target.createThread(ROOT, root, [], false);
  add(target, REPLY, { content: { 'm.relates_to': { rel_type: 'm.thread', event_id: ROOT } } });
  add(target, MESSAGE);
  add(target, REDACTED, {
    unsigned: {
      redacted_because: {
        event_id: '$redaction',
        sender: ME,
        type: 'm.room.redaction',
        content: { redacts: REDACTED },
        origin_server_ts: 100,
        unsigned: {},
      },
    },
  });
  add(target, REACTION, { type: 'm.reaction' });
  add(target, EDIT, { content: { 'm.relates_to': { rel_type: 'm.replace', event_id: MESSAGE } } });
  add(source, REDACTED);
  add(source, REACTION);
  add(source, EDIT);
  return { client, target };
};

const renderProse = (
  text: string,
  roomId = SOURCE,
  { client }: Pick<ReturnType<typeof rooms>, 'client'> = rooms()
) => {
  const { container, unmount } = render(
    renderTextWithLatex(text, { matrixReferences: { client, roomId } })
  );
  const links = [...container.querySelectorAll('a')];
  return { container, links, unmount, hrefs: links.map((link) => link.getAttribute('href')) };
};

afterEach(cleanup);

describe('raw Matrix references in prose', () => {
  it('keeps punctuation outside a joined room ID and does not linkify the RTL pill label', () => {
    const { container, links, hrefs } = renderProse(
      `راجع (${TARGET}), أو ${INVITE} أو !unknown:example.org.`
    );
    expect(hrefs).toEqual([getMatrixToRoom(TARGET)]);
    expect(links[0]?.getAttribute('dir')).toBe('auto');
    expect(links[0]?.dataset.findSource).toBe(TARGET);
    expect(links[0]?.textContent).toBe('#بستان www.example.org or maps@example.org');
    expect(links[0]?.querySelector('a')).toBeNull();
    expect(container.textContent).toBe(
      `راجع (#بستان www.example.org or maps@example.org), أو ${INVITE} أو !unknown:example.org.`
    );
  });

  it('keeps an in-app destination link whole beside raw references', () => {
    const destination = 'mindroom://ui/room/panel/members';
    const { container, hrefs } = renderProse(
      `Open ${destination} for ${TARGET}, then ${ROOT} (room ${TARGET}).`
    );
    expect(hrefs).toEqual([
      destination,
      getMatrixToRoom(TARGET),
      getMatrixToRoomEvent(TARGET, ROOT),
    ]);
    expect(container.querySelector('a a')).toBeNull();
  });

  it('links explicit pairs atomically, including historical events, without a source room', () => {
    const text = [ROOT, REPLY, MESSAGE, HISTORICAL]
      .map((id) => `${id} ( ROOM ${TARGET} )`)
      .join(', ');
    const { container, links, hrefs } = renderProse(text, '!unknown:example.org');
    expect(hrefs).toEqual(
      [ROOT, REPLY, MESSAGE, HISTORICAL].map((id) => getMatrixToRoomEvent(TARGET, id))
    );
    expect(links.map((link) => link.dataset.mentionEventId)).toEqual([
      ROOT,
      REPLY,
      MESSAGE,
      HISTORICAL,
    ]);
    expect(links[0]?.textContent).toBe('Thread in #بستان www.example.org or maps@example.org');
    expect(links[1]?.textContent).toContain('Message in #بستان');
    expect(links[1]?.dataset.findSource).toBe(`${REPLY} ( ROOM ${TARGET} )`);
    expect(links[2]?.textContent).toContain('Message in #بستان');
    expect(links[3]?.textContent).toContain('Message in #بستان');
    expect(container.textContent).not.toContain('( ROOM');
  });

  it('keeps rejected pairs whole, but treats currency and a room token independently', () => {
    const literal = [
      ...[REDACTED, REACTION, EDIT].map((id) => `${id} (room ${TARGET})`),
      `${ROOT} (room ${INVITE})`,
      `${REDACTED} (room ${INVITE})`,
      `${ROOT} (room !lost:example.org)`,
      `${ROOT} (room !unnamed:example.org)`,
      '!unnamed:example.org',
    ].join(', ');
    const { container, hrefs } = renderProse(`${literal}. Price: $5 (room ${TARGET}).`);
    expect(hrefs).toEqual([getMatrixToRoom(TARGET)]);
    expect(container.textContent).toContain(`${literal}. Price: $5 (room #بستان`);
  });

  it.each(['...', '…', ',;', '\u2014then reply'])(
    'keeps explicit pairs atomic before %s',
    (suffix) => {
      const historical = `${HISTORICAL} (room ${TARGET})`;
      const rejected = `${REDACTED} (room ${TARGET})`;
      const { container, hrefs } = renderProse(`${historical}${suffix} ${rejected}${suffix}`);
      expect(hrefs).toEqual([getMatrixToRoomEvent(TARGET, HISTORICAL)]);
      expect(container.textContent).toBe(
        `Message in #بستان www.example.org or maps@example.org${suffix} ${rejected}${suffix}`
      );
    }
  );

  it('resolves standalone events only in the joined source room', () => {
    const prose = `${ROOT}, (${REPLY}); ${MESSAGE}. ${HISTORICAL} ${REDACTED} ${REACTION} ${EDIT} $5 $HOME`;
    const { container, hrefs } = renderProse(prose, TARGET);
    expect(hrefs).toEqual([ROOT, REPLY, MESSAGE].map((id) => getMatrixToRoomEvent(TARGET, id)));
    expect(container.textContent).toContain(
      `. ${HISTORICAL} ${REDACTED} ${REACTION} ${EDIT} $5 $HOME`
    );
    expect(renderProse(`${ROOT} ${REPLY} ${MESSAGE}`).hrefs).toEqual([]);
    expect(renderProse(prose, INVITE).hrefs).toEqual([]);
  });

  it('routes a room, its thread and its exact reply in a v12 room without matching prefixes', () => {
    const text = `${V12}. ${ROOT} (room ${V12}); ${REPLY} (room ${V12})! ${V12}extra ${V12}:oops`;
    const { hrefs } = renderProse(text, SOURCE, rooms(V12));
    expect(hrefs).toEqual([
      getMatrixToRoom(V12),
      getMatrixToRoomEvent(V12, ROOT),
      getMatrixToRoomEvent(V12, REPLY),
    ]);
  });

  it.each(['a', 'é'])(
    'leaves overlong IDs using %s literal even when the room is stored',
    (char) => {
      const room = (count: number) => `!${char.repeat(count)}:example.org`;
      const allowed = char === 'a' ? 242 : 121;
      expect(renderProse(room(allowed), SOURCE, rooms(room(allowed))).hrefs).toHaveLength(1);
      expect(renderProse(room(allowed + 1), SOURCE, rooms(room(allowed + 1))).hrefs).toHaveLength(
        0
      );
    }
  );

  it('shows a clock without unsafe identity before the members load or after a name clash', () => {
    const fixture = rooms(TARGET, true);
    const { target } = fixture;
    const member = (userId: string) =>
      new MatrixEvent({
        type: 'm.room.member',
        room_id: TARGET,
        sender: userId,
        state_key: userId,
        content: { membership: 'join', displayname: 'Pear Keeper' },
      });
    target.currentState.setStateEvents([member(SENDER)]);
    const { links } = renderProse(`${REPLY} (room ${TARGET})`, SOURCE, fixture);
    const link = links[0]!;
    const neutral = 'Message in #بستان www.example.org or maps@example.org';
    const clock = () => link.querySelector('time')?.textContent;
    const assertNeutral = () => {
      expect(clock()).toMatch(/\d+:\d+/);
      expect(link.textContent).toBe(`${neutral}\u00a0·\u00a0${clock()}`);
    };
    assertNeutral();
    act(() => {
      target.currentState.markOutOfBandMembersStarted();
      target.currentState.setOutOfBandMembers([]);
    });
    expect(link.textContent).toContain('Pear Keeper');
    expect(clock()).toMatch(/\d+:\d+/);
    act(() => target.currentState.setStateEvents([member('@other:example.org')]));
    assertNeutral();
  });

  it('updates a mounted room and bare event reference as local sync brings them in', async () => {
    const client = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(TARGET, client, ME);
    room.name = 'Orchard';
    client.reEmitter.reEmit(room, [RoomEvent.MyMembership]);
    room.updateMyMembership(KnownMembership.Join);
    const raw = `${TARGET} and ${MESSAGE}`;
    const { container } = renderProse(raw, TARGET, { client });
    const hrefs = () => [...container.querySelectorAll('a')].map((link) => link.href);
    expect(container.textContent).toBe(raw);
    act(() => {
      client.store.storeRoom(room);
      client.emit(ClientEvent.Room, room);
    });
    expect(hrefs()).toEqual([getMatrixToRoom(TARGET)]);
    const message = new MatrixEvent({
      room_id: TARGET,
      event_id: MESSAGE,
      sender: SENDER,
      origin_server_ts: 42,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Water the trees' },
    });
    let registered = false;
    room.on(RoomEvent.KnownEventsChanged, () => {
      registered = true;
    });
    await act(() => room.addLiveEvents([message], { addToState: false }));
    expect(registered).toBe(false);
    expect(hrefs()).toEqual([getMatrixToRoom(TARGET), getMatrixToRoomEvent(TARGET, MESSAGE)]);
    act(() => room.updateMyMembership(KnownMembership.Leave));
    expect(container.textContent).toBe(raw);
  });

  it('restores mounted cross-room references when sync deletes the destination', () => {
    const fixture = rooms();
    const { client, target } = fixture;
    const baseline = client.listenerCount(ClientEvent.DeleteRoom);
    const raw = `${TARGET} and ${MESSAGE} (room ${TARGET}).`;
    const { container, hrefs, unmount } = renderProse(raw, SOURCE, fixture);
    expect(hrefs).toEqual([getMatrixToRoom(TARGET), getMatrixToRoomEvent(TARGET, MESSAGE)]);
    act(() => {
      client.store.removeRoom(TARGET);
      client.emit(ClientEvent.DeleteRoom, TARGET);
    });
    expect(target.getMyMembership()).toBe(KnownMembership.Join);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe(raw);
    unmount();
    expect(client.listenerCount(ClientEvent.DeleteRoom)).toBe(baseline);
  });

  it('keeps raw references to a local power-level event wholly literal', async () => {
    const fixture = rooms();
    const eventId = '$PowerLevelsReference';
    const event = new MatrixEvent({
      event_id: eventId,
      room_id: TARGET,
      sender: ME,
      state_key: '',
      type: 'm.room.power_levels',
      origin_server_ts: 100,
      content: { users: { [ME]: 100 } },
    });
    await fixture.target.addLiveEvents([event], { addToState: false });
    expect(fixture.target.findTimelineEventById(eventId)).toBe(event);
    const raw = `${eventId} and ${eventId} (room ${TARGET}).`;
    const { container, hrefs } = renderProse(raw, TARGET, fixture);
    expect(hrefs).toEqual([]);
    expect(container.textContent).toBe(raw);
  });

  it('restores the raw pair when a rootless thread adopts a redacted root', () => {
    const fixture = rooms();
    const { target } = fixture;
    const thread = target.createThread(HISTORICAL, undefined, [], false, true);
    expect(thread.rootEvent).toBeUndefined();
    const listenerCounts = () =>
      ([ThreadEvent.New, ThreadEvent.Update, ThreadEvent.Delete] as const).map((event) =>
        target.listenerCount(event)
      );
    const baseline = listenerCounts();
    const raw = `${HISTORICAL} (room ${TARGET})`;
    const { container, hrefs, unmount } = renderProse(raw, SOURCE, fixture);
    expect(hrefs).toEqual([getMatrixToRoomEvent(TARGET, HISTORICAL)]);
    const root = new MatrixEvent({
      event_id: HISTORICAL,
      room_id: TARGET,
      type: 'm.room.message',
      unsigned: {
        redacted_because: {
          event_id: '$cachedRedaction',
          type: 'm.room.redaction',
          redacts: HISTORICAL,
          sender: ME,
          origin_server_ts: 100,
          content: {},
          unsigned: {},
        },
      },
    });
    act(() => adoptCachedThreadRoot(target, root));
    expect(thread.rootEvent).toBe(root);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe(raw);
    unmount();
    expect(listenerCounts()).toEqual(baseline);
  });

  it.each(['...', '\u2026', '\u2013then', '\u2014then'])(
    'ends known standalone references before prose punctuation %s',
    (suffix) => {
      const { hrefs, container } = renderProse(`${TARGET}${suffix} ${MESSAGE}${suffix}`, TARGET);
      expect(hrefs).toEqual([getMatrixToRoom(TARGET), getMatrixToRoomEvent(TARGET, MESSAGE)]);
      expect(container.textContent?.split(suffix)).toHaveLength(3);
    }
  );

  it('does not reinterpret a malformed explicit destination as the source room', () => {
    const raw = `${MESSAGE} (room ${TARGET}/path), ${MESSAGE} (room ${TARGET} without a close`;
    const { container, hrefs } = renderProse(raw, TARGET);
    expect(hrefs).toEqual([]);
    expect(container.textContent).toBe(raw);
  });

  it('does not recognize prefixes of malformed tokens or IDs inside a URL', () => {
    const url = `https://example.net/(${TARGET})`;
    const text = `${TARGET}:oops ${TARGET}tail ${TARGET}/path ${TARGET}...invalid x${TARGET} ${MESSAGE}:extra ${url}`;
    const { container, links } = renderProse(text, TARGET);
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('data-mention-id')).toBeNull();
    expect(container.textContent).toBe(text);
  });
});
