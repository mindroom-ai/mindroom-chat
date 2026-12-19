import { DataPacket } from '@livekit/protocol';
import { DataPacket_Kind, Encryption_Type, Room, RoomEvent } from 'livekit-client';
import { expect, it, vi } from 'vitest';

// patches/livekit-client+2.26.2.patch targets the ESM entry Chat imports. The SFU cannot
// route by an encrypted inner UserPacket, and missing enum fields default to NONE on send
// and RELIABLE on receipt. On upgrade, drop the patch once these pass against stock LiveKit.
it.each([
  { encrypted: true, reliable: true },
  { encrypted: true, reliable: false },
  { encrypted: false, reliable: false },
])('keeps LiveKit routing and delivery metadata: %o', async ({ encrypted, reliable }) => {
  const room = new Room();
  const received = vi.fn();
  room.on(RoomEvent.DataReceived, (data, _participant, kind, topic, encryption) => {
    received(data, kind, topic, encryption);
  });

  // Loop back actual SDK wire bytes. Replace only the WebRTC transport and crypto worker.
  type Channel = { send: (bytes: Uint8Array) => Promise<void> };
  const engine = room.engine as unknown as {
    ensurePublisherConnected: () => Promise<void>;
    reliableChannel: Channel;
    lossyChannel: Channel;
    handleDataMessage: (message: MessageEvent) => Promise<void>;
    e2eeManager: unknown;
  };
  engine.ensurePublisherConnected = () => Promise.resolve();
  if (encrypted) {
    engine.e2eeManager = {
      isDataChannelEncryptionEnabled: true,
      encryptData: (payload: Uint8Array) => ({ payload, iv: new Uint8Array(12), keyIndex: 7 }),
      handleEncryptedData: (payload: Uint8Array) => ({ payload }),
    };
  }
  const destinationIdentities = encrypted ? ['@agent:test:DEVICE'] : undefined;
  const kind = reliable ? DataPacket_Kind.RELIABLE : DataPacket_Kind.LOSSY;
  const encryption = encrypted ? Encryption_Type.GCM : Encryption_Type.NONE;
  const channel = reliable ? engine.reliableChannel : engine.lossyChannel;
  channel.send = async (bytes) => {
    const packet = DataPacket.fromBinary(bytes);
    expect.soft(packet.destinationIdentities).toEqual(destinationIdentities ?? []);
    expect(packet.kind).toBe(kind);
    expect(packet.value.case).toBe(encrypted ? 'encryptedPacket' : 'user');
    if (packet.value.case === 'encryptedPacket') {
      expect.soft(packet.value.value.encryptionType).toBe(Encryption_Type.GCM);
    }
    await engine.handleDataMessage(new MessageEvent('message', { data: bytes.slice().buffer }));
  };

  const data = Uint8Array.of(1, 2, 3);
  const topic = 'mindroom.desktop.live.v1';
  await room.localParticipant.publishData(data, { topic, reliable, destinationIdentities });
  expect(received).toHaveBeenCalledWith(data, kind, topic, encryption);
});
