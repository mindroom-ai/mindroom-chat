import {
  createContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  type EventTimelineSet,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomActiveRuns } from '../../matrix/hooks/useRoomActiveRuns';
import type { ActiveRun } from '../../matrix/protocol/activeRunsContract';
import {
  getLatestSyncedReplyRevision,
  getSyncedOwnReplyPhase,
  hasStreamEnded,
  onSyncedEdit,
} from '../../matrix/client/syncedEdits';
import {
  CHAT_UI_ACTION_KEY,
  REPLY_ID_KEY,
  readChatUiAction,
  readReplyId,
} from '../../matrix/protocol/chatUiProtocol';
import { getLongTextSource } from '../../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { canvasesEnabled } from '../../config/canvases';
import { createDrawnSecretRequests, type DrawnSecretRequests } from '../inlineSecretRequests';

const binding = (sender: string, threadId: string | undefined, replyId: string) =>
  JSON.stringify([sender, threadId, replyId]);

// The backend uses ordinary notices for placeholders and progress, but UI actions aren't replies.
const isReplyBody = (content: Record<string, unknown>) =>
  content[CHAT_UI_ACTION_KEY] === undefined &&
  (content.msgtype === 'm.text' ||
    content.msgtype === 'm.notice' ||
    (content.msgtype === 'm.file' && !!getLongTextSource(content)));

const primaryKey = (event: MatrixEvent): string | undefined => {
  const original = event.getOriginalContent();
  const replyId = readReplyId(original[REPLY_ID_KEY]);
  const sender = event.getSender();
  if (!replyId || !sender || !isReplyBody(original)) return undefined;
  const relation = original['m.relates_to'];
  const relType: unknown = relation?.rel_type;
  if (relType !== undefined && (relType !== 'm.thread' || !isEventId(relation?.event_id)))
    return undefined;
  return binding(sender, relType === 'm.thread' ? relation?.event_id : undefined, replyId);
};

const isBoundNotice = (event: MatrixEvent) => {
  const data: unknown = event.getOriginalContent()[CHAT_UI_ACTION_KEY];
  return isRecord(data) && data.inline === true && readReplyId(data.reply_id) !== undefined;
};

export const indexCanvasPlacements = (events: readonly MatrixEvent[], roomId: string) => {
  const primaries = new Map<string, Map<string, MatrixEvent>>();
  const notices = new Map<string, MatrixEvent>();
  const candidateIds = new Set<string>();
  for (const event of events) {
    const id = event.getId();
    if (
      !isEventId(id) ||
      event.getRoomId() !== roomId ||
      event.getType() !== 'm.room.message' ||
      event.status
    )
      continue;
    const key = primaryKey(event);
    if (key) {
      const matches = primaries.get(key) ?? new Map<string, MatrixEvent>();
      matches.set(id, event);
      primaries.set(key, matches);
    } else if (isBoundNotice(event)) notices.set(id, event);
    else continue;
    candidateIds.add(id);
  }
  return { primaries, notices, candidateIds };
};

type ByReply = ReadonlyMap<string, ReadonlyMap<string, MatrixEvent>>;
type CanvasPlacement = { byReply: ByReply; drawn: DrawnSecretRequests };
export const InlineCanvasPlacementContext = createContext<CanvasPlacement | undefined>(undefined);

export const projectCanvasPlacements = ({
  index,
  room,
  viewerId,
  activeRuns,
  ignored,
  revealed,
  blocked,
  timelineSetFor,
}: {
  index: ReturnType<typeof indexCanvasPlacements>;
  room: Room;
  viewerId: string;
  activeRuns: readonly ActiveRun[];
  ignored: ReadonlySet<string>;
  revealed: ReadonlySet<string>;
  blocked: (event: MatrixEvent) => boolean;
  timelineSetFor: (event: MatrixEvent) => EventTimelineSet;
}) => {
  const byReply = new Map<string, Map<string, MatrixEvent>>();
  const parked = new Set<string>();
  const revisions = new Map<string, string>();
  const owners = new Map<MatrixEvent, { live: boolean; revision: string } | undefined>();
  for (const [id, notice] of index.notices) {
    if (revealed.has(id) || blocked(notice)) continue;
    const action = readChatUiAction(notice, viewerId, room);
    if (
      action?.action !== 'show_canvas' ||
      !action.inline ||
      !action.replyId ||
      action.requesterId !== viewerId ||
      ignored.has(action.agentUserId)
    )
      continue;
    const matching = index.primaries.get(
      binding(action.agentUserId, action.threadId, action.replyId)
    );
    const unique = matching && [...matching].filter(([, event]) => !event.isRedacted());
    if (unique?.length !== 1 || !unique[0]) continue;
    const [replyId, reply] = unique[0];
    if (blocked(reply)) continue;
    const noticeEdit = getEditedEvent(id, notice, timelineSetFor(notice));
    if (getLatestMessageContent(notice, noticeEdit).msgtype !== 'm.notice') continue;
    if (!owners.has(reply)) {
      const edit = getEditedEvent(replyId, reply, timelineSetFor(reply));
      const latest = getLatestMessageContent(reply, edit);
      const renderable = isReplyBody(latest);
      const revision = getLatestSyncedReplyRevision(
        room.roomId,
        replyId,
        reply.getSender(),
        reply,
        edit
      );
      const live =
        !!revision &&
        (revision !== reply || !reply.replacingEventId()) &&
        getSyncedOwnReplyPhase(revision) === 'live' &&
        !hasStreamEnded(reply, revision) &&
        // A persisted streaming phase can outlive the writer, including on reload.
        activeRuns.some(
          (run) => run.agentId === action.agentUserId && run.threadId === (action.threadId ?? null)
        );
      owners.set(
        reply,
        renderable
          ? {
              live,
              revision: revision?.getId() ?? replyId,
            }
          : undefined
      );
    }
    const owner = owners.get(reply);
    if (!owner) continue;
    const canvases = byReply.get(replyId) ?? new Map<string, MatrixEvent>();
    canvases.set(id, notice);
    byReply.set(replyId, canvases);
    revisions.set(id, owner.revision);
    if (owner.live) parked.add(id);
  }
  return { byReply, parked, revisions };
};

const sameBindings = (a: ByReply, b: ByReply) =>
  a.size === b.size &&
  [...a].every(([id, canvases]) => {
    const other = b.get(id);
    return (
      other?.size === canvases.size && [...canvases].every(([id, event]) => other.get(id) === event)
    );
  });

export const useInlineCanvasPlacement = ({
  events,
  room,
  threadId,
  ignored,
  revealId,
  focusId,
  findId,
  blocked,
  timelineSetFor,
  revision,
}: {
  events: readonly MatrixEvent[];
  room: Room;
  threadId?: string;
  ignored: ReadonlySet<string>;
  revealId?: string;
  focusId?: string;
  findId?: string;
  blocked: (event: MatrixEvent) => boolean;
  timelineSetFor: (event: MatrixEvent) => EventTimelineSet;
  revision: unknown;
}) => {
  const config = useOptionalClientConfig();
  const enabled = !!config && canvasesEnabled(config);
  const mx = useMatrixClient();
  const viewerId = mx.getUserId();
  const [decrypted, reindex] = useReducer((n: number) => n + 1, 0);
  const [changed, refresh] = useReducer((n: number) => n + 1, 0);
  // Only changes to the event list or newly decrypted originals need to scan the timeline.
  const index = useMemo(() => {
    void decrypted;
    return indexCanvasPlacements(enabled ? events : [], room.roomId);
  }, [decrypted, enabled, events, room.roomId]);
  const { runs: activeRuns } = useRoomActiveRuns(index.notices.size ? room : null);
  useEffect(() => {
    if (!enabled) return undefined;
    const onDecrypted = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      if (primaryKey(event) || isBoundNotice(event)) reindex();
      else if (index.candidateIds.has(event.getRelation()?.event_id ?? '')) refresh();
    };
    const onReplaced = (event: MatrixEvent) => {
      if (event.getRoomId() === room.roomId && index.candidateIds.has(event.getId() ?? ''))
        refresh();
    };
    const offSyncedEdit = onSyncedEdit((client, edit, target) => {
      if (client === mx && edit.getRoomId() === room.roomId && index.candidateIds.has(target))
        refresh();
    });
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    room.on(RoomEvent.Redaction, refresh);
    return () => {
      offSyncedEdit();
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
      mx.off(MatrixEventEvent.Replaced, onReplaced);
      room.removeListener(RoomEvent.Redaction, refresh);
    };
  }, [enabled, index, mx, room]);
  const [drawn] = useState(createDrawnSecretRequests);
  const revealed = useMemo(() => {
    void [room, threadId];
    return new Set<string>();
  }, [room, threadId]);
  for (const id of [revealId, focusId, findId]) if (id) revealed.add(id);
  const projection = useMemo(() => {
    void [changed, revision, revealId, focusId, findId];
    return projectCanvasPlacements({
      index,
      room,
      viewerId: viewerId ?? '',
      activeRuns,
      ignored,
      revealed,
      blocked,
      timelineSetFor,
    });
  }, [
    changed,
    revision,
    revealId,
    focusId,
    findId,
    index,
    room,
    viewerId,
    activeRuns,
    ignored,
    revealed,
    blocked,
    timelineSetFor,
  ]);
  const latest = useRef<CanvasPlacement>({ byReply: new Map(), drawn });
  if (!sameBindings(projection.byReply, latest.current.byReply))
    latest.current = { byReply: projection.byReply, drawn };
  const { revisions, parked } = projection;
  const previous = useRef(revisions);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = revisions;
    const allowed = new Set(revisions.keys());
    drawn.prune(allowed);
    drawn.reconcile([...before.keys()].filter((id) => before.get(id) !== revisions.get(id)));
  }, [drawn, revisions]);
  const claimed = useSyncExternalStore(drawn.subscribe, drawn.getIds);
  // A scope-level heartbeat can resume a run, but can't take back a usable standalone row.
  // After the first fallback or placement, only a claim can hide the row again.
  const parkingEnded = useRef(new Set<string>());
  useLayoutEffect(() => {
    const ended = parkingEnded.current;
    for (const id of index.notices.keys()) {
      if (!parked.has(id) || claimed.has(id)) ended.add(id);
    }
    for (const id of ended) if (!index.notices.has(id)) ended.delete(id);
  }, [claimed, index, parked]);
  const hidden = useRef<ReadonlySet<string>>(new Set());
  const nextHidden = new Set([...parked].filter((id) => !parkingEnded.current.has(id)));
  for (const id of claimed) if (revisions.has(id)) nextHidden.add(id);
  if (
    nextHidden.size !== hidden.current.size ||
    [...nextHidden].some((id) => !hidden.current.has(id))
  ) {
    hidden.current = nextHidden;
  }
  return { placement: latest.current, hiddenCanvasIds: hidden.current };
};
