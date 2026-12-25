import type { AgentDeviceHost } from '@mindroom/connections-ui';
import type { MatrixClient } from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { encryptRoomKeyExport } from '../matrix/encryption/roomKeyExport';
import {
  getOwnDevice,
  holdsCrossSigningKeys,
  verifyOwnDevice,
} from '../matrix/encryption/verifyOwnDevice';

const exportLimit = 10 * 1024 * 1024;
type ErrorKey =
  `mindroomUi.agentDevice.${'checkFailed' | 'verifyFailed' | 'mismatch' | 'exportFailed'}`;

export function createAgentDeviceHost(
  mx: MatrixClient,
  openRecovery: () => void,
  t: (key: ErrorKey) => string,
  openPrivacy: () => void
): AgentDeviceHost {
  const signed = new Map<string, string>();
  const withCrypto = async <T>(key: ErrorKey, work: (crypto: CryptoApi) => Promise<T>) => {
    try {
      const crypto = mx.getCrypto();
      if (crypto) return await work(crypto);
    } catch {
      // Keep SDK failures and any export contents out of the UI and logs.
    }
    throw new Error(t(key));
  };
  return {
    prepare: (signal) =>
      withCrypto('mindroomUi.agentDevice.checkFailed', async (crypto) => {
        if (signal.aborted) return false;
        const status = await crypto.getCrossSigningStatus();
        if (holdsCrossSigningKeys(status)) return !signal.aborted;
        const locked =
          status.publicKeysOnDevice && (await mx.secretStorage.getDefaultKeyId()) !== null;
        if (!signal.aborted) (locked ? openRecovery : openPrivacy)();
        return false;
      }),
    isVerified: (deviceId, fingerprint) =>
      withCrypto('mindroomUi.agentDevice.checkFailed', async (crypto) => {
        const userId = mx.getSafeUserId();
        const device = await getOwnDevice(crypto, userId, deviceId);
        return (
          device?.getFingerprint() === fingerprint &&
          (signed.get(deviceId) === fingerprint ||
            (await crypto.getDeviceVerificationStatus(userId, deviceId))?.signedByOwner === true)
        );
      }),
    verify: async (deviceId, fingerprint) => {
      const result = await withCrypto('mindroomUi.agentDevice.verifyFailed', (crypto) =>
        verifyOwnDevice(crypto, mx.getSafeUserId(), deviceId, fingerprint)
      );
      if (result === 'mismatch') throw new Error(t('mindroomUi.agentDevice.mismatch'));
      if (result === 'timeout') throw new Error(t('mindroomUi.agentDevice.verifyFailed'));
      signed.set(deviceId, fingerprint);
    },
    exportRoomKeys: () =>
      withCrypto('mindroomUi.agentDevice.exportFailed', async (crypto) => {
        const keys = JSON.parse(await crypto.exportRoomKeysAsJson()) as unknown[];
        const parts: Awaited<ReturnType<AgentDeviceHost['exportRoomKeys']>> = [];
        let records: string[] = [];
        let size = 0;
        const flush = async () => {
          const passphrase = btoa(
            String.fromCharCode(...globalThis.crypto.getRandomValues(new Uint8Array(32)))
          );
          parts.push({
            key_file: await encryptRoomKeyExport(`[${records.join(',')}]`, passphrase),
            passphrase,
          });
          records = [];
          size = 0;
        };
        for (const key of keys) {
          const json = JSON.stringify(key);
          // eslint-disable-next-line no-await-in-loop -- encrypt one part at a time
          if (size + json.length > exportLimit) await flush();
          size += json.length;
          records.push(json);
        }
        if (records.length) await flush();
        return parts;
      }),
  };
}
