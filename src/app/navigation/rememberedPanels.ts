import { isRecord } from '../lib/isRecord';
import { pluginStorageFor, type PluginStorage } from '../matrix/session/pluginStorage';

const KEY = 'conversations';
type Choice = { id: string; request?: unknown };
type Entry = [string, Choice];
const storageFor = (userId: string) => pluginStorageFor(userId, ':side-panel');
const read = (saved: string | null): Entry[] => {
  try {
    const value: unknown = JSON.parse(saved ?? 'null');
    return Array.isArray(value)
      ? value.filter(
          (entry): entry is Entry =>
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            isRecord(entry[1]) &&
            typeof entry[1].id === 'string'
        )
      : [];
  } catch {
    return [];
  }
};
const write = (storage: PluginStorage, entries: Entry[]) => {
  if (entries.length) storage.setItem(KEY, JSON.stringify(entries.slice(0, 200)));
  else storage.removeItem(KEY);
};

export const rememberedPanelSnapshot = (userId: string) => storageFor(userId).getItem(KEY);

export function readRememberedPanel(saved: string | null, key: string, routed: string) {
  const entries = read(saved);
  return (entries.find(([id]) => id === key) ?? entries.find(([id]) => id === routed))?.[1];
}

/** A local panel choice replaces both names of this conversation, even before a pending move. */
export function saveRememberedPanel(userId: string, key: string, routed: string, choice?: Choice) {
  const storage = storageFor(userId);
  const entries = read(storage.getItem(KEY));
  const next = entries.filter(([id]) => id !== key && id !== routed);
  if (choice) next.unshift([key, choice]);
  if (choice || next.length !== entries.length) write(storage, next);
}

export function moveRememberedPanel(userId: string, from: string, to: string, occupied: boolean) {
  const storage = storageFor(userId);
  const entries = read(storage.getItem(KEY));
  if (!entries.some(([key]) => key === from)) return;
  const keepTarget = occupied || entries.some(([key]) => key === to);
  write(
    storage,
    entries.flatMap((entry): Entry[] =>
      entry[0] !== from ? [entry] : keepTarget ? [] : [[to, entry[1]]]
    )
  );
}
