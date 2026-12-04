import { normalizeHomeserverUrl, tryDesktopAccountKey } from './desktopAccountKey';
import type {
  DesktopAccessAccountSnapshot,
  DesktopAccessHelperStatus,
  DesktopAccessShellPending,
  DesktopAccessSnapshot,
} from './desktopBridge';

export const selectAccountSnapshot = (
  snapshot: DesktopAccessSnapshot | null,
  accountKey: string | null
): DesktopAccessAccountSnapshot | null => {
  if (!snapshot || !accountKey) return null;
  if (Object.hasOwn(snapshot.accounts ?? {}, accountKey)) {
    return snapshot.accounts[accountKey] ?? null;
  }
  const status = snapshot.status;
  if (!snapshot.supportsMultiAccount && status) {
    const { homeserver, user_id: userId } = status.pairing;
    if (homeserver && userId && tryDesktopAccountKey(homeserver, userId) === accountKey) {
      return { accountKey, homeserver, userId, status, consent: snapshot.consent };
    }
  }
  return null;
};

export const listOtherAccountSnapshots = (
  snapshot: DesktopAccessSnapshot | null,
  activeAccountKey: string | null
): DesktopAccessAccountSnapshot[] => {
  const accounts = Object.values(snapshot?.accounts ?? {});
  if (accounts.length > 0)
    return accounts.filter(({ accountKey }) => accountKey !== activeAccountKey);
  if (!snapshot || snapshot.supportsMultiAccount || !snapshot.status) return [];
  const { homeserver, user_id: userId } = snapshot.status.pairing;
  const legacyKey = tryDesktopAccountKey(homeserver, userId);
  const legacy = selectAccountSnapshot(snapshot, legacyKey);
  return legacy && legacyKey !== activeAccountKey ? [legacy] : [];
};

/** Retain device facts but expose only the requested account's settings and consent. */
export const scopeDesktopAccessSnapshot = (
  snapshot: DesktopAccessSnapshot,
  accountKey: string | null
): DesktopAccessSnapshot => {
  const account = selectAccountSnapshot(snapshot, accountKey);
  return {
    ...snapshot,
    accounts: account ? { [account.accountKey]: account } : {},
    status: account?.status ?? null,
    consent: account?.consent ?? {},
  };
};

export const listAccountStatuses = (
  snapshot: DesktopAccessSnapshot
): DesktopAccessHelperStatus[] => {
  const accounts = Object.values(snapshot.accounts ?? {});
  if (accounts.length > 0) return accounts.map(({ status }) => status);
  return !snapshot.supportsMultiAccount && snapshot.status ? [snapshot.status] : [];
};

/** The separate approval window presents one pending request at a time. */
export const selectPendingShellApproval = (
  snapshot: DesktopAccessSnapshot | null
): DesktopAccessShellPending | null => {
  if (!snapshot?.helperRunning) return null;
  for (const account of Object.values(snapshot.accounts ?? {})) {
    const pending = account.status.shell.pending;
    if (pending) {
      return {
        ...pending,
        account_key: account.accountKey,
        account_user_id: account.userId,
        account_homeserver: normalizeHomeserverUrl(account.homeserver),
      };
    }
  }
  return !snapshot.supportsMultiAccount ? (snapshot.status?.shell.pending ?? null) : null;
};

export const PRIMARY_SCREEN = 'primary-screen';
export const FULL_ACCESS_REVIEW_REQUIRED = 'FULL_ACCESS_REVIEW_REQUIRED';

export const hasSharedFullAccessCapabilities = (
  config: DesktopAccessHelperStatus['config'] | undefined
): boolean => Boolean(config?.shell_enabled && config.allowed_app_ids.includes(PRIMARY_SCREEN));

export const hasActiveControlAuthority = (snapshot: DesktopAccessSnapshot | null): boolean => {
  const status = snapshot?.status;
  if (
    snapshot?.availability !== 'available' ||
    !snapshot.helperRunning ||
    !status?.config.enabled ||
    status.bridge.state !== 'control'
  ) {
    return false;
  }
  return (
    status.authority.control_available ||
    Object.values(status.authority.controllers).some((entry) => entry.control_available)
  );
};

/** Saved Full Access consent is not a live grant. Only the paired controller's lease counts. */
export const fullAccessControlState = (
  snapshot: DesktopAccessSnapshot | null,
  controllerKey: string
): 'active' | 'paused' | null => {
  const status = snapshot?.status;
  if (
    !snapshot?.helperRunning ||
    !snapshot.permissions.gui_permissions_ready ||
    snapshot.consent[controllerKey]?.mode !== 'full' ||
    !status?.config.enabled ||
    (status.bridge.state !== 'observe_only' && status.bridge.state !== 'control')
  ) {
    return null;
  }
  const grant = status.authority.controllers[controllerKey];
  return status.bridge.state === 'control' &&
    grant?.control_available &&
    grant.control_scope === 'computer'
    ? 'active'
    : 'paused';
};
