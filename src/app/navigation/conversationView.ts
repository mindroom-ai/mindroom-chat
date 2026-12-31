import { createContext, useContext, useEffect, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom, type Atom } from 'jotai';
import { conversationHiddenAtom, conversationOutOfSightAtom } from './conversationCover';
import { phoneNavDrawerOpenAtom } from './phoneNavDrawer';
import type { ViewedPlace } from './viewedPlace';

/**
 * A conversation the page shows besides the room page's own, such as a client plugin's thread view
 * (room/ThreadView.tsx), named by a key of its own. Its composer has a reply and staged files of
 * its own, which go with the view; it is hidden while it does not show, and also out of sight
 * under a phone's navigation drawer. Without one, a timeline and its composer are the room page's.
 */
export const ConversationViewContext = createContext<string | undefined>(undefined);

const noComposerWork = atom(false);
export const createComposerWorkSignal = () => {
  const source = atom<Atom<boolean>>(noComposerWork);
  return atom(
    (get) => get(get(source)),
    (_get, set, work?: Atom<boolean>) => set(source, work ?? noComposerWork)
  );
};

/** A plugin's Reply belongs to the logical thread within its mounted pane; files stay with the pane. */
export type PluginThreadDraftView = Readonly<{ pane: string; rootId: string }>;
export type ConversationDraftView = string | PluginThreadDraftView;
export const composerFileView = (view: ConversationDraftView | undefined): string | undefined =>
  typeof view === 'object' ? view.pane : view;

/** App-owned drafts have a stable view key; the composer work signal belongs to the mounted slot. */
export const ConversationDraftViewContext = createContext<
  | {
      view?: string;
      /** A mounted pane can show several fork drafts, each with its own files. */
      forkView?: string;
      pluginThread?: PluginThreadDraftView;
      /** The current text draft of this handle, including a pending root's promotion. */
      getDraftKey?: () => string | undefined;
      composerWork: ReturnType<typeof createComposerWorkSignal>;
    }
  | undefined
>(undefined);
export const useAppThreadDraftView = (): string | undefined =>
  useContext(ConversationDraftViewContext)?.view;
export const useConversationDraftView = (): ConversationDraftView | undefined => {
  const view = useContext(ConversationViewContext);
  const draft = useContext(ConversationDraftViewContext);
  return draft?.view ?? draft?.forkView ?? draft?.pluginThread ?? view;
};
export const useComposerWork = () =>
  useContext(ConversationDraftViewContext)?.composerWork ?? noComposerWork;

/** The key of a composer's local state in `roomId`: the room ID on the room's page. */
export const composerStateKey = (
  roomId: string,
  view: ConversationDraftView | undefined
): string => (view === undefined ? roomId : JSON.stringify([roomId, view]));

/** Whether this timeline or composer is in another view than the room page's. */
export const useInConversationView = (): boolean =>
  useContext(ConversationViewContext) !== undefined;

/**
 * Each other view on screen now, with the room and thread it shows when it represents a live
 * conversation in a room: notifications and read shortcuts count those as on screen. A view lists
 * itself while it shows (room/ThreadView.tsx), and may omit `roomId` (such as a cross-room fork
 * draft) so its composer stays active without claiming a room or thread.
 */
export const shownConversationViewsAtom = atom<readonly (ViewedPlace & { view: string })[]>([]);

/** The room page's own messages while they show beside the thread's column (room/RoomView.tsx). */
export const ROOM_MESSAGES_VIEW = 'room-messages';

/** Home's ask field (shell/HomeAsk.tsx): a composer with no conversation, shown with Home. */
export const HOME_ASK_VIEW = 'home-ask';
const homeAskHiddenAtom = atom(false);

/** Lists the view `view`, optionally with `roomId` (and `threadId`), while `shown` holds. */
export const useShownConversationView = (
  shown: boolean,
  view: string,
  roomId?: string,
  threadId?: string
): void => {
  const setShownViews = useSetAtom(shownConversationViewsAtom);
  useEffect(() => {
    if (!shown) return undefined;
    const place: ViewedPlace & { view: string } = {
      view,
      ...(roomId !== undefined ? { roomId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
    };
    setShownViews((views) => [...views, place]);
    return () => setShownViews((views) => views.filter((other) => other !== place));
  }, [roomId, setShownViews, shown, threadId, view]);
};

/**
 * Whether this conversation is hidden: the room's page under a plugin's cover or behind a side
 * panel (`conversationHiddenAtom`), another view while it does not show (a folded side panel).
 */
export const useConversationHiddenAtom = (): Atom<boolean> => {
  const view = useContext(ConversationViewContext);
  return useMemo(() => {
    if (view === undefined) return conversationHiddenAtom;
    if (view === HOME_ASK_VIEW) return homeAskHiddenAtom;
    return atom((get) => !get(shownConversationViewsAtom).some((shown) => shown.view === view));
  }, [view]);
};

export const useConversationHidden = (): boolean => useAtomValue(useConversationHiddenAtom());

/**
 * The atom saying whether this conversation is out of sight (`conversationOutOfSightAtom` on the
 * room's page); another view is while it does not show (`shownConversationViewsAtom`) or a phone's
 * navigation drawer covers it.
 */
export const useConversationOutOfSightAtom = (): Atom<boolean> => {
  const view = useContext(ConversationViewContext);
  return useMemo(() => {
    if (view === undefined) return conversationOutOfSightAtom;
    if (view === HOME_ASK_VIEW) return phoneNavDrawerOpenAtom;
    return atom(
      (get) =>
        get(phoneNavDrawerOpenAtom) ||
        !get(shownConversationViewsAtom).some((shown) => shown.view === view)
    );
  }, [view]);
};
