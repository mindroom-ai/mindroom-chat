import { atom } from 'jotai';
import { createContext } from 'react';
import { phoneNavDrawerOpenAtom } from './phoneNavDrawer';

/** Scoped to the primary conversation while it stays mounted under a covering side panel. */
export const ParkedConversationContext = createContext(false);

/**
 * Whether a client plugin's cover hides the open room's conversation (room/ConversationCover.tsx):
 * a file dropped on it is not attached.
 */
export const conversationCoveredAtom = atom(false);

/**
 * Whether a side panel takes the open room's conversation's place (room/Room.tsx): it fills the
 * room, or covers the conversation on a phone. The conversation stays under it as it was.
 */
export const conversationBehindPanelAtom = atom(false);

/**
 * Whether the open thread's column fills the room page (room/RoomView.tsx), over the room's
 * messages and their composer, which stay as they were under it.
 */
export const conversationUnderThreadAtom = atom(false);

/**
 * Whether the open room's conversation is hidden, under a plugin's cover, behind a side panel or
 * under the thread column: the composer takes no keys and sends no typing notice, and its own
 * popovers close.
 */
export const conversationHiddenAtom = atom(
  (get) =>
    get(conversationCoveredAtom) ||
    get(conversationBehindPanelAtom) ||
    get(conversationUnderThreadAtom)
);

/**
 * Whether the open room's conversation is out of sight: a phone's navigation drawer covers the
 * page, or the conversation is hidden. Read receipts of the room's page wait meanwhile.
 */
export const conversationOutOfSightAtom = atom(
  (get) => get(phoneNavDrawerOpenAtom) || get(conversationHiddenAtom)
);
