import { MatrixClient } from 'matrix-js-sdk';
import type { ToDeviceMessage } from 'matrix-js-sdk/lib/models/ToDeviceMessage';
import { abortableDelay } from '../lib/waitForScheduledWork';
import { ModelRuntime, signedModelDevices } from './runtimeDeviceTrust';

// Match the SDK's ToDeviceMessageQueue batch size without using its persistent FIFO.
const MAX_BATCH_SIZE = 20;

const recipientKey = (r: { userId: string; deviceId: string }): string =>
  JSON.stringify([r.userId, r.deviceId]);

/** Send one chunk of ephemeral ciphertext without persisting it in the SDK queue. */
export const sendEncryptedToDeviceChunk = (
  mx: MatrixClient,
  chunk: readonly ToDeviceMessage[],
  txnId?: string
): ReturnType<MatrixClient['sendToDevice']> => {
  const messages = new Map<string, Map<string, Record<string, unknown>>>();
  for (const { userId, deviceId, payload } of chunk) {
    let devices = messages.get(userId);
    if (!devices) messages.set(userId, (devices = new Map()));
    devices.set(deviceId, payload);
  }
  return mx.sendToDevice('m.room.encrypted', messages, txnId);
};

const sendEncryptedToDeviceBatch = async (
  mx: MatrixClient,
  recipients: readonly ToDeviceMessage[],
  signal: AbortSignal
): Promise<Set<string>> => {
  const sent = new Set<string>();
  for (let i = 0; i < recipients.length; i += MAX_BATCH_SIZE) {
    if (signal.aborted) break;
    const chunk = recipients.slice(i, i + MAX_BATCH_SIZE);
    try {
      await sendEncryptedToDeviceChunk(mx, chunk);
      for (const recipient of chunk) sent.add(recipientKey(recipient));
    } catch {
      // Keep this chunk eligible for retry without blocking later chunks.
    }
  }
  return sent;
};

/** Retry only missing recipients; never queue plaintext or broaden an encrypted batch. */
const sendBatch = async (
  mx: MatrixClient,
  eventType: string,
  devices: ModelRuntime[],
  content: Record<string, unknown>,
  signal: AbortSignal
): Promise<void> => {
  const crypto = mx.getCrypto();
  if (crypto === undefined) return;
  let remaining = devices;
  for (const delay of [0, 250, 1000]) {
    if (signal.aborted || remaining.length === 0) return;
    if (delay) await abortableDelay(delay, signal);
    if (signal.aborted) return;
    try {
      const current = await signedModelDevices(mx, [...new Set(remaining.map((d) => d.userId))]);
      if (signal.aborted) return;
      remaining = remaining.filter((d) => current.some((known) => known.id === d.id));
      if (!remaining.length) return;
      // The SDK rejects a whole encryption batch if any device has no Olm session.
      // Encrypt separately, then batch the successful recipients for sending.
      const recipients = await Promise.all(
        remaining.map(async (device) => {
          try {
            const encrypted = await crypto.encryptToDeviceMessages(eventType, [device], content);
            if (encrypted.eventType !== 'm.room.encrypted') return undefined;
            return encrypted.batch.find(
              (item) => item.userId === device.userId && item.deviceId === device.deviceId
            );
          } catch {
            return undefined;
          }
        })
      );
      const sent = await sendEncryptedToDeviceBatch(
        mx,
        recipients.filter((recipient) => recipient !== undefined),
        signal
      );
      remaining = remaining.filter((device) => !sent.has(recipientKey(device)));
    } catch {
      // Olm session creation or transport may race device discovery. The deadline owns failure.
    }
  }
};

/** An Olm message can arrive before the receiver knows a new sender device. */
export const sendEncryptedToDeviceRequest = async (
  mx: MatrixClient,
  eventType: string,
  devices: ModelRuntime[],
  content: Record<string, unknown>,
  signal: AbortSignal,
  answered: (runtimeId: string) => boolean
): Promise<void> => {
  await sendBatch(mx, eventType, devices, content, signal);
  for (const delay of [2000, 3000]) {
    if (signal.aborted || devices.every((device) => answered(device.id))) return;
    await abortableDelay(delay, signal);
    if (signal.aborted) return;
    const unanswered = devices.filter((device) => !answered(device.id));
    if (!unanswered.length) return;
    await sendBatch(mx, eventType, unanswered, content, signal);
  }
};
