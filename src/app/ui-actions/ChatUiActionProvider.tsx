import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Atom } from 'jotai';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { resolveDestination } from '../destinations/destinationRegistry';
import { hasOpenOverlay } from '../lib/openOverlay';
import { listenForChatUiActions } from './chatUiController';
import { isAppWindowFocused } from '../lib/nativeShell';
import { type ChatUiAction, readChatUiAction } from '../matrix/protocol/chatUiProtocol';

export type ChatUiActionOptions = {
  mx: MatrixClient;
  room: Room;
  /** The thread on screen; undefined for the room's main timeline. */
  threadId?: string;
  /** Agents on these homeservers may open their UI on their own, from live requests. */
  autoOpenFromHomeservers?: readonly string[];
  /** Whether the room view can carry out an action now. */
  ready: boolean;
  /** Whether leaving the room view would lose work that is not persisted. */
  hasUnsavedWork: () => boolean;
  perform: (action: ChatUiAction) => void;
  /** Shows the conversation an action belongs to: its thread, or the room for none. */
  navigate: (threadId: string | undefined) => void;
  /** Why an action cannot run now, for its button to say; undefined when it can. */
  unavailable: (action: ChatUiAction) => string | undefined;
  /** The canvas the room's panel shows, by its request's event ID. */
  openCanvasId?: string;
  /** Set while canvases are off: a request for a text version, drafted in the canvas's thread. */
  textRequest?: TextRequest;
};

export type TextRequest = {
  offer: (threadId: string | undefined, text: string) => Atom<'empty' | 'offered' | 'busy'>;
  fill: (action: ChatUiAction, text: string) => void;
};

type ChatUiActions = {
  /** The action a message offers this viewer, read from the event as it is now. */
  read: (event: MatrixEvent) => ChatUiAction | undefined;
  unavailable: (action: ChatUiAction) => string | undefined;
  /** Runs a message's action on an explicit click, after showing its conversation. */
  activate: (event: MatrixEvent) => void;
  /** The canvas the room's panel shows, which runs nowhere else in this window. */
  openCanvasId?: string;
  textRequest?: TextRequest;
};

/** What message buttons use to run MindRoom UI requests (`io.mindroom.ui_action`). */
export const ChatUiActionContext = createContext<ChatUiActions | undefined>(undefined);

/**
 * Runs the UI actions agents request (show the computer, a canvas, a settings page, the
 * members). Rendering a request never runs it: a click does, or a live request from an allowed
 * homeserver while the app is in the foreground, for the member who asked (another member opens a
 * canvas made for someone else with its button). An action for another conversation first
 * navigates there and runs once that conversation is on screen.
 */
export const useChatUiActions = (options: ChatUiActionOptions): ChatUiActions => {
  const { mx, room, threadId, autoOpenFromHomeservers, ready } = options;
  // Callbacks of the committed render; a render that suspends or is discarded never replaces them.
  const committed = useRef(options);
  useLayoutEffect(() => {
    committed.current = options;
  });
  const [pending, setPending] = useState<ChatUiAction>();

  const run = useCallback((action: ChatUiAction, automatic = false) => {
    const current = committed.current;
    if (current.unavailable(action)) return;
    if (automatic && action.action === 'open_destination') {
      const target = resolveDestination(action.destination, action.params);
      // A live route departure cannot wait for a later render, when it might discard work.
      if (
        target.ok &&
        (target.path || target.definition.kind === 'plugin_page') &&
        (!current.ready ||
          action.threadId !== current.threadId ||
          current.hasUnsavedWork() ||
          hasOpenOverlay())
      )
        return;
    }
    if (action.threadId !== current.threadId || !current.ready) {
      setPending(action);
      if (action.threadId !== current.threadId) current.navigate(action.threadId);
      return;
    }
    current.perform(action);
  }, []);

  // A deferred action runs once its conversation is shown.
  useEffect(() => {
    if (!pending || pending.threadId !== threadId || !ready) return;
    setPending(undefined);
    const current = committed.current;
    if (!current.unavailable(pending)) current.perform(pending);
  }, [pending, ready, threadId]);

  // A room change drops whatever was waiting for the old room.
  useEffect(() => {
    setPending(undefined);
  }, [room]);

  useEffect(
    () =>
      listenForChatUiActions({
        mx,
        room,
        threadId,
        autoOpenFromHomeservers,
        onAction: (action) => run(action, true),
        isForeground: isAppWindowFocused,
      }),
    [autoOpenFromHomeservers, mx, room, run, threadId]
  );

  const read = useCallback(
    (event: MatrixEvent) => readChatUiAction(event, mx.getSafeUserId(), room),
    [mx, room]
  );
  // What a button shows follows this render; what runs on an event follows the committed one.
  const { unavailable, openCanvasId, textRequest } = options;
  const activate = useCallback(
    (event: MatrixEvent) => {
      // Membership and authority are read again now; what rendered earlier may be stale.
      const action = read(event);
      if (action) run(action);
    },
    [read, run]
  );

  return useMemo(
    () => ({ read, unavailable, activate, openCanvasId, textRequest }),
    [activate, read, unavailable, openCanvasId, textRequest]
  );
};
