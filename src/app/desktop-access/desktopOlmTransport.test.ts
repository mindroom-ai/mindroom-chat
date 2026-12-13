import {
  ClientEvent,
  ConnectionError,
  MatrixError,
  type MatrixClient,
  type ReceivedToDeviceMessage,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { isValidAgentNameForUserId } from './desktopAccessHelpers';
import {
  DESKTOP_COMPUTERS_REQUEST_EVENT,
  DESKTOP_COMPUTERS_RESULT_EVENT,
  DESKTOP_DISCONNECT_CONFIRMED_EVENT,
  DESKTOP_DISCONNECT_REQUEST_EVENT,
  DESKTOP_PAIRING_CONFIRMED_EVENT,
  DESKTOP_PAIRING_CONFIRM_EVENT,
  DESKTOP_SETUP_OFFER_EVENT,
  DESKTOP_SETUP_REQUEST_EVENT,
  parseDesktopPairingConfirm,
  type DesktopPairedComputer,
} from './desktopPairingProtocol';
import {
  agentComputerCapability,
  agentSupportsMultipleComputers,
  confirmAgentPairing,
  disconnectAgentComputer,
  disconnectAgentPairing,
  listAgentPairedComputers,
  renameAgentComputer,
  requestAgentSetupOffer,
  sendEncryptedToSingleDevice,
} from './desktopOlmTransport';

type MockDevice = {
  userId: string;
  deviceId: string;
  curveKey: string;
  ed25519: string;
  signedByOwner: boolean;
};

type SentPacket = {
  eventType: string;
  targetUserId: string;
  targetDeviceId: string;
  payload: Record<string, unknown>;
};

const createMockMatrix = (devices: MockDevice[]) => {
  const listeners = new Map<string, Set<(payload: ReceivedToDeviceMessage) => void>>();
  const sent: SentPacket[] = [];
  let encryptEventType = 'm.room.encrypted';

  const onSentHandlers: Array<(packet: SentPacket) => void> = [];

  const crypto = {
    getUserDeviceInfo: vi.fn(async (users: string[]) => {
      const result = new Map<string, Map<string, unknown>>();
      for (const userId of users) {
        const map = new Map<string, unknown>();
        for (const d of devices.filter((entry) => entry.userId === userId)) {
          map.set(d.deviceId, {
            getIdentityKey: () => d.curveKey,
            getFingerprint: () => d.ed25519,
          });
        }
        result.set(userId, map);
      }
      return result;
    }),
    getDeviceVerificationStatus: vi.fn(async (userId: string, deviceId: string) => {
      const found = devices.find((d) => d.userId === userId && d.deviceId === deviceId);
      return found ? { signedByOwner: found.signedByOwner } : null;
    }),
    encryptToDeviceMessages: vi.fn(
      async (
        eventType: string,
        targets: Array<{ userId: string; deviceId: string }>,
        content: Record<string, unknown>
      ) => ({
        eventType: encryptEventType,
        batch: targets.map((t) => ({
          userId: t.userId,
          deviceId: t.deviceId,
          payload: { __innerType: eventType, __innerContent: content },
        })),
      })
    ),
  };

  const mx = {
    getUserId: () => '@bas:mindroom.chat',
    getDeviceId: () => 'CHAT_DEV',
    getCrypto: () => crypto,
    on: vi.fn((event: string, listener: (payload: ReceivedToDeviceMessage) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    }),
    removeListener: vi.fn((event: string, listener: (payload: ReceivedToDeviceMessage) => void) => {
      listeners.get(event)?.delete(listener);
    }),
    makeTxnId: vi.fn(() => 'test-transaction'),
    queueToDevice: vi.fn(),
    sendToDevice: vi.fn(
      async (
        _eventType: string,
        messages: Map<
          string,
          Map<string, { __innerType: string; __innerContent: Record<string, unknown> }>
        >
      ) => {
        for (const [userId, devices] of messages) {
          for (const [deviceId, payload] of devices) {
            const packet: SentPacket = {
              eventType: payload.__innerType,
              targetUserId: userId,
              targetDeviceId: deviceId,
              payload: payload.__innerContent,
            };
            sent.push(packet);
            onSentHandlers.forEach((fn) => fn(packet));
          }
        }
        return {};
      }
    ),
  } as unknown as MatrixClient;

  const emitToDevice = (payload: ReceivedToDeviceMessage) => {
    for (const listener of [...(listeners.get(ClientEvent.ReceivedToDeviceMessage) ?? [])]) {
      listener(payload);
    }
  };

  const onSent = (fn: (packet: SentPacket) => void) => {
    onSentHandlers.push(fn);
  };

  return {
    mx,
    crypto,
    sent,
    emitToDevice,
    onSent,
    listenerCount: () => listeners.get(ClientEvent.ReceivedToDeviceMessage)?.size ?? 0,
    setEncryptEventType: (t: string) => {
      encryptEventType = t;
    },
  };
};

const AGENT_USER = '@mindroom_general:mindroom.chat';
const AGENT_DEVICE: MockDevice = {
  userId: AGENT_USER,
  deviceId: 'AGENT_DEV_1',
  curveKey: 'curve-agent-1',
  ed25519: 'ed25519-agent-1',
  signedByOwner: true,
};
const UNSIGNED_AGENT_DEVICE: MockDevice = {
  userId: AGENT_USER,
  deviceId: 'AGENT_UNSIGNED',
  curveKey: 'curve-unsigned',
  ed25519: 'ed25519-unsigned',
  signedByOwner: false,
};
const OTHER_USER_DEVICE: MockDevice = {
  userId: '@attacker:evil.example',
  deviceId: 'EVIL_DEV',
  curveKey: 'curve-evil',
  ed25519: 'ed25519-evil',
  signedByOwner: true,
};

describe('desktopOlmTransport', () => {
  it('learns legacy support from an older offer and never downgrades known multi support', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    let multi = false;
    env.onSent(({ eventType, payload }) => {
      if (eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: {
            v: 1,
            nonce: payload.nonce,
            agent_name: 'general',
            eligible: true,
            homeserver: 'https://mindroom.chat',
            user_id: '@bas:mindroom.chat',
            code: 'offer-token',
            ...(multi ? { multi_computer: true } : {}),
          },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: AGENT_DEVICE.deviceId,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    });
    const offer = () => requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {}, undefined, 500);

    expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('unknown');
    await offer();
    expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('legacy');
    multi = true;
    await offer();
    expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('multi');
    multi = false;
    await offer();
    expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('multi');
  });

  it('requests setup offer over Olm and resolves verified controller identity', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    env.onSent((packet) => {
      if (packet.eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
      const nonce = packet.payload.nonce as string;
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: {
            v: 1,
            nonce,
            agent_name: 'general',
            eligible: true,
            homeserver: 'https://mindroom.chat',
            user_id: '@bas:mindroom.chat',
            code: 'offer-token-1',
            cloudflare_access: false,
            multi_computer: true,
          },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: AGENT_DEVICE.deviceId,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    });

    const result = await requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {});

    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]?.eventType).toBe(DESKTOP_SETUP_REQUEST_EVENT);
    expect(env.sent[0]?.payload).toMatchObject({ v: 1, agent_name: 'general' });
    expect(result).toEqual({
      offer: {
        v: 1,
        nonce: env.sent[0]?.payload.nonce,
        agent_name: 'general',
        eligible: true,
        homeserver: 'https://mindroom.chat',
        user_id: '@bas:mindroom.chat',
        code: 'offer-token-1',
        cloudflare_access: false,
        multi_computer: true,
        error: null,
      },
      controller: {
        user_id: AGENT_USER,
        device_id: AGENT_DEVICE.deviceId,
        ed25519: AGENT_DEVICE.ed25519,
      },
    });
    expect(agentSupportsMultipleComputers(env.mx, AGENT_USER)).toBe(true);
    expect(env.listenerCount()).toBe(0);
  });

  it('ignores unencrypted, spoofed-sender, wrong-nonce, unknown-key, and unsigned setup offers', async () => {
    const env = createMockMatrix([AGENT_DEVICE, UNSIGNED_AGENT_DEVICE, OTHER_USER_DEVICE]);
    env.onSent((packet) => {
      if (packet.eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
      const nonce = packet.payload.nonce as string;
      const fakeOffer = (code: string, offerNonce = nonce) => ({
        v: 1,
        nonce: offerNonce,
        agent_name: 'general',
        eligible: true,
        homeserver: 'https://mindroom.chat',
        user_id: '@bas:mindroom.chat',
        code,
        cloudflare_access: false,
      });

      // 1. Unencrypted
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-1'),
        },
        encryptionInfo: null,
      });
      // 2. Spoofed encryptionInfo.sender
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-2'),
        },
        encryptionInfo: {
          sender: OTHER_USER_DEVICE.userId,
          senderCurve25519KeyBase64: OTHER_USER_DEVICE.curveKey,
          senderVerified: false,
        },
      });
      // 3. Mismatched nonce
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-3', '00000000000000000000000000000000'),
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
      // 4. Unsigned agent device
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-4'),
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderCurve25519KeyBase64: UNSIGNED_AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
      // 5. Unknown curve key
      env.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: fakeOffer('bad-5'),
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderCurve25519KeyBase64: 'curve-unknown',
          senderVerified: false,
        },
      });
      // 6. Genuine reply arrives after all spoofed attempts
      setTimeout(() => {
        env.emitToDevice({
          message: {
            type: DESKTOP_SETUP_OFFER_EVENT,
            sender: AGENT_USER,
            content: fakeOffer('good-code'),
          },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: AGENT_DEVICE.deviceId,
            senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
            senderVerified: false,
          },
        });
      }, 5);
    });

    const result = await requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {}, undefined, 500);
    expect(result.offer.eligible).toBe(true);
    if (result.offer.eligible) {
      expect(result.offer.code).toBe('good-code');
    }
    expect(result.controller.device_id).toBe(AGENT_DEVICE.deviceId);
  });

  it.each([true, false])(
    'pins confirmation to the controller and negotiates additive pairing (%s)',
    async (multiComputer) => {
      const secondSignedDevice: MockDevice = {
        userId: AGENT_USER,
        deviceId: 'AGENT_DEV_2',
        curveKey: 'curve-agent-2',
        ed25519: 'ed25519-agent-2',
        signedByOwner: true,
      };
      const env = createMockMatrix([AGENT_DEVICE, secondSignedDevice]);

      env.onSent((packet) => {
        if (packet.eventType !== DESKTOP_PAIRING_CONFIRM_EVENT) return;
        const nonce = packet.payload.nonce as string;
        // Reply from a DIFFERENT signed device of the same agent must be ignored.
        env.emitToDevice({
          message: {
            type: DESKTOP_PAIRING_CONFIRMED_EVENT,
            sender: AGENT_USER,
            content: { v: 1, nonce, agent_name: 'general', ok: false, error: 'wrong device' },
          },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: secondSignedDevice.deviceId,
            senderCurve25519KeyBase64: secondSignedDevice.curveKey,
            senderVerified: false,
          },
        });
        // Genuine reply from pinned AGENT_DEVICE.
        setTimeout(() => {
          env.emitToDevice({
            message: {
              type: DESKTOP_PAIRING_CONFIRMED_EVENT,
              sender: AGENT_USER,
              content: { v: 1, nonce, agent_name: 'general', ok: true },
            },
            encryptionInfo: {
              sender: AGENT_USER,
              senderDevice: AGENT_DEVICE.deviceId,
              senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
              senderVerified: false,
            },
          });
        }, 5);
      });

      const confirmed = await confirmAgentPairing(
        env.mx,
        {
          user_id: AGENT_USER,
          device_id: AGENT_DEVICE.deviceId,
          ed25519: AGENT_DEVICE.ed25519,
        },
        {
          agentName: 'general',
          token: 'offer-token-1',
          verification: 'ABCD1234EFGH5678',
          deviceId: 'HELPER_DEV',
          deviceEd25519: 'helper-ed',
          multiComputer,
          hostname: '  ',
          platform: 'darwin',
        },
        undefined,
        500
      );

      expect(confirmed).toEqual({
        v: 1,
        nonce: env.sent[0]?.payload.nonce,
        agent_name: 'general',
        ok: true,
        error: null,
      });
      expect(env.sent).toHaveLength(1);
      expect(env.sent[0]?.targetDeviceId).toBe(AGENT_DEVICE.deviceId);
      expect(env.mx.sendToDevice).toHaveBeenCalledExactlyOnceWith(
        'm.room.encrypted',
        new Map([
          [
            AGENT_USER,
            new Map([
              [
                AGENT_DEVICE.deviceId,
                {
                  __innerType: DESKTOP_PAIRING_CONFIRM_EVENT,
                  __innerContent: env.sent[0]?.payload,
                },
              ],
            ]),
          ],
        ]),
        'test-transaction'
      );
      expect(env.mx.queueToDevice).not.toHaveBeenCalled();
      expect(env.sent[0]?.payload).toEqual({
        v: 1,
        nonce: confirmed.nonce,
        token: 'offer-token-1',
        verification: 'ABCD1234EFGH5678',
        device_id: 'HELPER_DEV',
        device_ed25519: 'helper-ed',
        platform: 'darwin',
        ...(multiComputer ? { multi_computer: true } : {}),
      });
    }
  );

  it.each([
    { scenario: 'new computer', oldLabel: undefined, expectedLabel: 'Studio' },
    { scenario: 'custom label', oldLabel: 'My work Mac', expectedLabel: 'My work Mac' },
    { scenario: 'cleared label', oldLabel: null, expectedLabel: null },
    { scenario: 'roster unavailable', oldLabel: 'My work Mac', expectedLabel: 'My work Mac' },
  ])(
    'only sends a pairing label as a default: $scenario',
    async ({ scenario, oldLabel, expectedLabel }) => {
      const env = createMockMatrix([AGENT_DEVICE]);
      const row = {
        device_id: 'HELPER_DEV',
        device_user_id: env.mx.getUserId(),
        pairing_ref: 'existing-ref',
        paired_at_ms: 1,
        updated_at_ms: 2,
        hostname: null,
        platform: null,
        label: oldLabel,
      };
      const bridge = {
        ...row,
        device_user_id: '@bridge:example.org',
        pairing_ref: 'bridge-ref',
        label: 'Bridge Mac',
      };
      let savedLabel: string | null | undefined;
      const respond = (type: string, content: Record<string, unknown>) =>
        env.emitToDevice({
          message: { type, sender: AGENT_USER, content },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: AGENT_DEVICE.deviceId,
            senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
            senderVerified: false,
          },
        });
      env.onSent(({ eventType, payload }) => {
        const reply = { v: 1, nonce: payload.nonce, agent_name: 'general' };
        if (eventType === DESKTOP_COMPUTERS_REQUEST_EVENT) {
          expect(payload.agent_name).toBe('general');
          respond(DESKTOP_COMPUTERS_RESULT_EVENT, {
            ...reply,
            ...(scenario === 'roster unavailable'
              ? { ok: false, error: 'Roster unavailable' }
              : {
                  ok: true,
                  multi_computer: true,
                  computers: oldLabel === undefined ? [bridge] : [bridge, row],
                }),
          });
        } else if (eventType === DESKTOP_PAIRING_CONFIRM_EVENT) {
          const confirm = parseDesktopPairingConfirm(payload);
          expect(confirm?.label).toBe(oldLabel === undefined ? 'Studio' : undefined);
          expect(confirm).toMatchObject({ multi_computer: true, hostname: 'studio.local' });
          // Backend PR 5064's upsert prefers the confirm label to the stored one.
          savedLabel = confirm?.label ?? oldLabel;
          respond(DESKTOP_PAIRING_CONFIRMED_EVENT, { ...reply, ok: true });
        }
      });
      const reply = await confirmAgentPairing(
        env.mx,
        { user_id: AGENT_USER, device_id: AGENT_DEVICE.deviceId, ed25519: AGENT_DEVICE.ed25519 },
        {
          agentName: 'general',
          token: 'offer-token-1',
          verification: 'ABCD1234EFGH5678',
          deviceId: 'HELPER_DEV',
          deviceEd25519: 'helper-ed',
          multiComputer: true,
          label: '  Studio  ',
          hostname: 'studio.local',
        },
        undefined,
        500
      );
      expect(reply.ok).toBe(true);
      expect(savedLabel).toBe(expectedLabel);
      expect(env.sent.map((packet) => packet.eventType)).toEqual([
        DESKTOP_COMPUTERS_REQUEST_EVENT,
        DESKTOP_PAIRING_CONFIRM_EVENT,
      ]);
    }
  );

  it('rejects a non-printable rename before sending a request', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    const target = { device_id: 'HELPER_DEV', pairing_ref: 'target-ref' };
    await expect(
      renameAgentComputer(env.mx, AGENT_USER, 'general', target, '👩‍💻 Work Mac')
    ).rejects.toThrow('printable');
    expect(env.sent).toHaveLength(0);
  });

  it('lists, clears a label, and disconnects one exact pairing over authenticated Olm', async () => {
    const env = createMockMatrix([AGENT_DEVICE, UNSIGNED_AGENT_DEVICE]);
    const first = { device_id: 'HELPER', pairing_ref: 'first', label: 'Studio' };
    const second = { device_id: 'OTHER', pairing_ref: 'second', label: 'Laptop' };
    let roster: DesktopPairedComputer[] = [first, second].map((computer) => ({
      ...computer,
      device_user_id: '@bas:mindroom.chat',
      paired_at_ms: 5,
      updated_at_ms: 5,
      hostname: null,
      platform: null,
    }));
    const sendReply = (
      type: string,
      content: Record<string, unknown>,
      from: MockDevice = AGENT_DEVICE
    ) =>
      env.emitToDevice({
        message: { type, sender: AGENT_USER, content },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: from.deviceId,
          senderCurve25519KeyBase64: from.curveKey,
          senderVerified: false,
        },
      });
    env.onSent(({ eventType, payload }) => {
      const { v, nonce, agent_name } = payload;
      const ok = { v, nonce, agent_name, ok: true };
      if (eventType === 'io.mindroom.desktop.computers_request.v1') {
        expect(payload).toEqual({ v: 1, nonce, agent_name: 'general' });
        const type = 'io.mindroom.desktop.computers_result.v1';
        sendReply(type, { ...ok, agent_name: 'wrongAgent', multi_computer: true, computers: [] });
        sendReply(type, { ...ok, multi_computer: true, computers: [] }, UNSIGNED_AGENT_DEVICE);
        sendReply(type, { ...ok, multi_computer: true, computers: roster });
      } else {
        const target = { device_id: first.device_id, pairing_ref: first.pairing_ref };
        if (eventType === 'io.mindroom.desktop.device_update_request.v1') {
          expect(payload).toEqual({ v: 1, nonce, agent_name: 'general', ...target, label: null });
          roster[0] = { ...roster[0]!, label: null, updated_at_ms: 6 };
          sendReply('io.mindroom.desktop.device_update_confirmed.v1', ok);
        } else {
          expect(eventType).toBe('io.mindroom.desktop.disconnect_request.v2');
          expect(payload).toEqual({ v: 2, nonce, agent_name: 'general', ...target });
          roster = roster.slice(1);
          sendReply('io.mindroom.desktop.disconnect_confirmed.v2', ok);
        }
      }
    });

    expect(agentSupportsMultipleComputers(env.mx, AGENT_USER)).toBe(false);
    const list = () => listAgentPairedComputers(env.mx, AGENT_USER, 'general', undefined, 500);
    expect(await list()).toMatchObject({ ok: true, computers: [first, second] });
    expect(agentSupportsMultipleComputers(env.mx, AGENT_USER)).toBe(true);
    expect((await renameAgentComputer(env.mx, AGENT_USER, 'general', first, '  ')).ok).toBe(true);
    expect(await list()).toMatchObject({
      ok: true,
      computers: [{ ...first, label: null }, second],
    });
    expect(
      (await disconnectAgentComputer(env.mx, AGENT_USER, 'general', first, undefined, 500)).ok
    ).toBe(true);
    expect(await list()).toMatchObject({ ok: true, computers: [second] });
    expect(env.sent.every((packet) => packet.targetDeviceId === AGENT_DEVICE.deviceId)).toBe(true);
    expect(env.listenerCount()).toBe(0);
  });

  it('retries read-only listing with the canonical name of an authenticated namespaced agent', async () => {
    const userId = '@mindroom_general_ab12:mindroom.chat';
    const namespaced = { ...AGENT_DEVICE, userId };
    const env = createMockMatrix([namespaced]);
    env.onSent(({ payload }) => {
      const outcome =
        payload.agent_name === 'general'
          ? { ok: true, multi_computer: true, computers: [] }
          : {
              ok: false,
              error: 'Desktop roster request targets a different agent.',
              code: 'not_eligible',
            };
      env.emitToDevice({
        message: {
          type: 'io.mindroom.desktop.computers_result.v1',
          sender: userId,
          content: { v: 1, nonce: payload.nonce, agent_name: 'general', ...outcome },
        },
        encryptionInfo: {
          sender: userId,
          senderDevice: namespaced.deviceId,
          senderCurve25519KeyBase64: namespaced.curveKey,
          senderVerified: false,
        },
      });
    });

    expect(
      await listAgentPairedComputers(env.mx, userId, 'general_ab12', undefined, 500)
    ).toMatchObject({ agent_name: 'general', ok: true, computers: [] });
    expect(env.sent.map(({ payload }) => payload.agent_name)).toEqual(['general_ab12', 'general']);
  });

  it.each([true, false])(
    'does not infer legacy from a verified v1 disconnect reply (ok: %s)',
    async (ok) => {
      const env = createMockMatrix([AGENT_DEVICE]);
      const outcome = ok ? { ok } : { ok, error: 'Use disconnect_request.v2' };
      expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('unknown');
      env.onSent((packet) => {
        if (packet.eventType !== DESKTOP_DISCONNECT_REQUEST_EVENT) return;
        const nonce = packet.payload.nonce as string;
        env.emitToDevice({
          message: {
            type: DESKTOP_DISCONNECT_CONFIRMED_EVENT,
            sender: AGENT_USER,
            content: { v: 1, nonce, agent_name: 'general', ...outcome },
          },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: AGENT_DEVICE.deviceId,
            senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
            senderVerified: false,
          },
        });
      });

      const result = await disconnectAgentPairing(env.mx, AGENT_USER, 'general', undefined, 500);
      expect(result).toMatchObject({ ...outcome, agent_name: 'general' });
      expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('unknown');
      await expect(
        listAgentPairedComputers(env.mx, AGENT_USER, 'general', undefined, 30)
      ).rejects.toThrow('Timed out waiting for a reply.');
      expect(agentComputerCapability(env.mx, AGENT_USER)).toBe('unknown');
    }
  );

  it('refuses sendEncryptedToSingleDevice for unsigned, key-mismatched, or plaintext targets', async () => {
    const env = createMockMatrix([AGENT_DEVICE, UNSIGNED_AGENT_DEVICE]);

    await expect(
      sendEncryptedToSingleDevice(
        env.mx,
        'io.mindroom.desktop.test',
        { userId: AGENT_USER, deviceId: UNSIGNED_AGENT_DEVICE.deviceId },
        { v: 1 }
      )
    ).rejects.toThrow(/signed|trusted/i);

    await expect(
      sendEncryptedToSingleDevice(
        env.mx,
        'io.mindroom.desktop.test',
        { userId: AGENT_USER, deviceId: AGENT_DEVICE.deviceId, ed25519: 'wrong-ed25519' },
        { v: 1 }
      )
    ).rejects.toThrow(/key|fingerprint/i);

    env.setEncryptEventType('io.mindroom.desktop.test');
    await expect(
      sendEncryptedToSingleDevice(
        env.mx,
        'io.mindroom.desktop.test',
        { userId: AGENT_USER, deviceId: AGENT_DEVICE.deviceId },
        { v: 1 }
      )
    ).rejects.toThrow(/encrypt/i);
    expect(env.sent).toHaveLength(0);
  });

  const sendToAgent = (mx: MatrixClient, signal?: AbortSignal) =>
    sendEncryptedToSingleDevice(mx, DESKTOP_PAIRING_CONFIRM_EVENT, AGENT_DEVICE, { v: 1 }, signal);

  it.each([
    ['503', new MatrixError({}, 503), 2000],
    ['network failure', new ConnectionError('offline'), 2000],
    ['429', new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 3000 }, 429), 3000],
    [
      'long 429',
      new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 10_000 }, 429),
      10_000,
    ],
  ])(
    'retries a single-device send after %s with the same ciphertext and txnId',
    async (_label, error, delay) => {
      vi.useFakeTimers();
      try {
        const { mx, crypto } = createMockMatrix([AGENT_DEVICE]);
        const send = vi.mocked(mx.sendToDevice).mockRejectedValueOnce(error);
        const sending = sendToAgent(mx).catch((cause: unknown) => cause);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(send).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(sending).resolves.toBeUndefined();
        expect(send).toHaveBeenCalledTimes(2);
        const [type, messages, txnId] = send.mock.calls[0]!;
        expect(txnId).toBe('test-transaction');
        expect(send).toHaveBeenLastCalledWith(type, messages, txnId);
        expect(crypto.encryptToDeviceMessages).toHaveBeenCalledTimes(1);
        expect(mx.makeTxnId).toHaveBeenCalledTimes(1);
        expect(mx.queueToDevice).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([true, false])(
    'retries a single-device send beyond 6s until success or the deadline (recovers: %s)',
    async (recovers) => {
      vi.useFakeTimers();
      const ac = new AbortController();
      const deadline = setTimeout(() => ac.abort(), 30_000);
      try {
        const { mx, crypto } = createMockMatrix([AGENT_DEVICE]);
        const started = Date.now();
        const send = vi.mocked(mx.sendToDevice).mockImplementation(async () => {
          if (!recovers || Date.now() - started < 10_000) throw new MatrixError({}, 503);
          return {};
        });
        const result = vi.fn();
        const sending = sendToAgent(mx, ac.signal).then(result, result);
        await vi.advanceTimersByTimeAsync(6_000);
        expect(send).toHaveBeenCalledTimes(3);
        expect(result).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(8_000);
        expect(send).toHaveBeenCalledTimes(4);
        expect(crypto.encryptToDeviceMessages).toHaveBeenCalledTimes(1);
        expect(mx.makeTxnId).toHaveBeenCalledTimes(1);
        for (const call of send.mock.calls) expect(call).toEqual(send.mock.calls[0]);
        if (!recovers) {
          expect(result).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(16_000);
          await vi.runAllTimersAsync();
          expect(send).toHaveBeenCalledTimes(4);
        }
        await sending;
        expect(result).toHaveBeenCalledExactlyOnceWith(undefined);
      } finally {
        ac.abort();
        clearTimeout(deadline);
        vi.useRealTimers();
      }
    }
  );

  it('fails a single-device send on a permanent 403 without retrying', async () => {
    const { mx } = createMockMatrix([AGENT_DEVICE]);
    const denied = new MatrixError({ errcode: 'M_FORBIDDEN' }, 403);
    const send = vi.mocked(mx.sendToDevice).mockRejectedValueOnce(denied);
    await expect(sendToAgent(mx)).rejects.toBe(denied);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('aborts a single-device send during the retry delay', async () => {
    vi.useFakeTimers();
    try {
      const { mx } = createMockMatrix([AGENT_DEVICE]);
      const send = vi.mocked(mx.sendToDevice).mockRejectedValueOnce(new MatrixError({}, 503));
      const ac = new AbortController();
      const sending = sendToAgent(mx, ac.signal).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      ac.abort();
      await expect(sending).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'times out a stalled standalone send and ignores the late PUT result (rejects: %s)',
    async (lateFailure) => {
      vi.useFakeTimers();
      const cause = new DOMException('deadline', 'TimeoutError');
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(cause), ms);
        return ac.signal;
      });
      let finishPut: () => void = () => undefined;
      const stalled = new Promise<void>((resolve, reject) => {
        finishPut = () => (lateFailure ? reject(new ConnectionError('offline')) : resolve());
      });
      try {
        const { mx } = createMockMatrix([AGENT_DEVICE]);
        const send = vi.mocked(mx.sendToDevice).mockImplementationOnce(async () => {
          await stalled;
          return {};
        });
        const resolved = vi.fn();
        const rejected = vi.fn();
        const sending = sendToAgent(mx).then(resolved, rejected);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(send).toHaveBeenCalledTimes(1);
        expect(resolved).not.toHaveBeenCalled();
        expect(rejected).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(rejected).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            message: expect.stringMatching(/delivery status is unknown/i),
            cause,
          })
        );

        finishPut();
        await sending;
        await vi.runAllTimersAsync();
        expect(resolved).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        finishPut();
        timeout.mockRestore();
        vi.useRealTimers();
      }
    }
  );

  it('aborts cleanly and removes listener on signal abort', async () => {
    const env = createMockMatrix([AGENT_DEVICE]);
    const ac = new AbortController();
    const promise = requestAgentSetupOffer(env.mx, AGENT_USER, 'general', {}, ac.signal, 5_000);
    ac.abort();
    await expect(promise).rejects.toThrow(/abort/i);
    expect(env.listenerCount()).toBe(0);
  });

  it.each([
    { guessed: 'writer_ab12', first: 'writer', second: 'writer', count: 2 },
    { guessed: 'code_helper_ab12cd34', first: 'code_helper', second: 'code_helper', count: 2 },
    { guessed: 'code_helper_ab12cd34', first: 'code', second: null, count: 1 },
    {
      guessed: 'code_helper',
      first: 'code',
      initiallyEligible: true,
      second: null,
      count: 1,
      error: /Matrix ID/,
      exempt: true,
    },
    { guessed: 'writer_ab12', first: 'other', second: null, count: 1 },
    {
      guessed: 'writer_ab12',
      first: 'other',
      initiallyEligible: true,
      second: null,
      count: 1,
      error: /Matrix ID/,
    },
    {
      guessed: 'writer_ab12',
      first: 'writer',
      second: 'writer_ab12',
      count: 2,
      error: /changed the agent name/,
    },
    {
      guessed: 'search_ab12cd34',
      first: 'search',
      initiallyEligible: true,
      second: null,
      count: 1,
      expectedName: 'search',
    },
    {
      guessed: 'z.alice.studio',
      localpart: 'z.alice.studio',
      first: 'Studio',
      initiallyEligible: true,
      second: null,
      count: 1,
      expectedName: 'studio',
      error: /verified agent name/,
    },
  ])(
    'binds setup offers to the agent ($guessed, $first, $second)',
    async ({
      guessed,
      first,
      initiallyEligible,
      second,
      count,
      error,
      exempt,
      expectedName,
      localpart,
    }) => {
      const userId = `@${localpart ?? `mindroom_${guessed}`}:example.test`;
      const initialName = expectedName ?? guessed;
      const device: MockDevice = {
        userId,
        deviceId: 'AGENT',
        curveKey: 'curve',
        ed25519: 'signing-key',
        signedByOwner: true,
      };
      const matrix = createMockMatrix([device]);
      matrix.onSent((packet) => {
        if (packet.eventType !== DESKTOP_SETUP_REQUEST_EVENT) return;
        const retrying = packet.payload.agent_name !== initialName;
        const eligible = retrying || initiallyEligible === true;
        matrix.emitToDevice({
          message: {
            type: DESKTOP_SETUP_OFFER_EVENT,
            sender: userId,
            content: {
              v: 1,
              nonce: packet.payload.nonce,
              agent_name: retrying ? second : first,
              eligible,
              homeserver: eligible ? 'https://example.test' : null,
              user_id: eligible ? '@bas:example.test' : null,
              code: eligible ? 'pair-code' : null,
              cloudflare_access: false,
              error: eligible ? null : 'Wrong agent.',
            },
          },
          encryptionInfo: {
            sender: userId,
            senderDevice: device.deviceId,
            senderCurve25519KeyBase64: device.curveKey,
            senderVerified: false,
          },
        });
      });
      const offer = requestAgentSetupOffer(
        matrix.mx,
        userId,
        guessed,
        { allowAnyNamespaceSuffix: !exempt, expectedAgentName: expectedName },
        undefined,
        500
      );
      if (error) await expect(offer).rejects.toThrow(error);
      else
        await expect(offer).resolves.toMatchObject({
          offer: { eligible: initiallyEligible === true || count > 1, agent_name: first },
          controller: { user_id: userId, device_id: device.deviceId },
        });
      expect(matrix.sent.map((p) => p.payload.agent_name)).toEqual(
        count === 2 ? [initialName, first] : [initialName]
      );
    }
  );
});

it('validates the entire agent name and the expected namespace', () => {
  const user = '@mindroom_code_helper_ab12cd34:example.test';
  expect(isValidAgentNameForUserId('CODE_HELPER', user, { expectedNamespace: 'AB12CD34' })).toBe(
    true
  );
  expect(
    isValidAgentNameForUserId('code_helper_ab12cd34', user, { expectedNamespace: 'ab12cd34' })
  ).toBe(true);
  expect(isValidAgentNameForUserId('code_helper', user, { expectedNamespace: 'other' })).toBe(
    false
  );
  for (const name of ['code', 'code-helper', 'code_helper\n', '', 'a'.repeat(129)]) {
    expect(isValidAgentNameForUserId(name, user)).toBe(false);
  }
  expect(isValidAgentNameForUserId('router', '@mindroom_router:example.test')).toBe(false);
});

it('does not let a verified exempt agent claim a shorter agent name', () => {
  const user = '@mindroom_code_helper:example.test';
  expect(isValidAgentNameForUserId('code_helper', user)).toBe(true);
  expect(isValidAgentNameForUserId('code', user)).toBe(false);
  expect(isValidAgentNameForUserId('code', user, { allowAnyNamespaceSuffix: true })).toBe(true);
  expect(isValidAgentNameForUserId('code', user, { expectedNamespace: 'helper' })).toBe(true);
  expect(isValidAgentNameForUserId('code', user, { expectedNamespace: 'ab12' })).toBe(false);
});
