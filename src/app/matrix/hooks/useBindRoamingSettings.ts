import { useEffect } from 'react';
import { useStore } from 'jotai';
import {
  ClientEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type SyncStateData,
} from 'matrix-js-sdk';
import { listSessions } from '../session/sessions';
import { isRecord } from '../../lib/isRecord';
import { randomUuid } from '../../lib/randomUuid';
import { DEFAULT_SETTINGS, getSettings } from '../../preferences/settings';
import {
  ROAMING_SETTINGS_EVENT_TYPE,
  type RoamingSettings,
  forgetOrphanedPendingRoamingSettings,
  loadPendingRoamingSettings,
  mergeRoamingSettings,
  pendingRoamingSettingsAtom,
  pendingRoamingSettingsKey,
  readRoamingSettings,
  remainingRoamingEdits,
  roamingAccountContentAtom,
  roamingMigration,
  savePendingRoamingSettings,
  unconfirmedRoamingEdits,
} from '../../preferences/roamingSettings';
import {
  createRoamingSettingsWriteGuard,
  type RoamingSettingsWrite,
} from '../../preferences/roamingSettingsWriteGuard';

type Store = ReturnType<typeof useStore>;

const contentOf = (mx: MatrixClient): unknown =>
  mx.getAccountData(ROAMING_SETTINGS_EVENT_TYPE as never)?.getContent();

const writes = new WeakMap<MatrixClient, Promise<RoamingSettingsWrite | null | undefined>>();

/**
 * Stores the patch `makePatch` computes from the account's content right before the write, over
 * that content, after any earlier write of this client. While sync is Prepared or Syncing,
 * `getAccountDataFromServer` answers from the client's copy, the content sync last delivered, and
 * asks the homeserver only in other sync states; so a change another device stored that sync has
 * not brought yet is missing and gets patched over. The stored content gets a new `rev` and names
 * the one it patched in `base_rev`. Resolves the write once the SDK's `setAccountData` does: its
 * request succeeded and sync delivered roaming settings since the call, whoever wrote them.
 * Resolves `null` for an empty patch (nothing written), and `undefined` without writing when the
 * stored content has a later version.
 */
const writeRoamingSettings = (
  mx: MatrixClient,
  makePatch: (content: unknown) => Partial<RoamingSettings>
): Promise<RoamingSettingsWrite | null | undefined> => {
  const task = (writes.get(mx) ?? Promise.resolve(null))
    .catch(() => undefined)
    .then(async () => {
      const content: unknown = await mx.getAccountDataFromServer(
        ROAMING_SETTINGS_EVENT_TYPE as never
      );
      const patch = makePatch(content);
      if (Object.keys(patch).length === 0) return null;
      const next = mergeRoamingSettings(content, patch);
      if (!next) return undefined;
      const base = isRecord(content) ? content : {};
      const rev = randomUuid();
      const baseRev = base.rev ?? null;
      const stored = { ...next, rev, base_rev: baseRev };
      await mx.setAccountData(ROAMING_SETTINGS_EVENT_TYPE as never, stored as never);
      return { rev, baseRev, base, patch };
    });
  writes.set(mx, task);
  return task;
};

/** A sync the homeserver answered just now, not one replayed from this device's cache. */
const isLive = (state: SyncState | null, data: SyncStateData | null | undefined): boolean =>
  (state === SyncState.Prepared || state === SyncState.Syncing) && !data?.fromCache;

/**
 * Binds the roaming settings of `mx`'s account in `store` and keeps the account's copy current;
 * returns the function that stops it.
 * - Seeds the account's content and this login's saved pending edits, and follows the content
 *   through sync.
 * - Sends while sync reaches the homeserver: on start, on each reconnect, and after each edit.
 *   Each write patches over the content of that moment. It holds the pending edits the account
 *   lacks and, once per session, the device values the account lacks (`roamingMigration`).
 * - A sent edit leaves pending once written, unless it changed meanwhile. A failed write keeps
 *   everything for the next reconnect or edit.
 * - Account data has no compare-and-swap: two devices that write at the same moment both patch
 *   the content from before either write, and the later write undoes the earlier one's edits.
 *   For half a minute after a write, incoming content whose writer read the content this write
 *   replaced (its `base_rev`, or an older client's copied `rev`, is that content's) puts this
 *   write's edits that it set back to their old value into pending again, and they are sent
 *   again, up to the guard's retry limit. The sync that confirms a write can already contain
 *   a stale overwrite, so confirmation also checks that write against the latest synced content.
 *   A writer that saw this write changed what it changed on purpose. Other incoming account
 *   data never causes a write.
 */
export const bindRoamingSettings = (mx: MatrixClient, store: Store): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  const storageKey = userId && deviceId ? pendingRoamingSettingsKey(userId, deviceId) : undefined;
  const logins = listSessions().map((session) =>
    pendingRoamingSettingsKey(session.userId, session.deviceId)
  );
  forgetOrphanedPendingRoamingSettings(storageKey ? [...logins, storageKey] : logins);
  store.set(roamingAccountContentAtom, contentOf(mx));
  store.set(pendingRoamingSettingsAtom, {
    storageKey,
    values: storageKey ? loadPendingRoamingSettings(storageKey) : {},
  });

  let bound = true;
  let online = isLive(mx.getSyncState(), mx.getSyncStateData());
  let migrated = false;
  let flushing = false;
  let again = false;
  const writeGuard = createRoamingSettingsWriteGuard();

  /** This login's pending edits; undefined once the store holds another account's or none. */
  const ownPending = (): Partial<RoamingSettings> | undefined => {
    const pending = store.get(pendingRoamingSettingsAtom);
    return storageKey !== undefined && pending.storageKey === storageKey
      ? pending.values
      : undefined;
  };

  /** Drops unchanged sent edits and restores undone edits without overriding newer ones. */
  const reconcilePending = (
    sent: Partial<RoamingSettings>,
    undone: Partial<RoamingSettings>
  ): void => {
    const pending = ownPending();
    if (!pending || storageKey === undefined) return;
    const remaining = remainingRoamingEdits(pending, sent);
    if (
      Object.keys(remaining).length === Object.keys(pending).length &&
      !Object.keys(undone).length
    )
      return;
    const values = { ...undone, ...remaining };
    store.set(pendingRoamingSettingsAtom, { storageKey, values });
    savePendingRoamingSettings(storageKey, values);
  };

  const flush = (): void => {
    const pending = ownPending();
    if (!bound || !online || !pending) return;
    if (flushing) {
      again = true;
      return;
    }
    if (migrated && Object.keys(pending).length === 0) return;
    flushing = true;
    let sent: Partial<RoamingSettings> = {};
    void writeRoamingSettings(mx, (content) => {
      if (!bound) return {};
      // What happens from here on may be missing from this write, so it asks for another.
      again = false;
      const account = readRoamingSettings(content);
      sent = ownPending() ?? {};
      const migration = migrated ? {} : roamingMigration(account, getSettings(), DEFAULT_SETTINGS);
      return { ...migration, ...unconfirmedRoamingEdits(sent, account) };
    })
      .then((written) => {
        if (written === undefined || !bound) return;
        migrated = true;
        if (written) writeGuard.record(written);
        // Earlier writes have already been checked by the account-data listener.
        reconcilePending(sent, written ? writeGuard.undoneEdits(contentOf(mx), written.rev) : {});
      })
      .catch(() => undefined)
      .finally(() => {
        flushing = false;
        if (again) flush();
      });
  };

  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData): void => {
    const live = isLive(state, data);
    const reconnected = live && !online;
    online = live;
    if (reconnected) flush();
  };
  const onAccountData = (event: MatrixEvent): void => {
    if (event.getType() === ROAMING_SETTINGS_EVENT_TYPE) {
      const content: unknown = event.getContent();
      reconcilePending({}, writeGuard.undoneEdits(content));
      store.set(roamingAccountContentAtom, content);
    }
  };
  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.AccountData, onAccountData);
  const stopWatchingEdits = store.sub(pendingRoamingSettingsAtom, flush);
  flush();

  return () => {
    bound = false;
    stopWatchingEdits();
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.AccountData, onAccountData);
  };
};

/** Binds the roaming settings of the client's account for as long as the client stays. */
export const useBindRoamingSettings = (mx: MatrixClient): void => {
  const store = useStore();
  useEffect(() => bindRoamingSettings(mx, store), [mx, store]);
};
