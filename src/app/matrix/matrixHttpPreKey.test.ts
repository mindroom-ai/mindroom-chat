import * as rust from '@matrix-org/matrix-sdk-crypto-wasm';
import { expect, it } from 'vitest';
import { P4_RESPONSE } from './matrixHttp.testFixtures';
import { encodeBase64, envelopeBytes } from './matrixHttpEncoding';
import { HTTP_RESPONSE_TYPE } from './matrixHttpProtocol';

it('P8: a 40960-byte payload fits below 60000 bytes in actual first-session Olm ciphertext', async () => {
  await rust.initAsync();
  const user = '@alice:example.org';
  const sender = await rust.OlmMachine.initialize(
    new rust.UserId('@mindroom_code:example.org'),
    new rust.DeviceId('AGENT')
  );
  const recipient = await rust.OlmMachine.initialize(
    new rust.UserId(user),
    new rust.DeviceId('VIEWER')
  );
  try {
    const device = () => new rust.DeviceId('VIEWER');
    const id = () => new rust.UserId(user);
    const upload = (await recipient.outgoingRequests()).find(
      (req) => req.type === rust.RequestType.KeysUpload
    ) as rust.KeysUploadRequest;
    const keys = JSON.parse(upload.body);
    await sender.updateTrackedUsers([id()]);
    const query = sender.queryKeysForUsers([id()]);
    await sender.markRequestAsSent(
      query.id,
      query.type,
      JSON.stringify({
        device_keys: { [user]: { VIEWER: keys.device_keys } },
        failures: {},
      })
    );
    const claim = await sender.getMissingSessions([id()]);
    const [key] = Object.entries(keys.one_time_keys);
    await sender.markRequestAsSent(
      claim!.id,
      claim!.type,
      JSON.stringify({
        one_time_keys: { [user]: { VIEWER: { [String(key![0])]: key![1] } } },
        failures: {},
      })
    );
    const payload = {
      ...P4_RESPONSE,
      body_b64: encodeBase64(new Uint8Array(24576)),
      headers: { 'content-type': 'a'.repeat(4096), 'content-disposition': '' },
    };
    payload.headers['content-disposition'] = 'b'.repeat(40960 - envelopeBytes(payload));
    expect(envelopeBytes(payload)).toBe(40960);
    const remote = (await sender.getDevice(id(), device()))!;
    try {
      const ciphertext = JSON.parse(await remote.encryptToDeviceEvent(HTTP_RESPONSE_TYPE, payload));
      expect(Object.values(ciphertext.ciphertext)[0]).toMatchObject({ type: 0 });
      expect(envelopeBytes({ type: 'm.room.encrypted', content: ciphertext })).toBeLessThan(60_000);
    } finally {
      remote.free();
    }
  } finally {
    sender.close();
    recipient.close();
  }
});
