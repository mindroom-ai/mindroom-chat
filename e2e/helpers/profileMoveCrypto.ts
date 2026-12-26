import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { IDownloadKeyResult } from 'matrix-js-sdk';
import {
  getSessionRustCryptoStorePrefix,
  type StoredSession,
} from '../../src/app/matrix/session/sessions';

type Wasm = typeof import('@matrix-org/matrix-sdk-crypto-wasm');
type Device = IDownloadKeyResult['device_keys'][string][string];

// Serve the SDK's public browser entry unmodified so the fixture can seed real stores on the
// app origin without a privileged bridge or a test hook in the production bundle.
export function serveProfileMoveCrypto() {
  const folder = fs.mkdtempSync(path.resolve('dist', 'profile-move-fixture-'));
  const pkg = path.resolve('node_modules/@matrix-org/matrix-sdk-crypto-wasm');
  fs.mkdirSync(path.join(folder, 'pkg'));
  for (const file of [
    'index.mjs',
    'pkg/matrix_sdk_crypto_wasm_bg.js',
    'pkg/matrix_sdk_crypto_wasm_bg.wasm',
  ]) {
    fs.copyFileSync(path.join(pkg, file), path.join(folder, file));
  }
  return {
    url: `capacitor://localhost/${path.basename(folder)}/index.mjs`,
    close: () => fs.rmSync(folder, { recursive: true, force: true }),
  };
}

export const seedMoveSource = (
  page: Page,
  url: string,
  source: StoredSession,
  state: { hasRoomKey: boolean; incompleteBackup: boolean }
) =>
  page.evaluate(
    async ({ url, userId, deviceId, prefix, state }) => {
      const rust: Wasm = await import(url);
      await rust.initAsync();
      const machine = await rust.OlmMachine.initialize(
        new rust.UserId(userId),
        new rust.DeviceId(deviceId),
        prefix
      );
      try {
        using boot = await machine.bootstrapCrossSigning(true);
        using crossUpload = boot.uploadSigningKeysRequest;
        using signatureUpload = boot.uploadSignaturesRequest;
        using deviceUpload = boot.uploadKeysRequest as InstanceType<Wasm['KeysUploadRequest']>;
        const cross = JSON.parse(crossUpload.body) as {
          master_key: NonNullable<IDownloadKeyResult['master_keys']>[string];
          self_signing_key: NonNullable<IDownloadKeyResult['self_signing_keys']>[string];
          user_signing_key: NonNullable<IDownloadKeyResult['user_signing_keys']>[string];
        };
        const { device_keys: original } = JSON.parse(deviceUpload.body) as { device_keys: Device };
        const signed = (JSON.parse(signatureUpload.body) as IDownloadKeyResult['device_keys'])[
          userId
        ]![deviceId]!;
        const device = {
          ...original,
          signatures: {
            [userId]: { ...original.signatures?.[userId], ...signed.signatures?.[userId] },
          },
        };
        const keys: IDownloadKeyResult = {
          failures: {},
          device_keys: { [userId]: { [deviceId]: device } },
          master_keys: { [userId]: cross.master_key },
          self_signing_keys: { [userId]: cross.self_signing_key },
          user_signing_keys: { [userId]: cross.user_signing_key },
        };
        if (state.hasRoomKey) {
          for (const request of await machine.shareRoomKey(
            new rust.RoomId('!fixture:localhost'),
            [],
            new rust.EncryptionSettings()
          ))
            request.free();
          using counts = await machine.roomKeyCounts();
          if (counts.total !== 1) throw new Error('Expected a room key in the original app');
        }
        let backup;
        if (state.incompleteBackup) {
          using recoveryKey = rust.BackupDecryptionKey.createRandomKey();
          using publicKey = recoveryKey.megolmV1PublicKey;
          const authData = { public_key: publicKey.publicKeyBase64 };
          using signatures = await machine.sign(JSON.stringify(authData));
          backup = {
            algorithm: publicKey.algorithm,
            version: '1',
            count: 0,
            etag: '1',
            auth_data: { ...authData, signatures: JSON.parse(signatures.asJSON()) as unknown },
          };
          await machine.enableBackupV1(publicKey.publicKeyBase64, backup.version);
          await machine.saveBackupDecryptionKey(recoveryKey, backup.version);
        }
        using secrets = await machine.exportCrossSigningKeys();
        if (!secrets) throw new Error('Expected fixture cross-signing keys');
        return {
          keys,
          backup,
          secrets: {
            master: secrets.masterKey,
            selfSigning: secrets.self_signing_key,
            userSigning: secrets.userSigningKey,
          },
        };
      } finally {
        machine.close();
      }
    },
    {
      url,
      userId: source.userId,
      deviceId: source.deviceId,
      prefix: getSessionRustCryptoStorePrefix(source),
      state,
    }
  );

export const seedMoveDestination = (
  page: Page,
  url: string,
  target: Pick<StoredSession, 'sessionId' | 'userId' | 'deviceId'>,
  fixture: Awaited<ReturnType<typeof seedMoveSource>>
) =>
  page.evaluate(
    async ({ url, userId, deviceId, prefix, fixture }) => {
      const rust: Wasm = await import(url);
      await rust.initAsync();
      const machine = await rust.OlmMachine.initialize(
        new rust.UserId(userId),
        new rust.DeviceId(deviceId),
        prefix
      );
      try {
        using boot = await machine.bootstrapCrossSigning(true);
        using deviceUpload = boot.uploadKeysRequest as InstanceType<Wasm['KeysUploadRequest']>;
        const { device_keys: unsigned } = JSON.parse(deviceUpload.body) as { device_keys: Device };
        const keys = fixture.keys;
        keys.device_keys[userId]![deviceId] = unsigned;
        using query = machine.queryKeysForUsers([new rust.UserId(userId)]);
        await machine.markRequestAsSent(query.id, query.type, JSON.stringify(keys));
        const { master, selfSigning, userSigning } = fixture.secrets;
        using status = await machine.importCrossSigningKeys(master, selfSigning, userSigning);
        using user = new rust.UserId(userId);
        using id = new rust.DeviceId(deviceId);
        using device = await machine.getDevice(user, id);
        if (!device || !status.hasSelfSigning)
          throw new Error('Expected a cross-signable new device');
        using signatureUpload = await device.verify();
        const signed = (JSON.parse(signatureUpload.body) as IDownloadKeyResult['device_keys'])[
          userId
        ]![deviceId]!;
        return {
          ...unsigned,
          signatures: {
            [userId]: { ...unsigned.signatures?.[userId], ...signed.signatures?.[userId] },
          },
        };
      } finally {
        machine.close();
      }
    },
    {
      url,
      userId: target.userId,
      deviceId: target.deviceId,
      prefix: getSessionRustCryptoStorePrefix(target),
      fixture,
    }
  );
