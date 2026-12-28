import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ClientEvent,
  Direction,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { createSessionId } from '../matrix/session/sessions';
import { isRecord } from '../lib/isRecord';
import { isEventOrderedAfter } from '../matrix/room';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { isTrustedMindroomAgent, subscribeAgentTrust } from '../matrix/protocol/agentTrustStore';
import {
  CHAT_UI_ACTION_KEY,
  readCanvasEdit,
  readCanvasNoticeRevision,
  readCanvasVersion,
  readChatUiAction,
  readReplyId,
} from '../matrix/protocol/chatUiProtocol';
import {
  type CanvasListEntry,
  forgetCanvas,
  isComputerShown,
  listCanvases,
  recordCanvas,
  recordCanvasUpdate,
  recordComputerShown,
  replaceDeletedVersion,
  subscribeCanvasList,
} from './canvasIndexStore';
import { matchesEnum } from '../lib/matchesEnum';

export const canvasSessionId = (mx: MatrixClient): string =>
  createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());

// Keep the local record when trust is lost: the event may no longer be loaded when trust returns.
export const isTrustedCanvasEntry = (mx: MatrixClient, entry: CanvasListEntry): boolean =>
  isTrustedMindroomAgent(entry.agentUserId, mx.getSafeUserId(), mx.getRoom?.(entry.roomId));

/**
 * Lists a canvas this user can open, applies an update of a listed one, forgets a deleted one, or
 * notes a conversation where an agent showed the computer; other events are ignored. Updates and
 * deletions can arrive long after their canvas left memory, where no timeline takes them, so they
 * are applied to the listed entry.
 */
export const recordCanvasEvent = (
  mx: MatrixClient,
  event: MatrixEvent
): Promise<void> | undefined => {
  const sender = event.getSender();
  const eventId = event.getId();
  if (!sender || !eventId?.startsWith('$')) return undefined;
  // Only deletions that may be of a canvas reach the store: agents delete a reaction after every reply.
  // A deleted encrypted event has lost its decrypted type, also by the time its deletion arrives.
  const maybeCanvas = (deleted: MatrixEvent) =>
    (matchesEnum(deleted.getType(), EventType.RoomMessage) || deleted.isEncrypted()) &&
    isTrustedMindroomAgent(
      deleted.getSender(),
      mx.getSafeUserId(),
      mx.getRoom(deleted.getRoomId())
    );
  // A canvas can also turn up already deleted, in history loaded after a missed deletion.
  if (event.isRedacted()) return maybeCanvas(event) ? forgetDeleted(mx, eventId) : undefined;
  if (event.isRedaction()) {
    const redacted = event.event.redacts ?? event.getContent().redacts;
    if (typeof redacted !== 'string') return undefined;
    const target = mx.getRoom(event.getRoomId())?.findEventById(redacted);
    return !target || maybeCanvas(target) ? forgetDeleted(mx, redacted) : undefined;
  }
  const content = event.getOriginalContent<Record<string, unknown>>();
  const relation = event.getRelation();
  if (relation?.rel_type === RelationType.Replace) {
    const newContent = content['m.new_content'];
    const data = isRecord(newContent) ? newContent[CHAT_UI_ACTION_KEY] : undefined;
    // Only canvas updates reach the store; agents stream many other edits.
    if (!relation.event_id || !isRecord(data)) {
      return undefined;
    }
    // The panel's rule for an update, held against the authority the listed request carries.
    const versionFor = (known: CanvasListEntry) => {
      if (!isTrustedCanvasEntry(mx, known)) return undefined;
      const version = readCanvasEdit(event, known.agentUserId, {
        version: 1,
        action: 'show_canvas',
        // A row listed before the list took other members' canvases has none: it was this user's.
        requester_id: known.requesterId ?? mx.getSafeUserId(),
        agent_user_id: known.agentUserId,
        room_id: known.roomId,
        thread_id: known.threadId ?? null,
        ...(known.shared ? { share_state: true } : {}),
        ...(known.inline ? { inline: true } : {}),
        reply_id: known.replyId,
      });
      return version && { title: version.canvas.title, revisionId: version.revisionEventId };
    };
    return recordCanvasUpdate(
      canvasSessionId(mx),
      relation.event_id,
      event.getTs(),
      versionFor,
      (known) => recoverInline(mx, known, event),
      data.action === 'show_canvas' && data.inline === true && !!readReplyId(data.reply_id)
    );
  }
  const data = content[CHAT_UI_ACTION_KEY];
  if (!isRecord(data)) return undefined;
  if (data.action === 'show_computer') {
    const room = mx.getRoom(event.getRoomId());
    const action = room ? readChatUiAction(event, mx.getSafeUserId(), room) : undefined;
    return room && action?.action === 'show_computer'
      ? recordComputerShown(canvasSessionId(mx), room.roomId, action.threadId)
      : undefined;
  }
  const entry = readCanvasEntry(mx, event);
  return entry && recordCanvas(canvasSessionId(mx), entry);
};

const inlineAuthority = ({ inline, replyId }: { inline?: true; replyId?: string }) => ({
  inline: !!inline,
  ...(replyId ? { replyId } : {}),
});

/** The row for a canvas request this user can open, at the version it shows. */
const readCanvasEntry = (mx: MatrixClient, event: MatrixEvent): CanvasListEntry | undefined => {
  const room = mx.getRoom(event.getRoomId());
  const action = room ? readChatUiAction(event, mx.getSafeUserId(), room) : undefined;
  if (!room || action?.action !== 'show_canvas') return undefined;
  const shown = action.revisionEventId === action.eventId ? event : event.replacingEvent();
  return {
    canvasId: action.eventId,
    roomId: room.roomId,
    ...(action.threadId ? { threadId: action.threadId } : {}),
    agentUserId: action.agentUserId,
    requesterId: action.requesterId,
    title: action.canvas.title,
    revisionId: action.revisionEventId,
    createdTs: event.getTs(),
    updatedTs: shown?.getTs() ?? event.getTs(),
    shared: !!action.shareState,
    ...inlineAuthority(action),
  };
};

const recoverInline = async (mx: MatrixClient, known: CanvasListEntry, edit: MatrixEvent) => {
  const room = mx.getRoom(edit.getRoomId());
  if (
    room?.roomId !== known.roomId ||
    edit.getSender() !== known.agentUserId ||
    !isTrustedCanvasEntry(mx, known)
  ) {
    return undefined;
  }
  try {
    let original = room.findEventById(known.canvasId);
    if (!original) {
      // A detached copy can be decrypted without re-emitting the original as a live arrival.
      const raw = await mx.fetchRoomEvent(room.roomId, known.canvasId);
      original = new MatrixEvent({ room_id: room.roomId, ...raw });
    }
    await mx.decryptEventIfNeeded(original);
    const action = readChatUiAction(original, mx.getSafeUserId(), room);
    return action?.action === 'show_canvas' &&
      action.eventId === known.canvasId &&
      action.agentUserId === known.agentUserId
      ? inlineAuthority(action)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * A deleted canvas leaves the list; a deleted update that a row shows falls back to the canvas's
 * surviving version (Element can remove one version from a message's edit history).
 */
const forgetDeleted = async (mx: MatrixClient, deletedId: string): Promise<void> => {
  const sessionId = canvasSessionId(mx);
  await forgetCanvas(sessionId, deletedId);
  const shown = (await listCanvases(sessionId)).find((entry) => entry.revisionId === deletedId);
  const room = shown && mx.getRoom(shown.roomId);
  const canvas = room ? await loadCanvasEvent(mx, room, shown.canvasId) : undefined;
  const entry = canvas && readCanvasEntry(mx, canvas);
  // Only while the row still shows the deleted version: a newer update or a deletion may have
  // come in while the canvas loaded.
  if (entry) await replaceDeletedVersion(sessionId, deletedId, entry);
};

/**
 * Reads the index now and again after each burst of writes: sync can write many entries at once.
 * A failed read keeps the last value; returns the stop function.
 */
export const watchCanvasIndex = <T>(
  read: () => Promise<T>,
  onValue: (value: T) => void,
  trustClient?: MatrixClient,
  onError?: () => void
): (() => void) => {
  let alive = true;
  let timer: number | undefined;
  const load = () => {
    read().then(
      (value) => {
        if (alive) onValue(value);
      },
      () => {
        if (alive) onError?.();
      }
    );
  };
  load();
  const schedule = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(load, 100);
  };
  const unsubscribe = subscribeCanvasList(schedule);
  const stopTrust = trustClient ? subscribeAgentTrust(schedule, trustClient) : undefined;
  return () => {
    alive = false;
    window.clearTimeout(timer);
    unsubscribe();
    stopTrust?.();
  };
};

const NO_CANVASES: CanvasListEntry[] = [];

/** The one key rules for a conversation (`threadId` undefined: the room's main timeline). */
const conversationKey = (sessionId: string, roomId: string, threadId: string | undefined) =>
  `${sessionId}\n${roomId}\n${threadId ?? ''}`;

/**
 * What the index says about one conversation, read again after each burst of writes. Another
 * conversation's answer is not this one's while the read is on its way, and an answer equal to the
 * one held changes nothing, so a write elsewhere in the index does not render the room again.
 * `read` and `same` must be module-level functions.
 */
function useConversationIndex<T>(
  mx: MatrixClient,
  roomId: string,
  threadId: string | undefined,
  read: (sessionId: string, roomId: string, threadId: string | undefined) => Promise<T>,
  same: (held: T, read: T) => boolean,
  fallback: T
): T | undefined {
  const sessionId = canvasSessionId(mx);
  const key = conversationKey(sessionId, roomId, threadId);
  const [found, setFound] = useState<{ key: string; value: T }>();
  useEffect(
    () =>
      watchCanvasIndex(
        () => read(sessionId, roomId, threadId),
        (value) =>
          setFound((held) =>
            held?.key === key && same(held.value, value) ? held : { key, value }
          ),
        undefined,
        () => setFound((held) => (held?.key === key ? held : { key, value: fallback }))
      ),
    [key, sessionId, roomId, threadId, read, same, fallback]
  );
  return found?.key === key ? found.value : undefined;
}

const readConversationCanvases = async (
  sessionId: string,
  roomId: string,
  threadId: string | undefined
): Promise<CanvasListEntry[]> =>
  (await listCanvases(sessionId))
    .filter((entry) => entry.roomId === roomId && entry.threadId === threadId)
    .sort((a, b) => b.updatedTs - a.updatedTs);

// Only what the header shows decides whether a list changed.
const sameCanvases = (held: CanvasListEntry[], read: CanvasListEntry[]): boolean =>
  held.length === read.length &&
  held.every(
    (entry, index) =>
      entry.canvasId === read[index]!.canvasId &&
      entry.revisionId === read[index]!.revisionId &&
      entry.updatedTs === read[index]!.updatedTs &&
      entry.title === read[index]!.title
  );

/** This conversation's canvases (`threadId` undefined: the room's main timeline), newest update first. */
export function useConversationCanvases(
  mx: MatrixClient,
  roomId: string,
  threadId: string | undefined
): CanvasListEntry[] | undefined {
  const entries = useConversationIndex(
    mx,
    roomId,
    threadId,
    readConversationCanvases,
    sameCanvases,
    NO_CANVASES
  );
  const trustVersion = useAgentTrustVersion(roomId);
  return useMemo(() => {
    void trustVersion;
    return entries?.length ? entries.filter((entry) => isTrustedCanvasEntry(mx, entry)) : entries;
  }, [entries, mx, trustVersion]);
}

const readComputerShown = (sessionId: string, roomId: string, threadId: string | undefined) =>
  isComputerShown(sessionId, roomId, threadId);

const sameBoolean = (held: boolean, read: boolean): boolean => held === read;

/** Whether an agent showed the computer in this conversation. */
export function useComputerShown(
  mx: MatrixClient,
  roomId: string,
  threadId: string | undefined
): boolean {
  return useConversationIndex(mx, roomId, threadId, readComputerShown, sameBoolean, false) ?? false;
}

// The last answer per session: a remounted sidebar starts from it instead of popping the button in.
const listedBySession = new Map<string, boolean>();

/** Whether this session lists any canvas, kept current as the list changes. */
export function useHasListedCanvases(mx: MatrixClient): boolean {
  const sessionId = canvasSessionId(mx);
  const [listed, setListed] = useState<{ sessionId: string; value: boolean }>();
  useEffect(
    () =>
      watchCanvasIndex(
        async () => {
          const value = (await listCanvases(sessionId)).some((entry) =>
            isTrustedCanvasEntry(mx, entry)
          );
          listedBySession.set(sessionId, value);
          return value;
        },
        (value) =>
          setListed((held) =>
            held?.sessionId === sessionId && held.value === value ? held : { sessionId, value }
          ),
        mx
      ),
    [mx, sessionId]
  );
  return listed?.sessionId === sessionId ? listed.value : (listedBySession.get(sessionId) ?? false);
}

/**
 * Keeps the Canvases page's list current with every canvas this client sees, and notes the
 * conversations where an agent showed its computer, on any route. Runs while canvases or computers are on.
 */
export function useCanvasIndexRecorder(mx: MatrixClient, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const onEvent = (event: MatrixEvent) => {
      recordCanvasEvent(mx, event)?.catch(() => undefined);
    };
    const replayRoom = (room: Room, record: (event: MatrixEvent) => void) => {
      room.getLiveTimeline().getEvents().forEach(record);
      room.getThreads().forEach((thread) => thread.events.forEach(record));
    };
    mx.getRooms().forEach((room) => replayRoom(room, onEvent));
    // Trust changes can make a cached canvas eligible, but cannot validate a detached redaction.
    const replayForTrust = (room: Room) =>
      replayRoom(room, (event) => {
        if (!event.isRedaction()) onEvent(event);
      });
    const changedRooms = new Set<string>();
    let replayAll = false;
    let replayTimer: ReturnType<typeof setTimeout> | undefined;
    const stopTrust = subscribeAgentTrust((roomId) => {
      if (roomId) changedRooms.add(roomId);
      else replayAll = true;
      replayTimer ??= setTimeout(() => {
        replayTimer = undefined;
        if (replayAll) mx.getRooms().forEach(replayForTrust);
        else
          for (const id of changedRooms) {
            const room = mx.getRoom(id);
            if (room) replayForTrust(room);
          }
        changedRooms.clear();
        replayAll = false;
      }, 0);
    }, mx);
    // Sync reports every event, also one about a canvas whose thread is not loaded, which no
    // timeline takes; timelines add the events loaded later (history, threads opened).
    mx.on(ClientEvent.Event, onEvent);
    mx.on(RoomEvent.Timeline, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onEvent);
    mx.on(MatrixEventEvent.Replaced, onEvent);
    return () => {
      stopTrust();
      clearTimeout(replayTimer);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(RoomEvent.Timeline, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onEvent);
      mx.off(MatrixEventEvent.Replaced, onEvent);
    };
  }, [mx, enabled]);
}

/**
 * A canvas request by ID: the loaded copy, or else the server's with its newest valid update
 * applied, so a canvas from long ago still opens at its latest version.
 */
export const loadCanvasEvent = async (
  mx: MatrixClient,
  room: Room,
  canvasId: string
): Promise<MatrixEvent | undefined> => {
  const loaded = room.findEventById(canvasId);
  if (loaded) return loaded;
  try {
    // The SDK decrypts both in encrypted rooms and drops edits by anyone but the request's sender.
    const { originalEvent, events } = await mx.relations(
      room.roomId,
      canvasId,
      RelationType.Replace,
      EventType.RoomMessage,
      { dir: Direction.Backward, limit: 50 }
    );
    if (!originalEvent) return undefined;
    const newest = events
      .filter((edit) => readCanvasVersion(originalEvent, edit))
      .reduce<MatrixEvent | undefined>(
        (latest, edit) => (!latest || isEventOrderedAfter(edit, latest) ? edit : latest),
        undefined
      );
    if (newest) originalEvent.makeReplaced(newest);
    return originalEvent;
  } catch {
    return undefined;
  }
};

/**
 * Resolves a canvas destination. Its request may have to be fetched or be gone by now
 * (deleted, and then nothing opens), so a user action made meanwhile wins over the late answer:
 * it is dropped when `context` changed (the caller puts the conversation and the side-panel state
 * in it: another canvas, the computer or Members opened, the canvas closed), when the room left,
 * and when a later choice superseded it. `finish` acts on what is shown now.
 */
export function useOpenCanvasById<Request>(
  mx: MatrixClient,
  room: Room,
  context: string,
  finish: (event: MatrixEvent | undefined, request: Request) => void
): (canvasId: string, request: Request) => void {
  const latestFinish = useRef(finish);
  useLayoutEffect(() => {
    latestFinish.current = finish;
  }, [finish]);
  const choice = useRef(0);
  // A layout effect, so the answer is dropped from the commit of the change on, not a task later.
  useLayoutEffect(
    () => () => {
      choice.current += 1;
    },
    [mx, room, context]
  );
  return useCallback(
    (canvasId: string, request: Request) => {
      choice.current += 1;
      const mine = choice.current;
      void loadCanvasEvent(mx, room, canvasId).then(async (event) => {
        if (choice.current !== mine) return;
        const sender = event?.getSender();
        const needsSender =
          event?.getId() === canvasId &&
          event.getRoomId() === room.roomId &&
          sender &&
          !room.getMember(sender) &&
          !room.membersLoaded() &&
          isTrustedMindroomAgent(sender, mx.getSafeUserId(), room) &&
          readCanvasNoticeRevision(event, event.replacingEvent() ?? undefined);
        const ready =
          !needsSender || (await room.loadMembersIfNeeded().catch(() => undefined)) !== undefined;
        if (choice.current === mine) latestFinish.current(ready ? event : undefined, request);
      });
    },
    [mx, room]
  );
}
