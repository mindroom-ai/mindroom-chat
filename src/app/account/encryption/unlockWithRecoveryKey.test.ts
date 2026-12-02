import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClientPrefix,
  ConnectionError,
  MatrixError,
  Method,
  TokenRefreshError,
  TokenRefreshLogoutError,
} from 'matrix-js-sdk';
import { encodeUnpaddedBase64 } from 'matrix-js-sdk/lib/base64';
import { storePrivateKey } from '../../matrix/client/secretStorageKeys';
import { fetchKeyBackupVersion } from './keyBackupVersion';
import {
  CRYPTO_NOT_FOUND,
  CrossSigningMismatchError,
  NO_CROSS_SIGNING_KEYS_IN_SECRET_STORAGE,
  unlockWithRecoveryKey,
} from './unlockWithRecoveryKey';

vi.mock('../../matrix/client/secretStorageKeys', () => ({ storePrivateKey: vi.fn() }));
vi.mock('./keyBackupVersion', () => ({ fetchKeyBackupVersion: vi.fn() }));

const KEY = new Uint8Array(32).fill(3);
const USER_ID = '@me:example.org';
const MISMATCH =
  "The public key of the imported private key doesn't match the public key that was uploaded to the server";

const status = (privateKeysInSecretStorage: boolean, cached = false) => ({
  privateKeysInSecretStorage,
  privateKeysCachedLocally: { masterKey: cached, selfSigningKey: cached, userSigningKey: cached },
});

const cryptoWith = (privateKeysInSecretStorage: boolean) => ({
  userHasCrossSigningKeys: vi.fn(async () => true),
  getCrossSigningStatus: vi.fn(async () => status(privateKeysInSecretStorage)),
  bootstrapCrossSigning: vi.fn(async () => undefined),
  loadSessionBackupPrivateKeyFromSecretStorage: vi.fn(async () => undefined),
  checkKeyBackupAndEnable: vi.fn(async () => null),
});

const makeClient = (crypto: unknown) => ({
  getCrypto: () => crypto,
  getSafeUserId: () => USER_ID,
  http: { authedRequest: vi.fn() },
  secretStorage: { get: vi.fn<(name: string) => Promise<string | undefined>>() },
});

const client = (crypto: unknown) => makeClient(crypto) as never;

const makeKeyPair = async () => {
  const { subtle } = globalThis.crypto;
  const pair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('Expected an Ed25519 key pair');
  const [pkcs8, raw] = await Promise.all([
    subtle.exportKey('pkcs8', pair.privateKey),
    subtle.exportKey('raw', pair.publicKey),
  ]);
  return {
    seed: encodeUnpaddedBase64(new Uint8Array(pkcs8).slice(-32)),
    publicKey: encodeUnpaddedBase64(new Uint8Array(raw)),
  };
};

type Role = 'master' | 'self_signing' | 'user_signing';
let keys: Record<Role, Awaited<ReturnType<typeof makeKeyPair>>>;

beforeAll(async () => {
  const [master, self_signing, user_signing] = await Promise.all([
    makeKeyPair(),
    makeKeyPair(),
    makeKeyPair(),
  ]);
  keys = { master, self_signing, user_signing };
});

const publishedKey = (role: Role, publicKey = keys[role].publicKey) => ({
  [USER_ID]: { user_id: USER_ID, usage: [role], keys: { [`ed25519:${publicKey}`]: publicKey } },
});

const publishedKeys = () => ({
  master_keys: publishedKey('master'),
  self_signing_keys: publishedKey('self_signing'),
  user_signing_keys: publishedKey('user_signing'),
});

const withCrossSigningKeys = (
  crypto: ReturnType<typeof cryptoWith>,
  published = publishedKeys()
) => {
  const stub = makeClient(crypto);
  const seeds: Record<string, string> = {
    'm.cross_signing.master': keys.master.seed,
    'm.cross_signing.self_signing': keys.self_signing.seed,
    'm.cross_signing.user_signing': keys.user_signing.seed,
  };
  const get = stub.secretStorage.get.mockImplementation(async (name) => seeds[name]);
  const query = stub.http.authedRequest.mockResolvedValue(published);
  return { client: stub as never, get, query };
};

beforeEach(() => {
  vi.mocked(storePrivateKey).mockClear();
  vi.mocked(fetchKeyBackupVersion).mockReset();
  vi.mocked(fetchKeyBackupVersion).mockResolvedValue({ version: '1' } as never);
});

describe('unlockWithRecoveryKey', () => {
  it('never bootstraps cross-signing when secret storage holds no cross-signing keys', async () => {
    vi.mocked(storePrivateKey).mockClear();
    const crypto = cryptoWith(false);

    await expect(unlockWithRecoveryKey(client(crypto), 'KEY_ID', KEY)).rejects.toThrow(
      NO_CROSS_SIGNING_KEYS_IN_SECRET_STORAGE
    );

    // The SDK would have created new keys and written them over secret storage.
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
    expect(crypto.checkKeyBackupAndEnable).not.toHaveBeenCalled();
    expect(storePrivateKey).not.toHaveBeenCalled();
  });

  it('caches the key and imports the keys from secret storage when they are there', async () => {
    vi.mocked(storePrivateKey).mockClear();
    const crypto = cryptoWith(true);
    const stub = makeClient(crypto);

    await unlockWithRecoveryKey(stub as never, 'KEY_ID', KEY);

    expect(storePrivateKey).toHaveBeenCalledWith('KEY_ID', KEY);
    // The server's identity is asked for first, so stale keys of this session cannot pass.
    expect(crypto.userHasCrossSigningKeys).toHaveBeenCalledWith('@me:example.org', true);
    expect(crypto.userHasCrossSigningKeys.mock.invocationCallOrder[0]).toBeLessThan(
      crypto.getCrossSigningStatus.mock.invocationCallOrder[0] as number
    );
    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledWith({});
    expect(stub.secretStorage.get).not.toHaveBeenCalled();
    expect(stub.http.authedRequest).not.toHaveBeenCalled();
    expect(crypto.loadSessionBackupPrivateKeyFromSecretStorage).toHaveBeenCalled();
    expect(crypto.checkKeyBackupAndEnable).toHaveBeenCalled();
  });

  // A stale view of the account's identity could make healthy secret storage look mismatched and
  // offer a repair that replaces a sound identity.
  it('fails, touching nothing, when the server cannot say what the identity is', async () => {
    vi.mocked(storePrivateKey).mockClear();
    const crypto = cryptoWith(true);
    const error = new MatrixError({ errcode: 'M_FORBIDDEN', error: MISMATCH }, 403);
    crypto.userHasCrossSigningKeys.mockRejectedValue(error);

    await expect(unlockWithRecoveryKey(client(crypto), 'KEY_ID', KEY)).rejects.toBe(error);
    expect(storePrivateKey).not.toHaveBeenCalled();
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it('fails before verifying anything when the server cannot say whether there is a backup', async () => {
    const error = new MatrixError({ errcode: 'M_UNKNOWN', error: MISMATCH }, 502);
    vi.mocked(fetchKeyBackupVersion).mockRejectedValue(error);
    const crypto = cryptoWith(true);

    await expect(unlockWithRecoveryKey(client(crypto), 'KEY_ID', KEY)).rejects.toBe(error);
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
    expect(crypto.loadSessionBackupPrivateKeyFromSecretStorage).not.toHaveBeenCalled();
  });

  it('offers repair when a decrypted Ed25519 seed does not match its published key', async () => {
    const crypto = cryptoWith(true);
    crypto.bootstrapCrossSigning.mockRejectedValue(new Error('Import failed'));
    const { client, query } = withCrossSigningKeys(crypto, {
      ...publishedKeys(),
      user_signing_keys: publishedKey('user_signing', keys.master.publicKey),
    });

    await expect(unlockWithRecoveryKey(client, 'KEY_ID', KEY)).rejects.toBeInstanceOf(
      CrossSigningMismatchError
    );
    expect(crypto.getCrossSigningStatus).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(
      Method.Post,
      '/keys/query',
      undefined,
      { device_keys: { [USER_ID]: [] } },
      { prefix: ClientPrefix.V3 }
    );
  });

  it('keeps an error unchanged when cross-signing keys were imported', async () => {
    const crypto = cryptoWith(true);
    const error = new Error(MISMATCH);
    crypto.bootstrapCrossSigning.mockRejectedValue(error);
    crypto.getCrossSigningStatus
      .mockResolvedValueOnce(status(true))
      .mockResolvedValueOnce(status(true, true));
    const { client, get, query } = withCrossSigningKeys(crypto);

    await expect(unlockWithRecoveryKey(client, 'KEY_ID', KEY)).rejects.toBe(error);
    expect(get).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  const serverError = new MatrixError({ error: MISMATCH }, 500);
  it.each([
    new TokenRefreshError(serverError),
    new TokenRefreshLogoutError(serverError),
    serverError,
    new ConnectionError(MISMATCH),
    new Error(MISMATCH),
  ])('rethrows %s unchanged when the decrypted and published keys match', async (error) => {
    const crypto = cryptoWith(true);
    crypto.bootstrapCrossSigning.mockRejectedValue(error);
    const { client, get, query } = withCrossSigningKeys(crypto);

    await expect(unlockWithRecoveryKey(client, 'KEY_ID', KEY)).rejects.toBe(error);
    expect(get).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(['status', 'decryption', 'keys query'])('fails closed when %s fails', async (stage) => {
    const crypto = cryptoWith(true);
    const bootstrapFailure = new TokenRefreshError(serverError);
    const checkFailure = new ConnectionError('Unable to confirm mismatch');
    crypto.bootstrapCrossSigning.mockRejectedValue(bootstrapFailure);
    const { client, get, query } = withCrossSigningKeys(crypto, {
      ...publishedKeys(),
      user_signing_keys: publishedKey('user_signing', keys.master.publicKey),
    });
    if (stage === 'status') {
      crypto.getCrossSigningStatus
        .mockResolvedValueOnce(status(true))
        .mockRejectedValueOnce(checkFailure);
    } else if (stage === 'decryption') get.mockRejectedValueOnce(checkFailure);
    else query.mockRejectedValueOnce(checkFailure);

    await expect(unlockWithRecoveryKey(client, 'KEY_ID', KEY)).rejects.toBe(bootstrapFailure);
    expect(get).toHaveBeenCalledTimes(stage === 'status' ? 0 : 3);
    expect(query).toHaveBeenCalledTimes(stage === 'keys query' ? 1 : 0);
  });

  it('does not offer repair if another published key is malformed', async () => {
    const crypto = cryptoWith(true);
    const error = new Error(MISMATCH);
    crypto.bootstrapCrossSigning.mockRejectedValue(error);
    const { client } = withCrossSigningKeys(crypto, {
      ...publishedKeys(),
      master_keys: publishedKey('master', keys.self_signing.publicKey),
      user_signing_keys: publishedKey('user_signing', 'AA'),
    });

    await expect(unlockWithRecoveryKey(client, 'KEY_ID', KEY)).rejects.toBe(error);
  });

  it("brings the SDK's copy of the backup info up to date before it loads the backup key", async () => {
    const crypto = cryptoWith(true);

    await unlockWithRecoveryKey(client(crypto), 'KEY_ID', KEY);
    expect(crypto.checkKeyBackupAndEnable.mock.invocationCallOrder[0]).toBeLessThan(
      crypto.loadSessionBackupPrivateKeyFromSecretStorage.mock.invocationCallOrder[0] as number
    );
  });

  it('loads no backup key for an account without a backup', async () => {
    vi.mocked(fetchKeyBackupVersion).mockResolvedValue(null);
    const crypto = cryptoWith(true);

    await unlockWithRecoveryKey(client(crypto), 'KEY_ID', KEY);
    expect(crypto.loadSessionBackupPrivateKeyFromSecretStorage).not.toHaveBeenCalled();
    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledWith({});
  });

  it('fails without crypto', async () => {
    await expect(
      unlockWithRecoveryKey({ getCrypto: () => undefined } as never, 'KEY_ID', KEY)
    ).rejects.toThrow(CRYPTO_NOT_FOUND);
  });
});
