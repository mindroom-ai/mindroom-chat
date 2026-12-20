import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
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
  readReplyId,
} from '../../matrix/protocol/chatUiProtocol';
import { getLongTextSource } from '../../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { canvasesEnabled } from '../../config/canvases';
import { createCanvasPlacementSlots, type CanvasFindTitle } from './canvasPlacementSlots';
import { isFramedInlineCanvas, readInlineCanvasAction } from './inlineCanvasPresentation';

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
type CanvasPlacement = {
  byReply: ByReply;
  notices: ReadonlyMap<string, MatrixEvent>;
  slots: ReturnType<typeof createCanvasPlacementSlots>;
};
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
  const titles = new Map<string, CanvasFindTitle>();
  const notices = new Map<string, MatrixEvent>();
  const parked = new Set<string>();
  const revisions = new Map<string, string | undefined>();
  const owners = new Map<MatrixEvent, { renderable: boolean; live: boolean; revision?: string }>();
  for (const [id, notice] of index.notices) {
    if (blocked(notice)) continue;
    const action = readInlineCanvasAction(notice, viewerId, room);
    if (!action?.replyId || ignored.has(action.agentUserId)) continue;
    const noticeEdit = getEditedEvent(id, notice, timelineSetFor(notice));
    if (getLatestMessageContent(notice, noticeEdit).msgtype !== 'm.notice') continue;
    notices.set(id, notice);
    if (revealed.has(id)) continue;
    const matching = index.primaries.get(
      binding(action.agentUserId, action.threadId, action.replyId)
    );
    if (!matching) continue;
    const [only, second] = [...matching].filter(([, event]) => !event.isRedacted());
    if (!only || second) continue;
    const [replyEventId, reply] = only;
    if (blocked(reply)) continue;
    let owner = owners.get(reply);
    if (!owner) {
      const edit = getEditedEvent(replyEventId, reply, timelineSetFor(reply));
      const latest = getLatestMessageContent(reply, edit);
      const revision = getLatestSyncedReplyRevision(
        room.roomId,
        replyEventId,
        reply.getSender(),
        reply,
        edit
      );
      const streaming =
        !!revision &&
        (revision !== reply || !reply.replacingEventId()) &&
        getSyncedOwnReplyPhase(revision) === 'live' &&
        !hasStreamEnded(reply, revision);
      // A persisted streaming phase can outlive the writer, including on reload.
      const live =
        streaming &&
        activeRuns.some(
          (run) => run.agentId === action.agentUserId && run.threadId === (action.threadId ?? null)
        );
      owner = {
        renderable: isReplyBody(latest),
        live,
        // Reconcile actual placements when the readable body changes, even if sync knew
        // this replacement's event ID before the key arrived.
        revision: streaming && !live ? undefined : (edit?.getId() ?? replyEventId),
      };
      owners.set(reply, owner);
    }
    if (!owner.renderable) continue;
    const canvases = byReply.get(replyEventId) ?? new Map<string, MatrixEvent>();
    canvases.set(id, notice);
    byReply.set(replyEventId, canvases);
    titles.set(id, [action.canvas.title, isFramedInlineCanvas(action.canvas)]);
    revisions.set(id, owner.revision);
    if (owner.live) parked.add(id);
  }
  return { byReply, notices, parked, revisions, titles };
};

const sameEvents = (a: ReadonlyMap<string, MatrixEvent>, b?: ReadonlyMap<string, MatrixEvent>) =>
  a.size === b?.size && [...a].every(([id, event]) => b.get(id) === event);

const sameBindings = (a: ByReply, b: ByReply) =>
  a.size === b.size && [...a].every(([id, canvases]) => sameEvents(canvases, b.get(id)));

export const useInlineCanvasPlacement = ({
  events,
  room,
  threadId,
  ignored,
  revealId,
  focusId,
  membershipRevision,
  trustVersion,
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
  membershipRevision: number;
  trustVersion: number;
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
  const slots = useMemo(() => {
    void [room, threadId];
    return createCanvasPlacementSlots();
  }, [room, threadId]);
  // An explicit event jump can ask for the original row. Find only highlights the drawn text.
  const revealed = useMemo(
    () => new Set([revealId, focusId].filter((id) => id !== undefined)),
    [revealId, focusId]
  );
  const projection = useMemo(() => {
    void [changed, revision, membershipRevision, trustVersion];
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
    membershipRevision,
    trustVersion,
    index,
    room,
    viewerId,
    activeRuns,
    ignored,
    revealed,
    blocked,
    timelineSetFor,
  ]);
  const { notices, revisions, parked } = projection;
  const latest = useRef<CanvasPlacement>({ byReply: new Map(), notices, slots });
  if (
    slots !== latest.current.slots ||
    !sameBindings(projection.byReply, latest.current.byReply) ||
    !sameEvents(notices, latest.current.notices)
  ) {
    latest.current = { byReply: projection.byReply, notices, slots };
  }
  const placed = useSyncExternalStore(slots.subscribe, slots.getPlacedCanvases);
  const previous = useRef(revisions);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = revisions;
    // An abandoned stream cannot keep shadowing its notice after eviction.
    slots.reconcile(
      [...placed.keys()].filter((id) => {
        const revision = revisions.get(id);
        return !revision || revision !== before.get(id);
      })
    );
  }, [slots, revisions, placed]);
  const canvasTitlesFor = useCallback(
    (replyId: string) => {
      const canvases = projection.byReply.get(replyId);
      if (!canvases) return undefined;
      const titles = new Map<string, CanvasFindTitle>();
      for (const id of canvases.keys()) {
        if (!placed.has(id)) continue;
        // A held revision can differ from the latest authorized version read for offscreen rows.
        const title = placed.get(id) ?? projection.titles.get(id);
        if (title) titles.set(id, title);
      }
      return titles.size ? titles : undefined;
    },
    [placed, projection]
  );
  // A resumed writer does not repark a notice that was already available or placed.
  const parkingEnded = useRef(new Set<string>());
  useLayoutEffect(() => {
    const ended = parkingEnded.current;
    for (const id of index.notices.keys()) {
      if (!parked.has(id) || placed.has(id)) ended.add(id);
    }
    for (const id of ended) if (!index.notices.has(id)) ended.delete(id);
  }, [placed, index, parked]);
  const hidden = useRef<ReadonlySet<string>>(new Set());
  const nextHidden = new Set([...parked].filter((id) => !parkingEnded.current.has(id)));
  for (const id of placed.keys()) if (revisions.has(id)) nextHidden.add(id);
  if (
    nextHidden.size !== hidden.current.size ||
    [...nextHidden].some((id) => !hidden.current.has(id))
  ) {
    hidden.current = nextHidden;
  }
  return { placement: latest.current, hiddenCanvasIds: hidden.current, canvasTitlesFor };
};
