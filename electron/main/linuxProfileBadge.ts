import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, checkDirectory, missing, pidIsLive, processStartId } from './profiles';

export function createLinuxProfileBadge(primaryDir: string, publish: (count: number) => void) {
  // Keep badge bookkeeping independent of the registry, which may not exist or be readable.
  const dir = path.join(primaryDir, 'profile-badges');
  const ownFile = path.join(dir, `${process.pid}.json`);
  const startedAt = Date.now();
  let local: number | undefined;
  let published: number | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const refresh = (): void => {
    try {
      let publisher: { pid: number; startedAt: number } | undefined;
      let total = 0;
      for (const name of fs.readdirSync(dir)) {
        if (!/^\d+\.json$/.test(name)) continue;
        const pid = Number(name.slice(0, -5));
        if (pid <= 0 || pid > 0x7fffffff) continue;
        const file = path.join(dir, name);
        if (!pidIsLive(pid)) {
          fs.rmSync(file, { force: true });
          continue;
        }
        try {
          const badge = JSON.parse(fs.readFileSync(file, 'utf8')) as {
            startId?: unknown;
            startedAt?: unknown;
            count?: unknown;
          } | null;
          const { startId, startedAt, count } = badge ?? {};
          if (typeof startId === 'string' && startId) {
            let stale: boolean;
            try {
              stale = processStartId(pid) !== startId;
            } catch {
              stale = !pidIsLive(pid);
            }
            if (stale) {
              fs.rmSync(file, { force: true });
              continue;
            }
          }
          if (
            typeof startedAt !== 'number' ||
            !Number.isFinite(startedAt) ||
            typeof count !== 'number' ||
            !Number.isSafeInteger(count) ||
            count < 0
          )
            continue;
          total += count;
          if (
            !publisher ||
            startedAt < publisher.startedAt ||
            (startedAt === publisher.startedAt && pid < publisher.pid)
          ) {
            publisher = { pid, startedAt };
          }
        } catch {
          // A profile may have removed its contribution while quitting.
        }
      }
      // One live sender publishes to the shared .desktop ID. Polling also hands off the badge
      // when the previous sender crashes or exits, without depending on registry changes.
      if (closed ? !publisher : publisher?.pid === process.pid) {
        const count = Math.min(total, 0x7fffffff);
        if (count !== published) publish(count);
        published = count;
      } else {
        published = undefined;
      }
    } catch (error) {
      if (!missing(error)) console.warn('[desktop badge] Could not read profile counts:', error);
    }
  };

  return {
    set(count: number): void {
      if (closed) return;
      const n = Math.min(count, 0x7fffffff);
      try {
        if (local !== n) {
          checkDirectory(dir);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          atomicWrite(
            ownFile,
            JSON.stringify({ count: n, startedAt, startId: processStartId(process.pid) })
          );
          local = n;
        }
        timer ??= setInterval(refresh, 1_000).unref();
        refresh();
      } catch (error) {
        console.warn('[desktop badge] Could not save profile count:', error);
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (local === undefined) return;
      try {
        fs.rmSync(ownFile, { force: true });
        refresh();
      } catch (error) {
        console.warn('[desktop badge] Could not remove profile count:', error);
      }
    },
  };
}
