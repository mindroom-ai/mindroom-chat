// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { getMatrixToRoom, getMatrixToRoomEvent } from '../../matrix/matrix-to';
import { renderTextWithLatex } from './react-custom-html-parser';

const SOURCE = '!studio:example.org';
const TARGET = '!orchard:example.org:8448';
const INVITE = '!shed:example.org';
const ROOT = '$RootReference0001';
const REPLY = '$ReplyReference001';
const MESSAGE = '$message:example.org:8448';
const REDACTED = '$RedactedReference01';
const REACTION = '$ReactionReference01';
const EDIT = '$EditReference0001';
const HISTORICAL = '$HistoricalReference';
const ME = '@reader:example.org';

const rooms = () => {
  const client = createClient({ baseUrl: 'https://example.org', userId: ME });
  const addRoom = (id: string, name: string, membership = KnownMembership.Join) => {
    const room = new Room(id, client, ME);
    room.updateMyMembership(membership);
    room.name = name;
    client.store.storeRoom(room);
    return room;
  };
  const source = addRoom(SOURCE, 'Studio');
  const target = addRoom(TARGET, 'بستان www.example.org or maps@example.org');
  addRoom(INVITE, 'Shed', KnownMembership.Invite);
  const add = (room: Room, id: string, fields: Partial<MatrixEvent['event']> = {}) => {
    const event = new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: '@gardener:example.org',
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
  return client;
};

const renderProse = (text: string, roomId = SOURCE) => {
  const { container } = render(
    renderTextWithLatex(text, { matrixReferences: { client: rooms(), roomId } })
  );
  const links = [...container.querySelectorAll('a')];
  return { container, links, hrefs: links.map((link) => link.getAttribute('href')) };
};

afterEach(cleanup);

describe('raw Matrix references in prose', () => {
  it('keeps punctuation outside a joined room ID and does not linkify the RTL pill label', () => {
    const { container, links, hrefs } = renderProse(
      `راجع (${TARGET}), أو ${INVITE} أو !unknown:example.org.`
    );
    expect(hrefs).toEqual([getMatrixToRoom(TARGET)]);
    expect(links[0]?.getAttribute('dir')).toBe('auto');
    expect(links[0]?.textContent).toBe('#بستان www.example.org or maps@example.org');
    expect(links[0]?.querySelector('a')).toBeNull();
    expect(container.textContent).toBe(
      `راجع (#بستان www.example.org or maps@example.org), أو ${INVITE} أو !unknown:example.org.`
    );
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
    expect(links[0]?.textContent).toContain('Thread in #بستان');
    expect(links[1]?.textContent).toContain('gardener');
    expect(links[2]?.textContent).toContain('gardener');
    expect(links[3]?.textContent).toContain('Message in #بستان');
    expect(container.textContent).not.toContain('( ROOM');
  });

  it('keeps rejected pairs whole, but treats currency and a room token independently', () => {
    const literal = [
      ...[REDACTED, REACTION, EDIT].map((id) => `${id} (room ${TARGET})`),
      `${ROOT} (room ${INVITE})`,
      `${REDACTED} (room ${INVITE})`,
      `${ROOT} (room !lost:example.org)`,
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

  it('does not recognize prefixes of malformed tokens or IDs inside a URL', () => {
    const url = `https://example.net/(${TARGET})`;
    const text = `${TARGET}:oops ${TARGET}tail ${TARGET}/path x${TARGET} ${MESSAGE}:extra ${url}`;
    const { container, links } = renderProse(text, TARGET);
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('data-mention-id')).toBeNull();
    expect(container.textContent).toBe(text);
  });
});
