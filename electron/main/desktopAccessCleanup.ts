import { setTimeout as delay } from 'node:timers/promises';
import type {
  DesktopAccessDeviceStatus,
  DesktopAccessHelperStatus,
} from '../../src/app/lib/desktopBridge';
import { errorMessage } from '../../src/app/lib/errorMessage';
import { isBridgeRunning, type DesktopBridgeClient } from './desktopAccessPolicy';
import { DesktopHelperError } from './desktopBridgeProcess';

const STOP_RETRY_MS = 1_000;
const SETUP_STOP_BUSY_RETRIES = 30;

export const incompleteRevoke = (message: string): DesktopHelperError =>
  new DesktopHelperError('REVOKE_INCOMPLETE', message);

const hasLiveGrant = (slot: DesktopAccessHelperStatus, key: string): boolean => {
  const shell = slot.shell.controllers[key];
  return (
    (slot.bridge.state === 'control' &&
      slot.authority.controllers[key]?.control_available === true) ||
    (slot.shell.enabled &&
      (shell?.auto_approve_until_revoked === true ||
        (shell?.auto_approve_remaining_seconds ?? 0) > 0))
  );
};

const stopAccount = async (requestStop: () => Promise<unknown>, busyRetries = 0): Promise<void> => {
  for (let retries = 0; ; retries += 1) {
    try {
      await requestStop();
      return;
    } catch (error) {
      if (!(error instanceof DesktopHelperError)) throw error;
      if (error.code === 'not_running') return;
      if (error.code !== 'busy' || retries >= busyRetries) throw error;
    }
    await delay(STOP_RETRY_MS, undefined, { ref: false });
  }
};

/** Wait for the helper's single account-stop slot without holding setup open indefinitely. */
export const drainSetupStart = (requestStop: () => Promise<unknown>): Promise<void> =>
  stopAccount(requestStop, SETUP_STOP_BUSY_RETRIES);

type PendingRevocation = {
  accountKey: string;
  attempt?: Promise<DesktopHelperError | undefined>;
  warning?: DesktopHelperError;
};

/** Owns unresolved revocation independently of saved consent and transient helper errors. */
export const createDesktopAccessCleanup = ({
  requestForAccount,
  fetchStatus,
  onRetryResolved,
}: {
  requestForAccount: (
    client: DesktopBridgeClient,
    accountKey: string,
    action: 'revoke_control' | 'revoke_shell' | 'stop',
    params?: { controller_key: string }
  ) => Promise<unknown>;
  fetchStatus: (client: DesktopBridgeClient) => Promise<DesktopAccessDeviceStatus>;
  onRetryResolved: () => void;
}) => {
  const pending = new Map<string, PendingRevocation>();

  const revokeControllerGrants = (
    client: DesktopBridgeClient,
    accountKey: string,
    controllerKey: string,
    shellEnabled: boolean
  ): Promise<DesktopHelperError | undefined> => {
    const id = JSON.stringify([accountKey, controllerKey]);
    const existing = pending.get(id)?.attempt;
    if (existing) return existing;

    const entry: PendingRevocation = { accountKey };
    pending.set(id, entry);
    const isCurrent = () => pending.get(id) === entry && client.isRunning();
    const stop = () => stopAccount(() => requestForAccount(client, accountKey, 'stop'));
    const confirmRevoked = async (): Promise<boolean> => {
      if (!isCurrent()) return false;
      // A timed-out revoke may still have reached the helper. Only a fresh status can tell.
      const fresh = await fetchStatus(client).catch(() => null);
      if (!fresh) return false;
      const slot = fresh.accounts[accountKey];
      return !slot || !isBridgeRunning(slot) || !hasLiveGrant(slot, controllerKey);
    };
    const retryStop = async (): Promise<void> => {
      while (isCurrent()) {
        // The helper admits only one account stop at a time. Retry even when it emits no new status.
        await delay(STOP_RETRY_MS, undefined, { ref: false });
        if (!isCurrent()) return;
        if (!(await confirmRevoked())) {
          if (!isCurrent()) return;
          try {
            await stop();
          } catch {
            continue;
          }
        }
        if (!isCurrent()) return;
        pending.delete(id);
        onRetryResolved();
        return;
      }
    };

    entry.attempt = (async () => {
      const params = { controller_key: controllerKey };
      const results = await Promise.allSettled([
        requestForAccount(client, accountKey, 'revoke_control', params),
        ...(shellEnabled ? [requestForAccount(client, accountKey, 'revoke_shell', params)] : []),
      ]);
      const failures = results.filter((result) => result.status === 'rejected');
      if (!failures.length || (await confirmRevoked())) return;

      const detail = failures.map(({ reason }) => errorMessage(reason)).join('; ');
      const message = `Could not confirm revocation of computer access: ${detail}`;
      if (!isCurrent()) throw incompleteRevoke(message);
      try {
        await stop();
      } catch (error) {
        const warning = incompleteRevoke(`${message} Account stop failed: ${errorMessage(error)}`);
        if (isCurrent()) {
          entry.warning = warning;
          void retryStop().catch((retryError: unknown) => {
            console.warn('[desktop access] Could not publish revocation status:', retryError);
          });
        }
        throw warning;
      }
      // The runtime is safe, but the re-pair that needed this fallback must still fail.
      return incompleteRevoke(message);
    })().finally(() => {
      if (!entry.warning && pending.get(id) === entry) pending.delete(id);
    });
    return entry.attempt;
  };

  return {
    revokeControllerGrants,
    assertPairAllowed(accountKey: string): void {
      for (const entry of pending.values()) {
        if (entry.accountKey === accountKey) {
          throw (
            entry.warning ?? incompleteRevoke('Computer access revocation is still in progress.')
          );
        }
      }
    },
    pendingWarning(): string | undefined {
      for (const entry of pending.values()) {
        if (entry.warning) return entry.warning.message;
      }
      return undefined;
    },
    reset: () => pending.clear(),
  };
};
