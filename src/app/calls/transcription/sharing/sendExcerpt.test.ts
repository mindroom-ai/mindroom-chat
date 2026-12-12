import { EventStatus, MatrixEvent, SyncState } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLongTextPreview, MAX_EVENT_CONTENT_BYTES } from '../../../matrix/protocol/longText';
import { uploadLongTextSidecar } from '../../../matrix/send/longTextSidecarUpload';
import { sendTranscriptExcerpt, validateShareTarget } from './sendExcerpt';
import type { ExcerptContent } from './formatExcerpt';
import { FIRST, SOURCE, encryptRoom, makeClient, makeRoom, seedState } from './testFixtures';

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
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, content)).resolves.toBe('$excerpt');
    expect(send).toHaveBeenCalledExactlyOnceWith(FIRST, content, 'txn');
    expect(send.mock.calls[0]?.[1]).not.toHaveProperty('m.relates_to');
    expect(upload).not.toHaveBeenCalled();
  });

  it('uses the shared sidecar preview and sends only the sidecar event for oversized text', async () => {
    const { mx, source, dest, send } = setup();
    encryptRoom(source);
    encryptRoom(dest);
    upload.mockResolvedValue(file);
    await sendTranscriptExcerpt(mx, SOURCE, FIRST, large);
    expect(upload).toHaveBeenCalledExactlyOnceWith(mx, dest, large, buildLongTextPreview(large));
    expect(send).toHaveBeenCalledExactlyOnceWith(FIRST, file, 'txn');
  });

  it('blocks an encrypted source to a plaintext target before any network operation', async () => {
    const { mx, source, send } = setup();
    encryptRoom(source);
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, large)).rejects.toThrow(
      'only be shared to an encrypted room'
    );
    expect(upload).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('revalidates on upload completion and on retry rather than reusing authorization', async () => {
    const { mx, source, dest, send } = setup();
    upload.mockImplementationOnce(async () => {
      encryptRoom(source);
      return file;
    });
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, large)).rejects.toThrow(
      'only be shared to an encrypted room'
    );
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, large)).rejects.toThrow(
      'only be shared to an encrypted room'
    );
    expect(upload).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    encryptRoom(dest);
    upload.mockResolvedValueOnce(file);
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, large)).resolves.toBe('$excerpt');
  });

  it('rejects an upload prepared under an old destination encryption policy', async () => {
    const { mx, dest, send } = setup();
    upload.mockImplementationOnce(async () => {
      encryptRoom(dest);
      return file;
    });
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, large)).rejects.toThrow('have changed');
    expect(send).not.toHaveBeenCalled();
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

  it('cancels a failed local echo and rethrows the original failure', async () => {
    const { mx, dest, send } = setup();
    const error = new Error('Send failed');
    send.mockRejectedValueOnce(error);
    const echo = new MatrixEvent();
    echo.setStatus(EventStatus.NOT_SENT);
    const getEcho = vi.spyOn(dest, 'getEventForTxnId').mockReturnValue(echo);
    const cancel = vi.spyOn(mx, 'cancelPendingEvent').mockImplementation(() => undefined);
    await expect(sendTranscriptExcerpt(mx, SOURCE, FIRST, content)).rejects.toBe(error);
    expect(getEcho).toHaveBeenCalledExactlyOnceWith('txn');
    expect(cancel).toHaveBeenCalledExactlyOnceWith(echo);
  });
});
