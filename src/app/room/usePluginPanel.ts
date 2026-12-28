import { useCallback, useEffect, useMemo } from 'react';
import { isRecord } from '../lib/isRecord';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ConversationPanel, UpdateConversationPanel } from '../navigation/conversationPanels';
import { usePluginStorage } from '../plugins/pluginStorage';
import type { RoomSidePanel } from '../plugins/sidePanels';
import type { PanelMode } from '../ui/panels/roomPanels';

const REMEMBERED = ':side-panel';
const KEY = 'conversations';
const LIMIT = 200;
type PluginPanel = Extract<ConversationPanel, { kind: 'plugin' }>;
type Remembered = [string, { id: string; request?: unknown }];

function read(stored: string | null): Remembered[] {
  try {
    const value: unknown = JSON.parse(stored ?? 'null');
    return Array.isArray(value)
      ? value.filter(
          (entry): entry is Remembered =>
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            isRecord(entry[1]) &&
            typeof entry[1].id === 'string'
        )
      : [];
  } catch {
    return [];
  }
}

export const usePluginPanel = (
  conversation: string,
  panel: ConversationPanel | null | undefined,
  update: UpdateConversationPanel,
  panels: readonly RoomSidePanel[],
  isHere: () => boolean,
  canonical: boolean
) => {
  const storage = usePluginStorage(REMEMBERED);
  const stored = panel === undefined ? storage.getItem(KEY) : null;
  const remembered = useMemo<PluginPanel | undefined>(() => {
    const entry = read(stored).find(([key]) => key === conversation)?.[1];
    return entry && panels.some(({ id, remember }) => id === entry.id && remember)
      ? { ...entry, kind: 'plugin' }
      : undefined;
  }, [conversation, panels, stored]);
  const here =
    panel?.kind === 'plugin'
      ? panels.some(({ id }) => id === panel.id)
        ? panel
        : undefined
      : remembered;
  const latest = useLatestRef({ conversation, here });
  const save = useCallback(
    (entry?: Remembered[1]) => {
      if (!canonical) return;
      const next = read(storage.getItem(KEY)).filter(([key]) => key !== conversation);
      if (entry) next.unshift([conversation, entry]);
      if (next.length) storage.setItem(KEY, JSON.stringify(next.slice(0, LIMIT)));
      else storage.removeItem(KEY);
    },
    [canonical, conversation, storage]
  );
  const show = useCallback(
    ({ id, remember }: RoomSidePanel, request?: unknown, mode?: PanelMode) => {
      if (mode === 'presentation' && latest.current.here?.id === id) return;
      update({
        kind: 'plugin',
        id,
        request,
        ...(mode === 'presentation' ? { presented: true } : {}),
      });
      if (mode !== 'presentation' && !remember) save();
    },
    [latest, save, update]
  );
  useEffect(() => {
    if (
      isHere() &&
      panel?.kind === 'plugin' &&
      !panel.presented &&
      panels.some(({ id, remember }) => id === panel.id && remember)
    )
      save({ id: panel.id, request: panel.request });
  }, [isHere, panel, panels, save]);
  const close = (id: string, mode?: PanelMode) => {
    if (here?.id !== id) return;
    update((now) => (now === undefined || now === here ? null : now));
    if (mode !== 'presentation') save();
  };
  const dismiss = () => {
    // A retiring panel can still call its dismissal callback.
    if (
      !isHere() ||
      !here ||
      latest.current.conversation !== conversation ||
      latest.current.here !== here
    )
      return;
    latest.current = { conversation, here: undefined };
    close(here.id, here.presented ? 'presentation' : 'local');
  };
  return { here, show, close, dismiss };
};
