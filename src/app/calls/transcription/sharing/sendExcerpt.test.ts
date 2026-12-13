import { EventStatus, MatrixEvent, SyncState } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLongTextPreview, MAX_EVENT_CONTENT_BYTES } from '../../../matrix/protocol/longText';
import { uploadLongTextSidecar } from '../../../matrix/send/longTextSidecarUpload';
import { createExcerptSender, validateShareTarget } from './sendExcerpt';
import type { ExcerptContent } from './formatExcerpt';
import { FIRST, ME, SOURCE, encryptRoom, makeClient, makeRoom, seedState } from './testFixtures';

vi.mock('../../../matrix/send/longTextSidecarUpload');
const upload = vi.mocked(uploadLongTextSidecar);
const content: ExcerptContent = {
  msgtype: 'm.text',
  body: 'Speech',
  format: 'org.matrix.custom.html',
  formatted_body: '<p>Speech</p>',
  'm.mentions': {},
};
const large = { ...content, body: 'A'.repeat(MAX_EVENT_CONTENT_BYTES) };
const file = { msgtype: 'm.file', body: 'Preview', url: 'mxc://example.org/sidecar' };

const setup = () => {
  const mx = makeClient();
  const source = makeRoom(mx, SOURCE, 'Source');
  const dest = makeRoom(mx, FIRST, 'Destination');
  const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$excerpt' });
  vi.spyOn(mx, 'makeTxnId').mockReturnValue('txn');
  return { mx, source, dest, send };
};
beforeEach(() => upload.mockReset());

describe('excerpt delivery', () => {
  it('sends the canonical content as a top-level text event, with no sidecar upload', async () => {
    const { mx, send } = setup();
    await expect(createExcerptSender(mx, SOURCE, FIRST, content)()).resolves.toBe('$excerpt');
    expect(send).toHaveBeenCalledExactlyOnceWith(FIRST, content, 'txn');
    expect(send.mock.calls[0]?.[1]).not.toHaveProperty('m.relates_to');
    expect(upload).not.toHaveBeenCalled();
  });

  it('uses the shared sidecar preview and sends only the sidecar event for oversized text', async () => {
    const { mx, source, dest, send } = setup();
    encryptRoom(source);
    encryptRoom(dest);
    upload.mockResolvedValue(file);
    await createExcerptSender(mx, SOURCE, FIRST, large)();
    expect(upload).toHaveBeenCalledExactlyOnceWith(mx, dest, large, buildLongTextPreview(large));
    expect(send).toHaveBeenCalledExactlyOnceWith(FIRST, file, 'txn');
  });

  it('blocks an encrypted source to a plaintext target before any network operation', async () => {
    const { mx, source, send } = setup();
    encryptRoom(source);
    await expect(createExcerptSender(mx, SOURCE, FIRST, large)()).rejects.toThrow(
      'only be shared to an encrypted room'
    );
    expect(upload).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('revalidates on upload completion and on retry rather than reusing authorization', async () => {
    const { mx, source, dest, send } = setup();
    const attempt = createExcerptSender(mx, SOURCE, FIRST, large);
    upload.mockImplementationOnce(async () => {
      encryptRoom(source);
      return file;
    });
    await expect(attempt()).rejects.toThrow('only be shared to an encrypted room');
    await expect(attempt()).rejects.toThrow('only be shared to an encrypted room');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    encryptRoom(dest);
    upload.mockResolvedValueOnce(file);
    await expect(attempt()).resolves.toBe('$excerpt');
  });

  it('rejects an upload prepared under an old destination encryption policy', async () => {
    const { mx, dest, send } = setup();
    upload.mockImplementationOnce(async () => {
      encryptRoom(dest);
      return file;
    });
    await expect(createExcerptSender(mx, SOURCE, FIRST, large)()).rejects.toThrow('have changed');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not reuse a prepared sidecar or transaction across an encryption change', async () => {
    const { mx, dest, send } = setup();
    upload.mockResolvedValue(file);
    send.mockRejectedValueOnce(new Error('Response lost'));
    const attempt = createExcerptSender(mx, SOURCE, FIRST, large);
    await expect(attempt()).rejects.toThrow('Response lost');
    encryptRoom(dest);
    await expect(attempt()).rejects.toThrow('have changed');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('fails closed if the client is stopped, a room is unavailable or no longer joined, or permissions change', () => {
    const { mx, source, dest } = setup();
    expect(() => validateShareTarget(mx, SOURCE, '!missing:example.org')).toThrow('have changed');
    vi.mocked(mx.getSyncState).mockReturnValueOnce(SyncState.Stopped);
    expect(() => validateShareTarget(mx, SOURCE, FIRST)).toThrow('have changed');
    source.updateMyMembership('leave');
    expect(() => validateShareTarget(mx, SOURCE, FIRST)).toThrow('have changed');
    source.updateMyMembership('join');
    dest.updateMyMembership('invite');
    expect(() => validateShareTarget(mx, SOURCE, FIRST)).toThrow('have changed');
    dest.updateMyMembership('join');
    seedState(dest, 'm.room.power_levels', { events_default: 50 });
    expect(() => validateShareTarget(mx, SOURCE, FIRST)).toThrow('have changed');
  });

  it.each([false, true])(
    'cleans up failed echoes and retries safely (already synced: %s)',
    async (synced) => {
      const { mx, dest, send } = setup();
      send.mockRestore();
      const error = new Error('Server accepted the event but the response was lost');
      const request = vi
        .spyOn(mx.http, 'authedRequest')
        .mockRejectedValueOnce(error)
        .mockResolvedValue({ event_id: '$accepted' });
      upload.mockResolvedValue(file);
      const attempt = createExcerptSender(mx, SOURCE, FIRST, large);
      await expect(attempt()).rejects.toBe(error);
      expect(dest.getEventForTxnId('txn')?.status).toBe(EventStatus.CANCELLED);
      expect(dest.getLiveTimeline().getEvents()).toEqual([]);

      const ack = () =>
        dest.addLiveEvents(
          [
            new MatrixEvent({
              type: 'm.room.message',
              room_id: FIRST,
              sender: ME,
              event_id: '$accepted',
              content: file,
              unsigned: { transaction_id: 'txn' },
            }),
          ],
          { addToState: false }
        );
      if (synced) await ack();
      await expect(attempt()).resolves.toBe('$accepted');
      if (!synced) await ack();
      expect(request).toHaveBeenCalledTimes(synced ? 1 : 2);
      for (const [, path, , payload] of request.mock.calls) {
        expect(path).toContain('/send/m.room.message/txn');
        expect(payload).toEqual(file);
      }
      expect(mx.makeTxnId).toHaveBeenCalledTimes(1);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(
        dest
          .getLiveTimeline()
          .getEvents()
          .map((event) => event.getId())
      ).toEqual(['$accepted']);
    }
  );
});
