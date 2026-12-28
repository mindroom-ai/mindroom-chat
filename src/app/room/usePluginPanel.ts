import { useMemo } from 'react';
import type { ConversationPanel } from '../navigation/conversationPanels';
import { readRememberedPanel, rememberedPanelSnapshot } from '../navigation/rememberedPanels';
import type { RoomSidePanel } from '../plugins/sidePanels';

export const usePluginPanel = (
  userId: string,
  conversation: string,
  routed: string,
  panel: ConversationPanel | null | undefined,
  panels: readonly RoomSidePanel[]
) => {
  const snapshot = panel === undefined ? rememberedPanelSnapshot(userId) : null;
  return useMemo<Extract<ConversationPanel, { kind: 'plugin' }> | undefined>(() => {
    if (panel?.kind === 'plugin')
      return panels.some(({ id }) => id === panel.id) ? panel : undefined;
    const saved = readRememberedPanel(snapshot, conversation, routed);
    if (saved && panels.some(({ id, remember }) => id === saved.id && remember))
      return { ...saved, kind: 'plugin' };
    return undefined;
  }, [conversation, panel, panels, routed, snapshot]);
};
