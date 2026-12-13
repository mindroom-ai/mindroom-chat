import {
  EventType,
  MatrixEvent,
  MsgType,
  RelationType,
  type IContent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { installEventContentGuard } from '../../matrix/protocol/untrustedContent';
import { canEditMessageEvent, isEditableMediaContent } from './canEditMessageEvent';

beforeAll(installEventContentGuard);

const me = '@me:example.org';
const client = { getUserId: () => me } as MatrixClient;
const media = { msgtype: MsgType.Image, body: 'lake.jpg', url: 'mxc://example.org/lake' };
const message = (
  content: IContent = media,
  sender = me,
  type = EventType.RoomMessage,
  event_id = '$media'
) => new MatrixEvent({ content, sender, type, event_id });

describe('edit eligibility', () => {
  it.each([
    media,
    { msgtype: MsgType.File, file: { url: 'mxc://example.org/encrypted' } },
    { ...media, [SUBMISSION_CONTENT_KEY]: { id: 'sub-1', more: false } },
  ])('allows an own standalone attachment with an MXC source (%j)', (content) => {
    expect(canEditMessageEvent(client, message(content))).toBe(true);
  });

  it('does not offer a multipart attachment as a standalone edit', () => {
    const event = message({
      ...media,
      [SUBMISSION_CONTENT_KEY]: {
        id: 'sub-2',
        more: true,
        version: 2,
        index: 0,
        total: 2,
        role: 'attachment',
      },
    });
    expect(canEditMessageEvent(client, event)).toBe(false);
  });

  it.each([
    null,
    [media],
    { ...media, url: undefined },
    { ...media, url: 'https://example.org/lake' },
    { ...media, url: undefined, file: { url: 'blob:private' } },
    { ...media, msgtype: MsgType.Video },
    { ...media, msgtype: MsgType.File, 'io.mindroom.long_text': {} },
    { ...media, msgtype: MsgType.File, 'io.mindroom.paste_attachment': false },
  ])('rejects unsupported media content (%j)', (content) => {
    expect(isEditableMediaContent(content)).toBe(false);
  });

  it('allows media inside a thread and leaves ID confirmation to the caller', () => {
    expect(
      canEditMessageEvent(
        client,
        message(
          {
            ...media,
            'm.relates_to': { rel_type: RelationType.Thread, event_id: '$thread' },
          },
          me,
          EventType.RoomMessage,
          '~pending'
        )
      )
    ).toBe(true);
  });

  it('allows a media reply in the room timeline without a relation type', () => {
    const content = { ...media, 'm.relates_to': { 'm.in_reply_to': { event_id: '$reply' } } };
    expect(canEditMessageEvent(client, message(content))).toBe(true);
  });

  it.each([
    [{ rel_type: RelationType.Reference, event_id: '$reference' }],
    [{ rel_type: RelationType.Replace, event_id: '$media' }],
    [{ rel_type: RelationType.Annotation, event_id: '$media', key: '👍' }],
    [{ rel_type: 'custom.relation', event_id: '$media' }],
  ])('rejects unsupported relation types (%j)', (relation) => {
    const content = { ...media, 'm.relates_to': relation };
    expect(canEditMessageEvent(client, message(content))).toBe(false);
  });

  it('rejects a replacement relation that only exists in the encrypted wire content', async () => {
    const event = message(
      {
        ciphertext: 'opaque',
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$root' },
      },
      me,
      EventType.RoomMessageEncrypted
    );
    await event.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: { type: EventType.RoomMessage, content: media } }),
    } as never);
    expect(event.getOriginalContent()).toEqual(media);
    expect(event.getWireContent()['m.relates_to']).toEqual({
      rel_type: RelationType.Replace,
      event_id: '$root',
    });
    expect(canEditMessageEvent(client, event)).toBe(false);
  });

  it.each([[{ rel_type: null }], [null], [[]], ['m.thread']])(
    'rejects malformed relations (%j)',
    (relation) => {
      const event = message();
      // Exercise the eligibility check before the content guard can strip the malformed relation.
      vi.spyOn(event, 'getOriginalContent').mockReturnValue({ ...media, 'm.relates_to': relation });
      expect(canEditMessageEvent(client, event)).toBe(false);
    }
  );

  it('rejects other senders, redactions and unreadable targets', () => {
    expect(canEditMessageEvent(client, message(media, '@other:example.org'))).toBe(false);
    expect(canEditMessageEvent(client, message(media, me, EventType.RoomMessageEncrypted))).toBe(
      false
    );
    const failed = message();
    vi.spyOn(failed, 'isDecryptionFailure').mockReturnValue(true);
    expect(canEditMessageEvent(client, failed)).toBe(false);
    const redacted = message();
    redacted.makeRedacted(
      new MatrixEvent({ type: EventType.RoomRedaction, event_id: '$redaction' }),
      {
        getUnfilteredTimelineSet: () => undefined,
      } as unknown as Room
    );
    expect(canEditMessageEvent(client, redacted)).toBe(false);
  });

  it('checks the latest SDK replacement content and refuses unreadable replacements', () => {
    const target = message();
    const latest = new MatrixEvent({
      event_id: '$edit',
      sender: me,
      type: EventType.RoomMessage,
      content: { 'm.new_content': { ...media, msgtype: MsgType.File } },
    });
    const replacing = vi.spyOn(target, 'replacingEvent').mockReturnValue(latest);
    expect(canEditMessageEvent(client, target)).toBe(true);
    latest.getContent()['m.new_content'].url = 'https://example.org/file';
    expect(canEditMessageEvent(client, target)).toBe(false);
    latest.getContent()['m.new_content'].url = media.url;
    vi.spyOn(latest, 'isDecryptionFailure').mockReturnValue(true);
    expect(canEditMessageEvent(client, target)).toBe(false);
    replacing.mockReturnValue(message(media, me, EventType.RoomMessageEncrypted, '$encrypted'));
    expect(canEditMessageEvent(client, target)).toBe(false);
  });

  it('rejects an applied replacement the content guard hides after decryption fails', async () => {
    const target = message();
    const edit = message(
      {
        algorithm: 'm.megolm.v1.aes-sha2',
        ciphertext: 'opaque',
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$media' },
      },
      me,
      EventType.RoomMessageEncrypted,
      '$encrypted-edit'
    );
    target.makeReplaced(edit);
    await edit.attemptDecryption({
      decryptEvent: () =>
        Promise.reject(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'withheld')
        ),
    } as never);
    expect(edit.isDecryptionFailure()).toBe(true);
    expect(target.replacingEvent()).toBeNull();
    expect(target.getContent()).toEqual(media);
    expect(canEditMessageEvent(client, target)).toBe(false);
  });

  it.each([
    { msgtype: MsgType.Text, body: 'Text' },
    { msgtype: MsgType.File, 'io.mindroom.long_text': {} },
    {
      msgtype: MsgType.Text,
      body: 'Caption',
      [SUBMISSION_CONTENT_KEY]: {
        id: 'sub-2',
        more: false,
        version: 2,
        index: 1,
        total: 2,
        role: 'caption',
      },
    },
  ])('defers to text/long-text editing before checking media rules (%j)', (content) => {
    expect(canEditMessageEvent(client, message(content))).toBe(true);
  });
});
