import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { BrowserWindow, dialog } from 'electron';
import {
  DESKTOP_PROFILE_PRESETS,
  sameDesktopAccount,
  type DesktopProfilesBridge,
  type DesktopProfileRecord,
  type DesktopProfileSave,
} from '../../src/app/lib/desktopBridge';
import { handle } from './ipc';
import { createProfileIcons, validStageToken } from './profileIcons';
import {
  missing,
  PRIMARY_PROFILE,
  validAccountIdentity,
  validMoveLoginId,
  validPreset,
  validProfileAccount,
  validProfileId,
  type ProfileRegistry,
} from './profiles';

const GESTURE_WINDOW_MS = 10_000;
const noArgs = (args: unknown[]) => (args.length === 0 ? true : undefined);
const parseId = (args: unknown[]) =>
  args.length === 1 && validProfileId(args[0]) ? args[0] : undefined;
const validName = (name: unknown): name is string =>
  typeof name === 'string' && !!name.trim() && name.length <= 80;
function parseOpenAccount([input, ...extra]: unknown[]):
  Parameters<DesktopProfilesBridge['openAccount']>[0] | undefined {
  if (extra.length || !validAccountIdentity(input)) return undefined;
  const { userId, baseUrl, sourceLoginId, name, iconPng } = input as Parameters<
    DesktopProfilesBridge['openAccount']
  >[0];
  if (
    !validMoveLoginId(sourceLoginId) ||
    !validName(name) ||
    (iconPng !== undefined && !(iconPng instanceof Uint8Array))
  )
    return undefined;
  return { userId, baseUrl, sourceLoginId, name: name.trim(), iconPng };
}
function parseReportAccount([input, ...extra]: unknown[]) {
  if (extra.length) return undefined;
  if (input === null) return null;
  if (!validProfileAccount(input)) return undefined;
  const { userId, baseUrl, deviceId } = input;
  return { userId, baseUrl, deviceId };
}

function parseSave(args: unknown[]): DesktopProfileSave | undefined {
  if (args.length !== 1 || !args[0] || typeof args[0] !== 'object') return undefined;
  const { id, name, icon, openOnLaunch } = args[0] as Partial<DesktopProfileSave>;
  if (
    (id !== undefined && !validProfileId(id)) ||
    (name !== undefined && !validName(name)) ||
    (openOnLaunch !== undefined && typeof openOnLaunch !== 'boolean')
  )
    return undefined;
  if (
    icon !== undefined &&
    (!icon ||
      typeof icon !== 'object' ||
      !('preset' in icon ? validPreset(icon.preset) : validStageToken(icon.stageToken)))
  )
    return undefined;
  if (id !== undefined) return { id, name: name?.trim(), icon, openOnLaunch };
  if (name !== undefined && openOnLaunch !== undefined)
    return { name: name.trim(), icon, openOnLaunch };
  return undefined;
}

export function createDesktopProfiles(
  registry: ProfileRegistry,
  activeId: string,
  launch: (id: string, quit: boolean, openAccount?: boolean) => Promise<void>,
  onChange: () => void
) {
  const icons = createProfileIcons(registry.dir, path.join(__dirname, 'icon.png'));
  let snapshot = registry.read();
  const initialActive = snapshot.profiles.find((record) => record.id === activeId);
  if (!initialActive) throw new Error('Missing active desktop profile');
  let lastActive = initialActive;
  let gestureAt = -Infinity;
  let lastStat: string | undefined;
  let watcher: fs.FSWatcher | undefined;
  let watchedDirIno: number | undefined;
  let polling: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const stopWatching = (): void => {
    watcher?.close();
    watcher = undefined;
    watchedDirIno = undefined;
  };
  const poll = () => {
    polling ??= setInterval(refresh, 1_000).unref();
  };
  const refresh = (): void => {
    if (closed) return;
    try {
      if (!polling) {
        const dir = fs.lstatSync(registry.dir, { throwIfNoEntry: false });
        const dirIno = dir?.isDirectory() ? dir.ino : undefined;
        if (watcher && dirIno !== watchedDirIno) stopWatching();
        if (!watcher && dirIno !== undefined) {
          // Darwin FSEvents omits temporary roots, and closing those watches can hang.
          const temporary =
            process.platform === 'darwin' &&
            /^\/private\/(?:tmp|var\/folders)\//.test(fs.realpathSync(registry.dir));
          if (temporary) poll();
          else {
            try {
              const next = fs.watch(registry.dir, { persistent: false }, (_event, file) => {
                if (file && file !== 'profiles.json' && !file.startsWith('profiles.json.')) return;
                clearTimeout(timer);
                timer = setTimeout(refresh, 150);
              });
              watcher = next;
              watchedDirIno = dirIno;
              next.on('error', () => {
                if (watcher !== next) return;
                stopWatching();
                poll();
              });
            } catch {
              stopWatching();
              poll();
            }
          }
        }
      }
      const stat = fs.lstatSync(registry.file, { throwIfNoEntry: false });
      const stamp = stat ? `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}` : '';
      let recordsChanged = false;
      if (stamp !== lastStat) {
        const next = registry.read();
        lastStat = stamp;
        recordsChanged = !isDeepStrictEqual(next.profiles, snapshot.profiles);
        if (recordsChanged) {
          snapshot = next;
          lastActive = next.profiles.find((record) => record.id === activeId) ?? lastActive;
        }
      }
      if (icons.refresh() || recordsChanged) onChange();
    } catch (error) {
      if (!missing(error)) console.warn('Could not refresh desktop profiles:', error);
    }
  };
  const active = () => ({
    ...lastActive,
    image: icons.get(lastActive.icon).image,
    count: snapshot.profiles.length,
  });
  const open = async (id: string): Promise<boolean> => {
    if (!registry.read().profiles.some((profile) => profile.id === id)) return false;
    await launch(id, false);
    return true;
  };
  const register = (mainOwners: () => readonly Electron.WebContents[]): void => {
    handle('desktop:profiles-list', mainOwners, noArgs, async () => ({
      ok: true,
      value: {
        profiles: registry.read().profiles.map(({ icon, ...profile }) => ({
          ...profile,
          preset: icon.kind === 'preset' ? icon.preset : undefined,
          previewDataUrl: icons.get(icon).previewDataUrl,
          running: profile.id === activeId || registry.isProfileRunning(profile.id),
        })),
        presets: Object.fromEntries(
          DESKTOP_PROFILE_PRESETS.map((preset) => [
            preset,
            icons.get({ kind: 'preset', preset }).previewDataUrl,
          ])
        ),
      },
    }));
    handle('desktop:profiles-open', mainOwners, parseId, async (id) =>
      (await open(id)) ? { ok: true, value: undefined } : { ok: false, code: 'UNKNOWN_PROFILE' }
    );
    handle('desktop:profiles-open-account', mainOwners, parseOpenAccount, async (input) => {
      const id = registry.locked(() => {
        const latest = registry.read();
        const { profiles } = latest;
        let target =
          profiles.find(
            ({ id, account }) =>
              id !== PRIMARY_PROFILE &&
              id !== activeId &&
              account &&
              sameDesktopAccount(account, input)
          ) ??
          profiles.find(
            ({ id, moving }) =>
              id !== PRIMARY_PROFILE &&
              id !== activeId &&
              moving &&
              sameDesktopAccount(moving, input)
          );
        if (!target) {
          const id = randomUUID();
          const preset =
            DESKTOP_PROFILE_PRESETS.find(
              (preset) =>
                !profiles.some(({ icon }) => icon.kind === 'preset' && icon.preset === preset)
            ) ?? 'teal';
          let icon: DesktopProfileRecord['icon'] = { kind: 'preset', preset };
          if (input.iconPng) {
            try {
              icon = { kind: 'custom', fileName: icons.savePng(id, input.iconPng) };
            } catch {
              // An unusable picture must not stop the app from opening.
            }
          }
          target = { id, name: input.name, icon };
          profiles.push(target);
        }
        target.moving = {
          userId: input.userId,
          baseUrl: input.baseUrl,
          from: activeId,
          sourceLoginId: input.sourceLoginId,
        };
        registry.write(latest);
        return target.id;
      });
      refresh();
      await launch(id, false, true);
      return { ok: true, value: undefined };
    });
    const updateRecord = (id: string, update: (record: DesktopProfileRecord) => boolean) => {
      const result = registry.locked(() => {
        const latest = registry.read();
        const record = latest.profiles.find((row) => row.id === id);
        if (!record) return { ok: false, code: 'UNKNOWN_PROFILE' } as const;
        if (update(record)) registry.write(latest);
        return { ok: true, value: undefined } as const;
      });
      refresh();
      return result;
    };
    handle('desktop:profiles-report-account', mainOwners, parseReportAccount, async (input) => {
      // A fresh, signed-out primary has no account to clear. Taking the lock would create
      // the profiles directory just to report the implicit default record unchanged.
      if (
        input === null &&
        activeId === PRIMARY_PROFILE &&
        !fs.lstatSync(registry.dir, { throwIfNoEntry: false })
      ) {
        return { ok: true, value: undefined };
      }
      return updateRecord(activeId, (record) => {
        if (isDeepStrictEqual(record.account, input ?? undefined)) return false;
        record.account = input ?? undefined;
        return true;
      });
    });
    handle('desktop:profiles-finish-move', mainOwners, parseId, async (id) =>
      updateRecord(id, (record) => {
        if (record.moving?.from !== activeId) return false;
        delete record.moving;
        return true;
      })
    );
    handle('desktop:profiles-choose-image', mainOwners, noArgs, async (_arg, sender) => {
      const win = BrowserWindow.fromWebContents(sender);
      if (!win) return { ok: false, code: 'FORBIDDEN' };
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }],
      });
      const file = filePaths[0];
      if (canceled || !file) return { ok: true, value: null };
      try {
        return { ok: true, value: icons.stage(file) };
      } catch {
        return { ok: false, code: 'INVALID_IMAGE' };
      } finally {
        refresh();
      }
    });
    handle('desktop:profiles-save', mainOwners, parseSave, async (input) => {
      const result = registry.locked(() => {
        const latest = registry.read();
        const id = input.id ?? randomUUID();
        const previous = latest.profiles.find((profile) => profile.id === id);
        const baseline = input.id === undefined ? input : previous;
        if (!baseline) return { ok: false, code: 'UNKNOWN_PROFILE' } as const;
        let icon: DesktopProfileRecord['icon'] = previous?.icon ?? {
          kind: 'preset',
          preset: 'teal',
        };
        let consumeStage: (() => void) | undefined;
        if (input.icon) {
          if ('preset' in input.icon) icon = { kind: 'preset', preset: input.icon.preset };
          else {
            try {
              const { fileName, consume } = icons.promote(id, input.icon.stageToken);
              icon = { kind: 'custom', fileName };
              consumeStage = consume;
            } catch {
              return { ok: false, code: 'INVALID_IMAGE' } as const;
            }
          }
        }
        const profile = {
          id,
          name: input.name ?? baseline.name,
          icon,
          account: previous?.account,
          moving: previous?.moving,
          openOnLaunch: id !== PRIMARY_PROFILE && (input.openOnLaunch ?? baseline.openOnLaunch),
        };
        const profiles = previous
          ? latest.profiles.map((record) => (record.id === id ? profile : record))
          : [...latest.profiles, profile];
        registry.write({ ...latest, profiles });
        consumeStage?.();
        icons.prune(profiles);
        return { ok: true, value: id } as const;
      });
      refresh();
      return result;
    });
    handle('desktop:profiles-remove', mainOwners, parseId, async (id) => {
      if (Date.now() - gestureAt > GESTURE_WINDOW_MS) return { ok: false, code: 'NO_USER_GESTURE' };
      gestureAt = -Infinity;
      const code = registry.remove(id, activeId, icons.prune);
      refresh();
      return code ? { ok: false, code } : { ok: true, value: undefined };
    });
  };

  let reopenIds: string[] = [];
  const closeSecondaries = async (): Promise<boolean> => {
    const running = registry.runningSecondaries();
    if (!running.length) return true;
    const registered = new Set(registry.read().profiles.map(({ id }) => id));
    // A quit request uses normal profile selection. Never bypass it for an unlisted profile.
    if (running.some(({ id, pid }) => pid === null || !registered.has(id))) return false;
    reopenIds = running.map(({ id }) => id);
    // Wait for all requests and let native teardown release the owners before rollback.
    const requests = await Promise.allSettled(reopenIds.map(async (id) => launch(id, true)));
    for (let i = 0; i < 15 && registry.runningSecondaries().length; i += 1) await delay(200);
    const failed = requests.find(({ status }) => status === 'rejected');
    if (failed?.status === 'rejected')
      throw new Error('Could not request secondary shutdown', { cause: failed.reason });
    return registry.runningSecondaries().length === 0;
  };
  const reopenSecondaries = async (): Promise<void> => {
    if (reopenIds.length) registry.takeReopenAfterUpdate();
    await Promise.all(
      reopenIds.splice(0).map(async (id) => {
        try {
          if (!registry.isProfileRunning(id)) await open(id);
        } catch (error) {
          console.warn('[desktop profiles] Could not reopen profile:', error);
        }
      })
    );
  };

  return {
    active,
    noteGesture: () => {
      gestureAt = Date.now();
    },
    open,
    register,
    refresh,
    closeSecondaries,
    saveReopenAfterUpdate: () => registry.saveReopenAfterUpdate(reopenIds),
    reopenSecondaries,
    menu: () => ({ activeId, records: snapshot.profiles }),
    close: () => {
      closed = true;
      stopWatching();
      clearTimeout(timer);
      clearInterval(polling);
    },
  };
}
