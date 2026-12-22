import { isRecord } from '../lib/isRecord';
import type { RoamingSettings } from './roamingSettings';

/** The revision a write stored, the account content it read, and the edits it applied. */
export type RoamingSettingsWrite = {
  rev: string;
  baseRev: unknown;
  base: Record<string, unknown>;
  patch: Partial<RoamingSettings>;
};

type WatchedWrite = RoamingSettingsWrite & { at: number };

const GUARD_MS = 30_000;
const MAX_REDOS = 3;

/**
 * Watches this binding's confirmed writes for stale overwrites. It suggests edits to restore;
 * the binding decides how to save them alongside any newer pending edits.
 */
export const createRoamingSettingsWriteGuard = () => {
  let recent: WatchedWrite[] = [];
  const redos = new Map<string, number>();

  return {
    record(write: RoamingSettingsWrite): void {
      recent.push({ ...write, at: Date.now() });
    },

    undoneEdits(content: unknown, onlyRev?: string): Partial<RoamingSettings> {
      const now = Date.now();
      recent = recent.filter((write) => now - write.at <= GUARD_MS);
      if (recent.length === 0) redos.clear();

      const incoming = isRecord(content) ? content : {};
      const undone: Record<string, unknown> = {};
      recent.forEach(({ rev, baseRev, base, patch }) => {
        if (onlyRev !== undefined && rev !== onlyRev) return;
        const sawThisWrite = incoming.rev === rev || incoming.base_rev === rev;
        const readItsBase = incoming.base_rev === baseRev || incoming.rev === baseRev;
        if (sawThisWrite || !readItsBase) return;
        Object.entries(patch).forEach(([key, value]) => {
          const count = redos.get(key) ?? 0;
          if (Object.is(incoming[key], value) || !Object.is(incoming[key], base[key])) return;
          if (count >= MAX_REDOS) return;
          redos.set(key, count + 1);
          undone[key] = value;
        });
      });
      return undone;
    },
  };
};
