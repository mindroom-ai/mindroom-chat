import {
  MatrixEventEvent,
  RelationType,
  ThreadEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { getLatestEdit } from '../room';
import { isKnownRedactedEventId, stripRedactedRelationsFromRawEvent } from '../eventRevision';
import { isFoldedSecretRequestEvent } from '../protocol/secretRequestPreview';
import { isThreadSummaryEvent } from '../protocol/threadSummary';
import { isToolApprovalEvent } from '../protocol/toolApproval';
import { watchRoomThreads } from '../watchRoomThreads';

// The MindRoom SDK patch leaves a thread unopened (summary only) until the app shows or opens it.
// Its replies still join the thread as they arrive, but their edits wait in `replayEvents` (the
// newest one per reply and sender) for the first page. A Compact card loads its thread only after
// it stays on screen for a moment, and while agents stream, cards trade places faster than that,
// so a card could show a streamed reply at its first revision through the whole stream and after
// it (one large-room burst of 400 edits ended with a card on its first message). This module puts
// the newest waiting edit on the reply it replaces, in memory and without loading the thread;
// opening or showing the thread later replays the edits as before.
//
// The SDK forgets the summary's reply as soon as a newer thread event arrives, such as the title
// notice that follows a finished reply. That copy of the reply is in no timeline, so the edit
// still waiting for it, and the card, would lose it. The watcher keeps the reply each unopened
// thread last summarized for as long as the thread stays unopened.

/** The reply each unopened thread last summarized; the watcher drops it once the thread opens. */
const summarizedReplies = new WeakMap<object, MatrixEvent>();

type SummarizedThread = {
  id?: string;
  replyToEvent?: MatrixEvent | null;
  room?: Room;
  replayEvents?: MatrixEvent[] | null;
};

const isKnownRedacted = (room: Room | undefined, id: string | undefined): boolean =>
  !!room && !!id && isKnownRedactedEventId(room, id);

/** Any reply of a thread: not its root, nor its title notice. */
const isThreadReply = (
  thread: SummarizedThread,
  event: MatrixEvent | null | undefined
): event is MatrixEvent => !!event && event.getId() !== thread.id && !isThreadSummaryEvent(event);

/** A reply the thread's summary may name: not its root, title notice, or a folded secret request. */
const isSummarizedReply = (
  thread: SummarizedThread,
  event: MatrixEvent | null | undefined
): event is MatrixEvent =>
  isThreadReply(thread, event) &&
  !isFoldedSecretRequestEvent(event, thread.room?.myUserId, thread.room);

/** Read the retained reply for a cache stamp without reconciling its pending edits. */
export const peekRetainedThreadSummaryReply = (thread: SummarizedThread | null | undefined) =>
  thread ? summarizedReplies.get(thread) : undefined;

/** The reply retained by the unopened-thread watcher, even if it has since folded. */
export const getRetainedThreadSummaryReply = (
  thread: SummarizedThread | null | undefined
): MatrixEvent | undefined => {
  const retained = peekRetainedThreadSummaryReply(thread);
  if (
    !retained ||
    !thread ||
    retained.isRedacted() ||
    isKnownRedacted(thread.room, retained.getId())
  )
    return undefined;
  // The SDK takes a redacted bundled edit off the copies it holds, from their bundle too; it does
  // not hold this one. The app hides an edit it cannot decrypt yet from replacingEvent(), not
  // from replacingEventId().
  const editId = retained.replacingEventId();
  if (editId && isKnownRedacted(thread.room, editId)) {
    const { unsigned } = stripRedactedRelationsFromRawEvent(retained.event, new Set([editId]));
    retained.setUnsigned(unsigned ?? {});
    showNewestEdit(thread, retained);
  }
  return retained;
};

/**
 * The thread's newest reply outside its timeline: the reply its summary names, or, in an unopened
 * thread whose summary moved on to a title notice, the reply it named before, on its newest edit.
 */
export const getThreadSummaryReplyThrough = (
  thread: SummarizedThread | null | undefined,
  through?: number
): MatrixEvent | undefined => {
  if (!thread) return undefined;
  const eligible = (event?: MatrixEvent | null) =>
    event && (through === undefined || event.getTs() <= through) ? event : undefined;
  const summarized = eligible(thread.replyToEvent);
  if (isSummarizedReply(thread, summarized)) return summarized;
  const retained = eligible(getRetainedThreadSummaryReply(thread));
  return isSummarizedReply(thread, retained) ? retained : summarized;
};

// Keep this getter unary: Compact also uses it directly as an Array.map callback.
export const getThreadSummaryReply = (thread: SummarizedThread | null | undefined) =>
  getThreadSummaryReplyThrough(thread);

const isValidEdit = (target: MatrixEvent, edit: MatrixEvent): boolean => {
  const newContent = edit.getContent()['m.new_content'];
  return (
    !edit.isRedacted() &&
    !edit.isDecryptionFailure() &&
    edit.getType() === target.getType() &&
    !!newContent &&
    typeof newContent === 'object'
  );
};

/**
 * A reply of a thread: in its timeline, or, for a thread listed with the room, the latest event
 * of the root's summary, which is in no timeline.
 */
export const findReply = (thread: Thread, eventId: string): MatrixEvent | undefined => {
  const fromTimeline = thread.findEventById(eventId);
  if (fromTimeline) return fromTimeline;
  if (thread.replyToEvent?.getId() === eventId) return thread.replyToEvent;
  const retained = summarizedReplies.get(thread);
  return retained?.getId() === eventId ? retained : undefined;
};

/** The SDK's replay buffer, without opening the thread or adopting any of its relations. */
export const getBufferedThreadRelations = (thread: SummarizedThread): readonly MatrixEvent[] =>
  thread.replayEvents ?? [];

/** The edits waiting in an unopened thread for the given reply. */
const waitingEditsFor = (thread: SummarizedThread, targetId: string): MatrixEvent[] =>
  getBufferedThreadRelations(thread).filter(
    (event) => event.isRelation(RelationType.Replace) && event.getAssociatedId() === targetId
  );

/**
 * Shows the newest waiting edit on a reply of an unopened thread. An edit the reply shows already
 * stays when it is newer, so a bundled or cached edit is never replaced by an older one. Returns
 * whether the reply changed.
 */
const showNewestEdit = (thread: SummarizedThread, target: MatrixEvent): boolean => {
  const targetId = target.getId();
  if (!targetId || target.isRedacted() || target.isState()) return false;
  const shown = target.replacingEvent();
  const waiting = waitingEditsFor(thread, targetId).filter((edit) => isValidEdit(target, edit));
  const candidates = [shown ?? undefined, ...waiting].filter(
    (edit): edit is MatrixEvent =>
      !!edit && !edit.isRedacted() && !isKnownRedacted(thread.room, edit.getId())
  );
  const newest = getLatestEdit(target, candidates);
  if (newest === shown || (!newest && !shown)) return false;
  target.makeReplaced(newest);
  return true;
};

type ThreadSubscriptions = {
  shown: Map<MatrixEvent, { edit: MatrixEvent; stop: () => void }>;
  decrypting: Map<MatrixEvent, () => void>;
};

const isHeldReply = (thread: Thread, target: MatrixEvent): boolean => {
  const id = target.getId();
  return (
    !target.isRedacted() &&
    (target === thread.replyToEvent ||
      target === summarizedReplies.get(thread) ||
      (!!id && thread.findEventById(id) === target))
  );
};

const watchRoomEdits = (room: Room) => {
  // SDK retention (#482, #503) only releases SDK references. Keep our own subscriptions sparse:
  // one per shown replacement of a held reply, and one per still-buffered edit waiting for a key.
  const threads = new Map<Thread, ThreadSubscriptions>();
  let stopped = false;
  const stopThread = (thread: Thread) => {
    const watching = threads.get(thread);
    threads.delete(thread);
    watching?.shown.forEach(({ stop }) => stop());
    watching?.decrypting.forEach((stop) => stop());
    summarizedReplies.delete(thread);
  };
  room.on(ThreadEvent.Delete, stopThread);

  const showThreadEdits = (thread: Thread, redactedTarget?: MatrixEvent): boolean => {
    if (stopped) return false;
    if (thread.initialEventsFetched) {
      stopThread(thread);
      return false;
    }
    const summary = thread.replyToEvent;
    if (isThreadReply(thread, summary)) {
      // An approval can advance the SDK summary but must not evict a detached reply.
      const previous = isToolApprovalEvent(summary) ? summarizedReplies.get(thread) : undefined;
      if (!previous || isToolApprovalEvent(previous)) summarizedReplies.set(thread, summary);
    }

    // A redaction can remove the last buffered edit before the queued fallback runs.
    let targets =
      redactedTarget && isHeldReply(thread, redactedTarget) ? new Set([redactedTarget]) : undefined;
    let pending: Set<MatrixEvent> | undefined;
    getBufferedThreadRelations(thread).forEach((edit) => {
      if (!edit.isRelation(RelationType.Replace) || edit.isRedacted()) return;
      const targetId = edit.getAssociatedId();
      const target = targetId ? findReply(thread, targetId) : undefined;
      if (!target || target.isRedacted()) return;
      if (edit.shouldAttemptDecryption() || edit.isBeingDecrypted() || edit.isDecryptionFailure()) {
        (pending ??= new Set()).add(edit);
      } else {
        (targets ??= new Set()).add(target);
      }
    });

    let changed = false;
    targets?.forEach((target) => {
      if (showNewestEdit(thread, target)) changed = true;
    });
    if (stopped) return changed;
    const previous = threads.get(thread);
    if (!previous && !targets && !pending) return changed;
    const { shown, decrypting }: ThreadSubscriptions = previous ?? {
      shown: new Map(),
      decrypting: new Map(),
    };

    shown.forEach(({ edit, stop }, target) => {
      // A newer encrypted edit may have evicted this edit from replay without replacing it on screen.
      if (target.replacingEvent() === edit && isHeldReply(thread, target)) return;
      stop();
    });
    targets?.forEach((target) => {
      const edit = target.replacingEvent();
      if (!edit || edit.isRedacted() || shown.has(target) || !isHeldReply(thread, target)) return;
      const stop = () => {
        shown.delete(target);
        edit.removeListener(MatrixEventEvent.BeforeRedaction, onRedaction);
        target.removeListener(MatrixEventEvent.Replaced, onReplaced);
      };
      const onReplaced = () => {
        // A mapped copy can briefly replace this edit before the mapper restores it.
        queueMicrotask(() => {
          if (threads.get(thread)?.shown.get(target)?.stop !== stop) return;
          if (target.replacingEvent() === edit) return;
          stop();
          if (!shown.size && !decrypting.size) threads.delete(thread);
        });
      };
      const onRedaction = () => {
        queueMicrotask(() => {
          if (threads.get(thread)?.shown.get(target)?.stop !== stop) return;
          if (thread.initialEventsFetched) return stopThread(thread);
          const visible = target.replacingEvent() === edit && isHeldReply(thread, target);
          if (showThreadEdits(thread, visible ? target : undefined) || visible)
            thread.emit(ThreadEvent.Update, thread);
        });
      };
      edit.on(MatrixEventEvent.BeforeRedaction, onRedaction);
      target.on(MatrixEventEvent.Replaced, onReplaced);
      shown.set(target, { edit, stop });
    });

    decrypting.forEach((stop, edit) => {
      if (!pending?.has(edit)) stop();
    });
    pending?.forEach((edit) => {
      if (decrypting.has(edit)) return;
      const stop = () => {
        decrypting.delete(edit);
        edit.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
        edit.removeListener(MatrixEventEvent.BeforeRedaction, onRedaction);
      };
      const onRedaction = () => {
        if (decrypting.get(edit) !== stop) return;
        // Recovery removes the buffered edit without announcing a room redaction.
        stop();
        if (!shown.size && !decrypting.size) threads.delete(thread);
      };
      const onDecrypted = () => {
        if (decrypting.get(edit) !== stop) return;
        if (thread.initialEventsFetched) return stopThread(thread);
        // A failed attempt emits Decrypted too. Stay subscribed for a later key while buffered.
        if (!edit.isDecryptionFailure() && showThreadEdits(thread))
          thread.emit(ThreadEvent.Update, thread);
      };
      edit.on(MatrixEventEvent.Decrypted, onDecrypted);
      edit.on(MatrixEventEvent.BeforeRedaction, onRedaction);
      decrypting.set(edit, stop);
    });

    if (!shown.size && !decrypting.size) threads.delete(thread);
    else if (!previous) threads.set(thread, { shown, decrypting });
    return changed;
  };

  return {
    showThreadEdits,
    stop: () => {
      stopped = true;
      room.removeListener(ThreadEvent.Delete, stopThread);
      threads.forEach((_watching, thread) => stopThread(thread));
      room.getThreads().forEach((thread) => summarizedReplies.delete(thread));
    },
  };
};

/**
 * Keeps the replies of unopened threads on their newest edit for the client's whole life; call it
 * before the client starts. Returns a function that stops it.
 */
export const keepUnopenedThreadEditsShown = (mx: MatrixClient): (() => void) => {
  const rooms = new WeakMap<Room, ReturnType<typeof watchRoomEdits>>();
  // The SDK updates a thread after each batch it adds, also one that only brings edits. The
  // listeners that rebuild the thread cards come later in the same update, so they see the edit.
  return watchRoomThreads(mx, {
    onRoom: (room) => {
      const watcher = watchRoomEdits(room);
      rooms.set(room, watcher);
      return () => {
        rooms.delete(room);
        watcher.stop();
      };
    },
    onThread: (room, thread) => {
      rooms.get(room)?.showThreadEdits(thread);
    },
  });
};
