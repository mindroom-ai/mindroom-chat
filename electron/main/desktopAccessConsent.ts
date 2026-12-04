import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDesktopAccountKey, tryDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessConsentRecord,
  DesktopAccessHelperStatus,
} from '../../src/app/lib/desktopBridge';
import { isRecord } from './desktopBridgeStatus';

const CONSENT_FILENAME = 'desktop-access-consent.json';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type DesktopAccessConsentBinding = {
  pairingId: string;
  session: { homeserver: string; userId: string; deviceId: string };
  allowedRequesterIds: string[];
  allowedAgentNames: string[];
};

export type PersistedDesktopAccessConsentRecord = DesktopAccessConsentRecord & {
  binding: DesktopAccessConsentBinding;
};

type AccountConsent = { controllers: Record<string, PersistedDesktopAccessConsentRecord> };

export type DesktopAccessConsentStore = {
  v: 3;
  managedLoginItem: boolean;
  accounts: Record<string, AccountConsent>;
};

export const consentFilePath = (userDataDir: string): string =>
  path.join(userDataDir, CONSENT_FILENAME);

export const emptyConsent = (): DesktopAccessConsentStore => ({
  v: 3,
  managedLoginItem: false,
  accounts: {},
});

const isTrimmedString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim();

const isNonEmptyAllowlist = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isTrimmedString);

const sortedUnique = (list: string[]): string[] => [...new Set(list)].sort();

const accountKeyForBinding = ({ session }: DesktopAccessConsentBinding): string | null =>
  tryDesktopAccountKey(session.homeserver, session.userId);

const parseBinding = (value: unknown): DesktopAccessConsentBinding | null => {
  if (!isRecord(value)) return null;
  const { pairingId, session, allowedRequesterIds, allowedAgentNames } = value;
  if (!isTrimmedString(pairingId)) return null;
  if (!isRecord(session)) return null;
  const { homeserver, userId, deviceId } = session;
  if (!isTrimmedString(homeserver) || !isTrimmedString(userId) || !isTrimmedString(deviceId)) {
    return null;
  }
  if (!isNonEmptyAllowlist(allowedRequesterIds) || !isNonEmptyAllowlist(allowedAgentNames)) {
    return null;
  }
  return {
    pairingId,
    session: { homeserver, userId, deviceId },
    allowedRequesterIds: sortedUnique(allowedRequesterIds),
    allowedAgentNames: sortedUnique(allowedAgentNames),
  };
};

const parseRecord = (value: unknown): PersistedDesktopAccessConsentRecord | undefined => {
  if (!isRecord(value)) return undefined;
  const { mode, grantedAt, agentName } = value;
  if (mode !== 'full' || typeof grantedAt !== 'number' || !Number.isFinite(grantedAt)) {
    return undefined;
  }
  if (agentName !== undefined && (typeof agentName !== 'string' || !agentName.trim())) {
    return undefined;
  }
  const binding = parseBinding(value.binding);
  if (!binding) return undefined;
  return { mode, grantedAt, ...(agentName !== undefined ? { agentName } : {}), binding };
};

const parseControllers = (value: unknown): AccountConsent['controllers'] | undefined => {
  if (!isRecord(value)) return undefined;
  const controllers: AccountConsent['controllers'] = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!key.trim() || FORBIDDEN_KEYS.has(key)) return undefined;
    const record = parseRecord(raw);
    if (!record) return undefined;
    controllers[key] = record;
  }
  return controllers;
};

const parseStore = (value: unknown): DesktopAccessConsentStore | undefined => {
  if (!isRecord(value) || typeof value.managedLoginItem !== 'boolean') return undefined;
  const store = { ...emptyConsent(), managedLoginItem: value.managedLoginItem };
  // V1 grants were not bound to a pairing. Only login-item ownership survives.
  if (value.v === 1) return store;
  if (value.v === 2) {
    const controllers = parseControllers(value.controllers);
    if (!controllers) return undefined;
    for (const [controllerKey, record] of Object.entries(controllers)) {
      const accountKey = accountKeyForBinding(record.binding);
      if (!accountKey) return undefined;
      const account = (store.accounts[accountKey] ??= { controllers: {} });
      account.controllers[controllerKey] = record;
    }
    return store;
  }
  if (value.v !== 3 || !isRecord(value.accounts)) return undefined;
  for (const [accountKey, account] of Object.entries(value.accounts)) {
    if (!isDesktopAccountKey(accountKey) || !isRecord(account)) return undefined;
    const controllers = parseControllers(account.controllers);
    if (!controllers) return undefined;
    if (
      Object.values(controllers).some(
        (record) => accountKeyForBinding(record.binding) !== accountKey
      )
    ) {
      return undefined;
    }
    store.accounts[accountKey] = { controllers };
  }
  return store;
};

export const loadConsent = (userDataDir: string): DesktopAccessConsentStore => {
  const target = consentFilePath(userDataDir);
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile()) return emptyConsent();
    const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
    const migrated = parseStore(parsed);
    if (!migrated) return emptyConsent();
    if (isRecord(parsed) && parsed.v === 2) {
      try {
        saveConsent(userDataDir, migrated);
      } catch {
        // A read-only store can still be migrated in memory; retry the write on a later load.
      }
    }
    return migrated;
  } catch {
    return emptyConsent();
  }
};

export const saveConsent = (userDataDir: string, store: DesktopAccessConsentStore): void => {
  const validated = parseStore(store);
  if (!validated) {
    throw new Error('Refusing to save invalid desktop access consent store.');
  }
  const target = consentFilePath(userDataDir);
  const temp = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temp, JSON.stringify(validated, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Ignore temp cleanup errors.
    }
    throw error;
  }
};

export const bindingFromStatus = (
  status: DesktopAccessHelperStatus | null,
  controllerKey: string
): DesktopAccessConsentBinding | null => {
  if (status?.config.state !== 'ready' || status.pairing.session_state === 'invalid') return null;
  if (!controllerKey.trim() || FORBIDDEN_KEYS.has(controllerKey)) return null;
  const ctrl = status.config.controllers.find((c) => c.controller_key === controllerKey);
  if (!ctrl) return null;
  const { homeserver, user_id: userId, device_id: deviceId } = status.pairing;
  const binding = parseBinding({
    pairingId: ctrl.pairing_id?.trim(),
    session: { homeserver, userId, deviceId },
    allowedRequesterIds: ctrl.allowed_requester_ids,
    allowedAgentNames: ctrl.allowed_agent_names,
  });
  return binding && accountKeyForBinding(binding) ? binding : null;
};

const sameList = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);

export const bindingsEqual = (
  expected: DesktopAccessConsentBinding,
  current: DesktopAccessConsentBinding | null
): boolean =>
  current !== null &&
  expected.pairingId === current.pairingId &&
  expected.session.homeserver === current.session.homeserver &&
  expected.session.userId === current.session.userId &&
  expected.session.deviceId === current.session.deviceId &&
  sameList(expected.allowedRequesterIds, current.allowedRequesterIds) &&
  sameList(expected.allowedAgentNames, current.allowedAgentNames);

const controllersForAccount = (
  store: DesktopAccessConsentStore,
  accountKey: string
): AccountConsent['controllers'] | undefined =>
  isDesktopAccountKey(accountKey) && Object.hasOwn(store.accounts, accountKey)
    ? store.accounts[accountKey]?.controllers
    : undefined;

const withAccountControllers = (
  store: DesktopAccessConsentStore,
  accountKey: string,
  controllers: AccountConsent['controllers']
): DesktopAccessConsentStore => {
  const accounts = { ...store.accounts };
  if (Object.keys(controllers).length > 0) accounts[accountKey] = { controllers };
  else delete accounts[accountKey];
  return { ...store, accounts };
};

export const hasAnyConsent = (store: DesktopAccessConsentStore): boolean =>
  Object.values(store.accounts).some(({ controllers }) => Object.keys(controllers).length > 0);

export const isControllerFullAccessForStatus = (
  store: DesktopAccessConsentStore,
  accountKey: string,
  status: DesktopAccessHelperStatus | null,
  controllerKey: string
): boolean => {
  const controllers = controllersForAccount(store, accountKey);
  if (
    !controllers ||
    FORBIDDEN_KEYS.has(controllerKey) ||
    !Object.hasOwn(controllers, controllerKey)
  ) {
    return false;
  }
  const record = controllers[controllerKey];
  return (
    record?.mode === 'full' &&
    accountKeyForBinding(record.binding) === accountKey &&
    bindingsEqual(record.binding, bindingFromStatus(status, controllerKey))
  );
};

export const setControllerFullAccess = (
  userDataDir: string,
  accountKey: string,
  controllerKey: string,
  options: {
    binding: DesktopAccessConsentBinding;
    agentName?: string;
    managedLoginItem?: boolean;
    now?: number;
  }
): DesktopAccessConsentStore => {
  if (!isDesktopAccountKey(accountKey)) {
    throw new Error('Invalid account key for Full Access consent.');
  }
  if (!controllerKey.trim() || FORBIDDEN_KEYS.has(controllerKey)) {
    throw new Error('Invalid controller key for Full Access consent.');
  }
  const binding = parseBinding(options.binding);
  if (!binding || accountKeyForBinding(binding) !== accountKey) {
    throw new Error('Invalid pairing binding for Full Access consent.');
  }
  const current = loadConsent(userDataDir);
  const agentName = options.agentName?.trim();
  const record: PersistedDesktopAccessConsentRecord = {
    mode: 'full',
    grantedAt: options.now ?? Date.now(),
    ...(agentName ? { agentName } : {}),
    binding,
  };
  const next = withAccountControllers(
    { ...current, managedLoginItem: options.managedLoginItem ?? current.managedLoginItem },
    accountKey,
    { ...controllersForAccount(current, accountKey), [controllerKey]: record }
  );
  saveConsent(userDataDir, next);
  return next;
};

export const setManagedLoginItem = (
  userDataDir: string,
  managedLoginItem: boolean
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  const next: DesktopAccessConsentStore = { ...current, managedLoginItem };
  saveConsent(userDataDir, next);
  return next;
};

export const clearControllerConsent = (
  userDataDir: string,
  accountKey: string,
  controllerKey: string
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  const existing = controllersForAccount(current, accountKey);
  if (!existing || !Object.hasOwn(existing, controllerKey)) return current;
  const controllers = { ...existing };
  delete controllers[controllerKey];
  const next = withAccountControllers(current, accountKey, controllers);
  saveConsent(userDataDir, next);
  return next;
};

export const clearAccountConsent = (
  userDataDir: string,
  accountKey: string
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  if (!controllersForAccount(current, accountKey)) return current;
  const next = withAccountControllers(current, accountKey, {});
  saveConsent(userDataDir, next);
  return next;
};

export const clearAllConsent = (
  userDataDir: string
): { previous: DesktopAccessConsentStore; current: DesktopAccessConsentStore } => {
  const previous = loadConsent(userDataDir);
  const current = emptyConsent();
  saveConsent(userDataDir, current);
  return { previous, current };
};

export const pruneStaleConsent = (
  userDataDir: string,
  accountKey: string,
  status: DesktopAccessHelperStatus
): {
  store: DesktopAccessConsentStore;
  pruned: boolean;
  wasManaged: boolean;
  prunedKeys: string[];
} => {
  const store = loadConsent(userDataDir);
  const wasManaged = store.managedLoginItem;
  if (status.config.state === 'invalid' || status.pairing.session_state === 'invalid') {
    return { store, pruned: false, wasManaged, prunedKeys: [] };
  }
  const existing = controllersForAccount(store, accountKey);
  const prunedKeys = Object.keys(existing ?? {}).filter(
    (key) => !isControllerFullAccessForStatus(store, accountKey, status, key)
  );
  if (prunedKeys.length === 0) return { store, pruned: false, wasManaged, prunedKeys };
  const controllers = { ...existing };
  for (const key of prunedKeys) delete controllers[key];
  const next = withAccountControllers(store, accountKey, controllers);
  saveConsent(userDataDir, next);
  return { store: next, pruned: true, wasManaged, prunedKeys };
};

export const toPublicConsentMap = (
  store: DesktopAccessConsentStore,
  accountKey: string,
  status: DesktopAccessHelperStatus | null
): Record<string, DesktopAccessConsentRecord> =>
  Object.fromEntries(
    Object.entries(controllersForAccount(store, accountKey) ?? {})
      .filter(
        ([key]) =>
          status === null || isControllerFullAccessForStatus(store, accountKey, status, key)
      )
      .map(([key, { mode, grantedAt, agentName }]) => [
        key,
        { mode, grantedAt, ...(agentName ? { agentName } : {}) },
      ])
  );
