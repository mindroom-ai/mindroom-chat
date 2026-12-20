import { describe, expect, it, vi } from 'vitest';
import { HTTPError, type MatrixClient } from 'matrix-js-sdk';
import { createKeyMaterialFromBuffer } from 'livekit-client';
import {
  cameraStartRetryDelay,
  deriveIosScreenKey,
  MatrixRtcKeyProvider,
  parseScreenReply,
  type ScreenConsent,
  sendCallKey,
  sendScreenConsent,
  type CallKeyDelivery,
} from './callKeyProvider';

import visualV2 from './__fixtures__/matrixRtcVisualShareV2.json';

it('keeps the native Start timer bounded for invalid or oversized retry hints', () => {
  const unavailable = (hint: string) =>
    new HTTPError('Busy', 503, new Headers({ 'Retry-After': hint }));
  expect(cameraStartRetryDelay(unavailable('Invalid Date'), 2000)).toBe(2000);
  expect(cameraStartRetryDelay(unavailable('3000000'), 2000)).toBe(2_147_483_647);
});

const agent = { userId: '@agent:test', deviceId: 'AGENTDEVICE' };

const delivery: CallKeyDelivery = {
  roomId: '!call:test',
  key: new Uint8Array([1, 2, 3]),
  keyIndex: 4,
  memberId: '@me:test:MYDEVICE',
  to: agent,
};

/** What `encryptToDeviceMessages` returns when the crypto knows the device, or does not. */
const batchFor = (known: boolean) => ({
  eventType: 'm.room.encrypted',
  batch: known ? [{ ...agent, payload: { ciphertext: 'olm' } }] : [],
});

/** A client whose crypto knows the agent's device on the given encryption attempts. */
const clientKnowing = (...known: boolean[]) => {
  const encryptToDeviceMessages = vi.fn(async () => batchFor(known.shift() ?? false));
  const getUserDeviceInfo = vi.fn(async () => new Map());
  const sendToDevice = vi.fn(async () => ({}));
  const mx = {
    getCrypto: () => ({ encryptToDeviceMessages, getUserDeviceInfo }),
    getDeviceId: () => 'MYDEVICE',
    sendToDevice,
  } as unknown as MatrixClient;
  return { mx, encryptToDeviceMessages, getUserDeviceInfo, sendToDevice };
};

const sentContent = new Map([[agent.userId, new Map([[agent.deviceId, { ciphertext: 'olm' }]])]]);

describe('sendCallKey', () => {
  it('sends the key encrypted for the device straight to the server', async () => {
    const { mx, encryptToDeviceMessages, getUserDeviceInfo, sendToDevice } = clientKnowing(true);

    await sendCallKey(mx, delivery);

    expect(encryptToDeviceMessages).toHaveBeenCalledWith(
      'io.element.call.encryption_keys',
      [agent],
      // What the SDK's first send carries (ToDeviceKeyTransport.sendKey): the fields a peer reads now,
      // and `keys` and `member.id`, which one that reads the older format takes.
      {
        room_id: '!call:test',
        member_id: '@me:test:MYDEVICE',
        media_key: { index: 4, key: 'AQID' },
        keys: { index: 4, key: 'AQID' },
        member: { claimed_device_id: 'MYDEVICE', id: '@me:test:MYDEVICE' },
      }
    );
    expect(getUserDeviceInfo).not.toHaveBeenCalled();
    expect(sendToDevice).toHaveBeenCalledWith('m.room.encrypted', sentContent);
  });

  it('fetches the device list of a device the crypto does not know, then sends', async () => {
    const { mx, getUserDeviceInfo, sendToDevice } = clientKnowing(false, true);

    await sendCallKey(mx, delivery);

    expect(getUserDeviceInfo).toHaveBeenCalledWith([agent.userId], true);
    expect(sendToDevice).toHaveBeenCalledWith('m.room.encrypted', sentContent);
  });

  it('rejects, instead of sending nothing, when the device stays unknown', async () => {
    const { mx, sendToDevice } = clientKnowing(false, false);

    await expect(sendCallKey(mx, delivery)).rejects.toThrow('AGENTDEVICE');
    expect(sendToDevice).not.toHaveBeenCalled();
  });

  it('sends nothing when the batch holds only another device of the user', async () => {
    const { mx, encryptToDeviceMessages, getUserDeviceInfo, sendToDevice } = clientKnowing();
    encryptToDeviceMessages.mockResolvedValue({
      eventType: 'm.room.encrypted',
      batch: [{ userId: agent.userId, deviceId: 'OTHERDEVICE', payload: { ciphertext: 'olm' } }],
    });

    await expect(sendCallKey(mx, delivery)).rejects.toThrow('AGENTDEVICE');
    expect(getUserDeviceInfo).toHaveBeenCalledTimes(1);
    expect(sendToDevice).not.toHaveBeenCalled();
  });

  it('never sends the grant-scoped speech key if authorization ends during encryption', async () => {
    const { mx, encryptToDeviceMessages, sendToDevice } = clientKnowing(true);
    let completeEncryption!: (batch: ReturnType<typeof batchFor>) => void;
    encryptToDeviceMessages.mockReturnValueOnce(
      new Promise((resolve) => {
        completeEncryption = resolve;
      })
    );
    let current = true;
    const sending = sendCallKey(mx, delivery, () => current);
    current = false;
    completeEncryption(batchFor(true));
    await expect(sending).rejects.toThrow('Call ended');
    expect(sendToDevice).not.toHaveBeenCalled();
  });

  it('rejects when the server refuses the send', async () => {
    const { mx, sendToDevice } = clientKnowing(true);
    sendToDevice.mockRejectedValueOnce(new Error('M_LIMIT_EXCEEDED'));

    await expect(sendCallKey(mx, delivery)).rejects.toThrow('M_LIMIT_EXCEEDED');
  });

  it('uses an explicit claimedDeviceId for synthetic companion screen keys', async () => {
    const { mx, encryptToDeviceMessages } = clientKnowing(true);

    await sendCallKey(mx, {
      ...delivery,
      memberId: '@alice:example.com:IPHONE-screen',
      claimedDeviceId: 'IPHONE-screen',
    });

    expect(encryptToDeviceMessages).toHaveBeenCalledWith(
      'io.element.call.encryption_keys',
      [agent],
      expect.objectContaining({
        member_id: '@alice:example.com:IPHONE-screen',
        member: { claimed_device_id: 'IPHONE-screen', id: '@alice:example.com:IPHONE-screen' },
      })
    );
  });
});

describe('MatrixRtcKeyProvider', () => {
  it('derives key material from only a Buffer view slice, not its backing pool allocation', async () => {
    const provider = new MatrixRtcKeyProvider();
    const pool = new Uint8Array(64).fill(0xaa);
    const expected = Array.from({ length: 32 }, (_, i) => i + 1);
    pool.set(expected, 8);
    // Node Buffer overrides Uint8Array.prototype.slice to return a view on the same backing buffer.
    const bufferView = Buffer.from(pool.buffer, 8, 32);
    expect(bufferView.buffer.byteLength).toBe(64);
    expect(bufferView.byteOffset).toBe(8);
    expect(bufferView.byteLength).toBe(32);

    const importKeySpy = vi.spyOn(crypto.subtle, 'importKey');
    try {
      await provider.setParticipantKey(bufferView, 2, '@alice:test:DEV');
      expect(importKeySpy).toHaveBeenCalledTimes(1);
      const raw = importKeySpy.mock.calls[0]?.[1];
      expect(raw).toBeInstanceOf(ArrayBuffer);
      if (!(raw instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
      expect(Array.from(new Uint8Array(raw))).toEqual(expected);

      const [stored] = provider.getKeys();
      expect(stored).toBeDefined();
      if (!stored) throw new Error('expected stored key');
      expect(stored.participantIdentity).toBe('@alice:test:DEV');
      expect(stored.keyIndex).toBe(2);
      const standalone = await createKeyMaterialFromBuffer(new Uint8Array(expected).buffer);
      const params: HkdfParams = {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(16),
        info: new Uint8Array([1, 2, 3]),
      };
      const [fromView, fromStandalone] = await Promise.all([
        crypto.subtle.deriveBits(params, stored.key, 256),
        crypto.subtle.deriveBits(params, standalone, 256),
      ]);
      expect(new Uint8Array(fromView)).toEqual(new Uint8Array(fromStandalone));
    } finally {
      importKeySpy.mockRestore();
    }
  });
});

describe.each(Object.entries(visualV2.cases))('shared visual consent: %s', (_name, wire) => {
  const consent: ScreenConsent = {
    to: { userId: visualV2.agent_user_id, deviceId: wire.ready.device_id },
    roomId: wire.start.room_id,
    deviceId: wire.start.device_id,
    shareId: wire.start.share_id,
    trackSid: wire.start.track_sid,
    mediaE2EE: !('media_e2ee' in wire.start),
    active: true,
    mode: 'openai_live_video',
    ...('source' in wire.start && { source: 'camera' }),
  };

  it('matches the exact Start and Stop fields with verified device delivery', async () => {
    const { mx, encryptToDeviceMessages } = clientKnowing();
    encryptToDeviceMessages.mockResolvedValue({
      eventType: 'm.room.encrypted',
      batch: [{ ...consent.to, payload: { ciphertext: 'olm' } }],
    });
    await sendScreenConsent(mx, consent);
    await sendScreenConsent(mx, { ...consent, active: false });
    expect(encryptToDeviceMessages.mock.calls).toEqual([
      [visualV2.event_types.start, [consent.to], wire.start],
      [visualV2.event_types.stop, [consent.to], wire.stop],
    ]);
  });

  it('accepts only the bound, canonical Ready/ACK tuple', () => {
    expect(parseScreenReply(wire.ready, consent, true)).toBe(true);
    expect(parseScreenReply(wire.ack, consent, false)).toBe(true);
    expect(parseScreenReply(wire.nack, consent, false)).toBe(false);
    expect(parseScreenReply(wire.nack, consent, true)).toBeUndefined();
    const { source: _source, ...withoutSource } = { ...wire.ready, source: undefined };
    if (consent.source) expect(parseScreenReply(withoutSource, consent, true)).toBeUndefined();
    for (const fields of [
      { source: 'screen' },
      { source: 'display' },
      { source: null },
      { media_e2ee: false },
      { track_sid: 'TR_other' },
      { room_id: '!other:example.org' },
    ])
      expect(parseScreenReply({ ...wire.ready, ...fields }, consent, true)).toBeUndefined();
  });
});

describe('screen consent', () => {
  const consent = {
    roomId: '!call:test',
    deviceId: 'MYDEVICE',
    shareId: visualV2.cases.screen_encrypted.start.share_id,
    mediaE2EE: true,
    trackSid: 'TR_sid',
    active: true,
    to: agent,
  };
  describe.each([
    { event: 'io.mindroom.screen_share.v1', mode: undefined, versionFields: { v: 1 } },
    {
      event: 'io.mindroom.screen_share.v2',
      mode: 'openai_live_video',
      versionFields: { v: 2, mode: 'openai_live_video' },
    },
  ] as const)('$event', ({ event, mode, versionFields }) => {
    it.each([true, false])(
      'sends exact Start and Stop over Olm (media E2EE: %s)',
      async (mediaE2EE) => {
        const { mx, encryptToDeviceMessages, sendToDevice } = clientKnowing(true, true);
        const request = { ...consent, mediaE2EE, ...(mode ? { mode } : {}) };
        await sendScreenConsent(mx, { ...request, active: true });
        await sendScreenConsent(mx, { ...request, active: false });

        const fields = {
          ...versionFields,
          room_id: '!call:test',
          device_id: 'MYDEVICE',
          share_id: consent.shareId,
          track_sid: 'TR_sid',
          ...(mediaE2EE ? {} : { media_e2ee: false }),
        };
        expect(encryptToDeviceMessages.mock.calls).toEqual([
          [event, [agent], { ...fields, active: true }],
          [event, [agent], { ...fields, active: false }],
        ]);
        expect(sendToDevice.mock.calls).toEqual([
          ['m.room.encrypted', sentContent],
          ['m.room.encrypted', sentContent],
        ]);
      }
    );
  });

  it.each(['ios_app', 'ios_screen'] as const)(
    'sends a parent index only on encrypted %s Start',
    async (source) => {
      const { mx, encryptToDeviceMessages } = clientKnowing(true, true, true, true);
      const ios = { ...consent, source, mode: 'openai_live_video' as const };
      for (const [active, mediaE2EE] of [
        [true, true],
        [false, true],
        [true, false],
        [false, false],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop -- verify each envelope before sending the next
        await sendScreenConsent(mx, { ...ios, active, mediaE2EE, parentKeyIndex: 255 });
        expect(encryptToDeviceMessages).toHaveBeenLastCalledWith(
          'io.mindroom.screen_share.v2',
          [agent],
          {
            v: 2,
            mode: ios.mode,
            source,
            room_id: ios.roomId,
            device_id: ios.deviceId,
            share_id: ios.shareId,
            track_sid: ios.trackSid,
            active,
            ...(active && mediaE2EE && { parent_key_index: 255 }),
            ...(!mediaE2EE && { media_e2ee: false }),
          }
        );
      }
      await expect(
        sendScreenConsent(mx, { ...ios, active: true, mediaE2EE: true, parentKeyIndex: 1.25 })
      ).rejects.toThrow();
      expect(encryptToDeviceMessages).toHaveBeenCalledTimes(4);
    }
  );

  it('matches the reviewed HKDF inputs with generated parent material', async () => {
    const raw = Uint8Array.from({ length: 32 }, (_, i) => i);
    const share = '94bf7b48-db00-484f-8a87-aba2dfb928bf';
    const expected = '8RhCcETeCPSs+Vi7oBQAMws3E1WlBsc98k+GF4wfoO0=';
    await expect(deriveIosScreenKey(raw, share)).resolves.toBe(expected);
    await expect(deriveIosScreenKey(raw, 'd6a1ee66-cafe-44a3-8bc3-66458c6cc285')).resolves.not.toBe(
      expected
    );
  });

  const cameraConsent = { ...consent, mode: 'openai_live_video', source: 'camera' } as const;

  it('cancels a stalled authenticated send without changing the Olm recipient or wire format', async () => {
    const { mx, sendToDevice } = clientKnowing(true);
    const authedRequest = vi.fn(() => new Promise(() => undefined));
    Object.assign(mx, { http: { authedRequest }, makeTxnId: () => 'txn/one' });
    const controller = new AbortController();
    const { signal } = controller;
    const sending = sendScreenConsent(mx, cameraConsent, undefined, signal);
    await vi.waitFor(() => expect(authedRequest).toHaveBeenCalledOnce());
    expect(authedRequest).toHaveBeenCalledWith(
      'PUT',
      '/sendToDevice/m.room.encrypted/txn%2Fone',
      undefined,
      { messages: { [agent.userId]: { [agent.deviceId]: { ciphertext: 'olm' } } } },
      { abortSignal: signal }
    );
    const cancelled = expect(sending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await cancelled;
    expect(sendToDevice).not.toHaveBeenCalled();
  });

  it('does not dispatch consent when Olm completes after cancellation', async () => {
    const { mx, encryptToDeviceMessages, sendToDevice } = clientKnowing(true);
    const controller = new AbortController();
    let finish!: (batch: ReturnType<typeof batchFor>) => void;
    encryptToDeviceMessages.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const authedRequest = vi.fn();
    Object.assign(mx, { http: { authedRequest }, makeTxnId: () => 'txn' });
    const sending = sendScreenConsent(mx, cameraConsent, undefined, controller.signal);
    controller.abort();
    await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
    finish(batchFor(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(authedRequest).not.toHaveBeenCalled();
    expect(sendToDevice).not.toHaveBeenCalled();
  });

  it('rechecks permission after key discovery and rejects plaintext transport', async () => {
    const { mx, encryptToDeviceMessages, getUserDeviceInfo, sendToDevice } = clientKnowing(
      false,
      true
    );
    let current = true;
    getUserDeviceInfo.mockImplementationOnce(async () => {
      current = false;
      return new Map();
    });
    await expect(sendScreenConsent(mx, consent, () => current)).rejects.toThrow('Call ended');
    expect(getUserDeviceInfo).toHaveBeenCalledOnce();
    expect(encryptToDeviceMessages).toHaveBeenCalledOnce();
    encryptToDeviceMessages.mockResolvedValueOnce({ ...batchFor(true), eventType: 'plain' });
    await expect(sendScreenConsent(mx, consent)).rejects.toThrow();
    expect(sendToDevice).not.toHaveBeenCalled();
  });
});
