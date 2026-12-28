import { useMemo } from 'react';
import type { ConversationPanel } from '../navigation/conversationPanels';
import { readRememberedPanel } from '../navigation/rememberedPanels';
import type { RoomSidePanel } from '../plugins/sidePanels';

export const usePluginPanel = (
  userId: string,
  conversation: string,
  routed: string,
  panel: ConversationPanel | null | undefined,
  panels: readonly RoomSidePanel[]
): Extract<ConversationPanel, { kind: 'plugin' }> | undefined => {
  const saved = useMemo(() => {
    const choice = readRememberedPanel(userId, conversation, routed);
    return choice && { ...choice, kind: 'plugin' as const };
  }, [userId, conversation, routed]);
  const candidate = panel === undefined ? saved : panel;
  return candidate?.kind === 'plugin' &&
    panels.some(({ id, remember }) => id === candidate.id && (panel !== undefined || remember))
    ? candidate
    : undefined;
};
