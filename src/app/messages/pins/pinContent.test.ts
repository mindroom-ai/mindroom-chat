import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ClientEvent, createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { SENDER_IGNORED, useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { getSyncedEdit, keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { getPinContent, getPinPreview, readPinRevision } from './pinContent';

const ROOM_ID = '!terminal:example.org';
const SENDER = '@coordinator:example.org';
const mx = createClient({ baseUrl: 'https://example.org', userId: SENDER });

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../matrix/session/useSessionStore', () => ({ useActiveSession: () => undefined }));

const reply = () =>
  new MatrixEvent({
    event_id: '$reply',
    room_id: ROOM_ID,
    sender: SENDER,
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Straddle carrier 12 has a hydraulic leak.' },
  });

/** The sender's edit of `$reply`, still encrypted. */
const encryptedEdit = () =>
  new MatrixEvent({
    event_id: '$edit',
    room_id: ROOM_ID,
    sender: SENDER,
    origin_server_ts: 2,
    type: 'm.room.encrypted',
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'sealed',
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    },
  });

const editContent = (body: string) => ({
  msgtype: 'm.text',
  body: `* ${body}`,
  'm.new_content': { msgtype: 'm.text', body },
  'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
});

const decryptAs = (body: string) =>
  ({
    decryptEvent: vi.fn().mockResolvedValue({
      clearEvent: { type: 'm.room.message', content: editContent(body) },
    }),
  }) as unknown as Parameters<MatrixEvent['attemptDecryption']>[0];

describe('getPinContent', () => {
  it('is the message itself without an edit', () => {
    expect(getPinContent(reply())).toEqual({
      content: { msgtype: 'm.text', body: 'Straddle carrier 12 has a hydraulic leak.' },
      edited: false,
    });
  });

  it('is the message as sent while its newest edit is not decrypted, not an empty message', () => {
    const event = reply();
    event.makeReplaced(encryptedEdit());
    // The SDK reads the edit's missing new content as an empty message.
    expect(event.getContent()).toEqual({});
    expect(getPinContent(event)).toEqual({
      content: { msgtype: 'm.text', body: 'Straddle carrier 12 has a hydraulic leak.' },
      edited: false,
    });
  });

  it('is the edit once it is decrypted', async () => {
    const event = reply();
    const edit = encryptedEdit();
    event.makeReplaced(edit);
    await edit.attemptDecryption(decryptAs('Straddle carrier 12 is back in service.'));
    expect(getPinContent(event)).toEqual({
      content: { msgtype: 'm.text', body: 'Straddle carrier 12 is back in service.' },
      edited: true,
    });
  });

  it('keeps its sender’s text when the server bundles another member’s edit with it', () => {
    const event = createClient({ baseUrl: 'https://example.org', userId: SENDER }).getEventMapper()(
      {
        ...reply().event,
        unsigned: {
          'm.relations': {
            'm.replace': {
              event_id: '$foreign-edit',
              room_id: ROOM_ID,
              sender: '@visitor:example.org',
              origin_server_ts: 2,
              type: 'm.room.message',
              content: editContent('Straddle carrier 12 is cleared to drive.'),
            },
          },
        },
      }
    );
    expect(getPinContent(event)).toEqual({
      content: { msgtype: 'm.text', body: 'Straddle carrier 12 has a hydraulic leak.' },
      edited: false,
    });
  });
});

it('does not mark the pin menu original as edited for a malformed replacement', () => {
  const room = new Room(ROOM_ID, mx, SENDER);
  const original = reply();
  const malformed = new MatrixEvent({
    ...original.event,
    event_id: '$malformed-edit',
    origin_server_ts: 2,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': 'Not an object',
    },
  });
  original.makeReplaced(malformed);
  const revision = readPinRevision(room, original);
  expect(revision.content).toEqual(original.getOriginalContent());
  expect(revision.edit).toBeUndefined();
});

describe('history preview', () => {
  const room = new Room(ROOM_ID, mx, SENDER);
  const ignored = new Set<string>();

  it('distinguishes loading and missing targets and does not expose ignored or foreign originals', () => {
    expect(getPinPreview(room, undefined, ignored)).toEqual({ kind: 'loading' });
    expect(getPinPreview(room, null, ignored)).toEqual({ kind: 'unavailable' });
    expect(getPinPreview(room, reply(), new Set([SENDER]))).toEqual({ kind: 'unavailable' });
    expect(
      getPinPreview(
        room,
        new MatrixEvent({ ...reply().event, room_id: '!other:example.org' }),
        ignored
      )
    ).toEqual({ kind: 'unavailable' });
  });

  it.each([undefined, 'An older surviving edit'])(
    'does not surface a withdrawn sync edit when the server replacement is %s',
    async (survivingBody) => {
      const original = reply();
      const withdrawn = new MatrixEvent({
        ...original.event,
        event_id: '$withdrawn',
        origin_server_ts: 3,
        content: editContent('Withdrawn text'),
      });
      const stopEdits = keepSyncedEdits(mx);
      const fetch = vi
        .spyOn(mx, 'fetchRoomEvent')
        .mockResolvedValueOnce({
          ...original.event,
          unsigned: survivingBody
            ? {
                'm.relations': {
                  'm.replace': {
                    ...original.event,
                    event_id: '$surviving',
                    origin_server_ts: 2,
                    content: editContent(survivingBody),
                  },
                },
              }
            : {},
        })
        .mockResolvedValueOnce({
          ...withdrawn.event,
          content: {},
          unsigned: {
            redacted_because: {
              type: 'm.room.redaction',
              event_id: '$redaction',
              room_id: ROOM_ID,
              sender: SENDER,
              origin_server_ts: 4,
              content: { redacts: '$withdrawn' },
              unsigned: {},
            },
          },
        });
      const client = new QueryClient();
      const bodies: unknown[] = [];
      const Probe = () => {
        const event = useRoomEvent(room, '$reply', undefined, { current: true });
        const preview = getPinPreview(room, event === SENDER_IGNORED ? null : event, ignored);
        if (preview.kind === 'message') bodies.push(preview.content.body);
        return null;
      };
      let renderer: ReturnType<typeof create> | undefined;
      try {
        mx.emit(ClientEvent.Event, withdrawn);
        expect(getSyncedEdit('$reply', mx)).toBe(withdrawn);
        await act(async () => {
          renderer = create(createElement(QueryClientProvider, { client }, createElement(Probe)));
        });
        await vi.waitFor(async () => {
          await act(() => Promise.resolve());
          expect(bodies.at(-1)).toBe(survivingBody ?? original.getOriginalContent().body);
        });
        expect(fetch).toHaveBeenCalledWith(ROOM_ID, '$reply', {
          abortSignal: expect.any(AbortSignal),
        });
        expect(fetch).toHaveBeenLastCalledWith(ROOM_ID, '$withdrawn', fetch.mock.calls[0]?.[2]);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(bodies).not.toContain('Withdrawn text');
      } finally {
        act(() => renderer?.unmount());
        client.clear();
        fetch.mockRestore();
        mx.emit(ClientEvent.DeleteRoom, ROOM_ID);
        stopEdits();
      }
    }
  );

  it('reads an edit from a detached target, then stops showing text when the target is redacted', async () => {
    const event = reply();
    const edit = encryptedEdit();
    await edit.attemptDecryption(decryptAs('Carrier back in service.'));
    event.makeReplaced(edit);
    expect(getPinPreview(room, event, ignored)).toMatchObject({
      kind: 'message',
      content: { body: 'Carrier back in service.' },
    });
    event.makeRedacted(
      new MatrixEvent({
        type: 'm.room.redaction',
        event_id: '$redaction',
        redacts: '$reply',
        room_id: ROOM_ID,
        sender: SENDER,
      }),
      room
    );
    expect(getPinPreview(room, event, ignored)).toEqual({ kind: 'deleted' });
  });
});
