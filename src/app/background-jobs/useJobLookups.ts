import { useAtomValue } from 'jotai';
import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { hydrateCachedLongText } from '../event-store/cache/attachmentRepository';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import type { BackgroundJob } from '../matrix/protocol/backgroundJobsContract';
import { getEventAttachmentOwner } from '../matrix/protocol/eventAttachments';
import {
  getCachedLongTextContent,
  getLongTextSource,
  getLongTextSourceIdentity,
  subscribeLongTextHydration,
} from '../matrix/protocol/longText';
import { isToolHandoff } from '../matrix/protocol/toolHandoff';
import { toolTraceCallId } from '../matrix/protocol/toolTrace';
import { getThreadTailEvents } from '../matrix/thread';
import { getLiveReplyStore, type LiveReplyStore } from '../messages/live/liveReplyStore';
import {
  getLatestReplyContent,
  getLoadedReplyToolCalls,
  getShownToolCalls,
} from '../messages/live/useLiveReplyContent';
import { getSubagentRunStore, type SubagentRun } from '../messages/live/subagentRunStore';
import { getWorkflowRunStore, type WorkflowRunEntry } from '../messages/live/workflowRunStore';
import { runToolCall, toolActivity } from '../subagents/runActivity';
import { runOfJob } from '../subagents/runJob';
import { subscribeRoomSignals } from '../threads/cross-room/threadSignalsReader';
import {
  emptyLoadedThreadRows,
  LoadedThreadRowsContext,
  type LoadedThreadRows,
} from '../threads/loadedThreadRows';
import type { BackgroundJobLookups, JobActivity } from './backgroundJobsPresentation';
import { readSubagentReceipt, type SubagentJobHint } from './subagentJobHints';

/** Every loaded message of a conversation: a thread's, root included, or the main timeline's. */
const loadedMessages = (room: Room, threadId: string | null): MatrixEvent[] =>
  threadId
    ? getThreadTailEvents(room.getThread(threadId), Number.POSITIVE_INFINITY)
    : room
        .getLiveTimeline()
        .getEvents()
        .filter((event) => !event.isState() && !event.isRelation());

type ToolJob = Pick<BackgroundJob, 'agentId' | 'threadId' | 'toolCallId'>;

const callKey = ({ agentId, threadId, toolCallId }: ToolJob) =>
  [agentId, threadId ?? '', toolCallId].join('\0');

/**
 * The tool calls the tool jobs' agents show in their loaded replies in the jobs' conversations,
 * by `callKey`; a call ID two different calls there share gives none (`null`).
 */
export const indexJobToolCalls = (
  room: Room,
  jobs: readonly ToolJob[],
  store: LiveReplyStore,
  now: number,
  mx?: Pick<MatrixClient, 'getUserId'>
): Map<string, JobActivity | null> => {
  const index = new Map<string, JobActivity | null>();
  const conversations = new Map(jobs.map((job) => [callKey({ ...job, toolCallId: '' }), job]));
  conversations.forEach(({ agentId, threadId }) =>
    loadedMessages(room, threadId)
      .filter((event) => event.getSender() === agentId)
      .forEach((reply) =>
        getShownToolCalls(room, reply, store, now, mx).forEach((event) => {
          if (isToolHandoff(event)) return;
          const toolCallId = toolTraceCallId(event);
          const activity = toolCallId && toolActivity(event);
          if (!activity) return;
          const key = callKey({ agentId, threadId, toolCallId });
          const held = index.get(key);
          const same = held === undefined || JSON.stringify(held) === JSON.stringify(activity);
          index.set(key, same ? activity : null);
        })
      )
  );
  return index;
};

type SubagentJob = BackgroundJob & { subagent: string };
const receiptKey = (agentId: string, threadId: string | null, session: string) =>
  callKey({ agentId, threadId, toolCallId: session });
const sessionKey = (job: SubagentJob) => receiptKey(job.agentId, job.threadId, job.subagent);

const indexSubagentReceipts = (
  room: Room,
  jobs: readonly SubagentJob[],
  mx: MatrixClient,
  loadedThread?: LoadedThreadRows
) => {
  const index = new Map<string, SubagentJobHint | null>();
  const keys = new Set(jobs.map(sessionKey));
  const publishersByThread = new Map<string | null, Set<string>>();
  for (const { agentId, threadId } of jobs) {
    const publishers = publishersByThread.get(threadId) ?? new Set<string>();
    publishers.add(agentId);
    publishersByThread.set(threadId, publishers);
  }
  for (const [threadId, publishers] of publishersByThread) {
    const replies =
      loadedThread?.room === room && loadedThread.threadId === threadId && loadedThread.rows.length
        ? loadedThread.rows
        : loadedMessages(room, threadId);
    for (const reply of replies) {
      const sender = reply.getSender();
      if (
        !sender ||
        !publishers.has(sender) ||
        reply.getRoomId() !== room.roomId ||
        reply.getType() !== 'm.room.message' ||
        // An edit can carry a thread ID. Only inspect it via its original reply's resolution.
        reply.getRelation()?.rel_type === 'm.replace' ||
        ((reply.threadRootId ?? null) !== threadId && reply.getId() !== threadId)
      )
        continue;
      for (const event of getLoadedReplyToolCalls(room, reply, mx)) {
        const receipt = readSubagentReceipt(event);
        if (!receipt) continue;
        const key = receiptKey(sender, threadId, receipt.session);
        if (!keys.has(key)) continue;
        const held = index.get(key);
        const same =
          held?.title === receipt.hint.title &&
          held?.requestedModel === receipt.hint.requestedModel;
        index.set(key, held === undefined || same ? receipt.hint : null);
      }
    }
  }
  return index;
};

const previousHint = (job: SubagentJob, turns: readonly SubagentRun[]): SubagentJobHint => {
  const latest = turns[0]?.meta;
  // A restart may keep the original job's creation time. Borrow the session title,
  // but don't guess at a model without a uniquely ordered predecessor.
  return {
    title: turns.find((turn) => turn.meta.title)?.meta.title,
    previousModel:
      latest &&
      latest.startedAt < Date.parse(job.startedAt) / 1000 &&
      turns[1]?.meta.startedAt !== latest.startedAt
        ? latest.model
        : undefined,
  };
};

/**
 * What a row shows of a run, so frames that change nothing shown render nothing: its meta, title
 * and whole task (the headline's tooltip) included. Usage and the current call are included only
 * when the rows show them (`listed`); the result and other calls are never included.
 */
const shownOfRun = (subagentRun: SubagentRun, listed: boolean) => {
  const { result: _result, usage, ...rest } = subagentRun.meta;
  return listed
    ? [subagentRun.run, { ...rest, usage }, runToolCall(subagentRun) ?? null]
    : [subagentRun.run, rest];
};

const shownOfWorkflowRun = (entry: WorkflowRunEntry, listed: boolean) => {
  const { title, name, status, counts, usage, endedAt } = entry.meta;
  const waits = entry.graph.nodes.filter((n) => n.status === 'waiting').map((n) => n.waitingOn);
  return [entry.run, title, name, status, waits, ...(listed ? [counts, usage, endedAt] : [])];
};

const useRoomSelection = <T>(
  store: { subscribe: (roomId: string, onChange: () => void) => () => void },
  roomId: string,
  pick: () => T,
  snapshot: (picked: T) => unknown,
  listed: boolean
): T => {
  const subscribe = useCallback((fn: () => void) => store.subscribe(roomId, fn), [roomId, store]);
  const shown = useSyncExternalStore(subscribe, () => JSON.stringify(snapshot(pick())));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => pick(), [pick, shown, listed]);
};

const hydrateUnmatchedJobLongTexts = (
  mx: MatrixClient,
  room: Room,
  unmatched: readonly ToolJob[],
  attempted: Set<string>
) => {
  const viewerUserId = mx.getUserId() ?? undefined;
  const conversations = new Map(unmatched.map((job) => [callKey({ ...job, toolCallId: '' }), job]));
  conversations.forEach(({ agentId, threadId }) => {
    if (!isTrustedMindroomAgent(agentId, viewerUserId, room)) return;
    loadedMessages(room, threadId).forEach((reply) => {
      if (reply.isRedacted() || reply.getSender() !== agentId) return;
      const source = getLongTextSource(getLatestReplyContent(room, reply));
      if (!source || getCachedLongTextContent(source, mx)) return;
      const identity = getLongTextSourceIdentity(source);
      if (attempted.has(identity)) return;
      attempted.add(identity);
      void hydrateCachedLongText(mx, { ...source, owner: getEventAttachmentOwner(reply) }).catch(
        () => undefined
      );
    });
  });
};

/**
 * Each tool job's call while `listed` (the rows that show the calls): read from the room as it is
 * when the list opens, and again on each change of its messages, edits, redactions, live replies
 * or hydrated long-text sidecars.
 */
const useReplyLookups = (
  room: Room,
  jobs: readonly BackgroundJob[],
  listed: boolean,
  unframed: readonly SubagentJob[]
) => {
  const mx = useMatrixClient();
  const store = getLiveReplyStore(mx);
  const [changed, refresh] = useForceUpdate();
  const [liveChanged, refreshLive] = useForceUpdate();
  const attemptedRef = useRef<{ mx: object; ids: Set<string> }>(undefined);
  const toolJobs = useMemo(
    () => (listed ? jobs.filter((job) => job.kind !== 'subagent' && job.toolCallId) : []),
    [jobs, listed]
  );
  const followsTools = toolJobs.length > 0;
  const followsReceipts = unframed.length > 0;
  const watching = followsTools || followsReceipts;
  const dockRows = useContext(LoadedThreadRowsContext);
  const loadedThread = useAtomValue((followsReceipts && dockRows) || emptyLoadedThreadRows);
  useEffect(() => {
    if (!watching) return undefined;
    const stops = [
      subscribeRoomSignals(mx, room.roomId, refresh),
      ...(followsTools ? [store.subscribeRoom(room.roomId, refreshLive)] : []),
      subscribeLongTextHydration(mx, refresh),
    ];
    return () => stops.forEach((stop) => stop());
  }, [watching, followsTools, mx, refresh, refreshLive, room.roomId, store]);

  const index = useMemo(() => {
    void changed;
    void liveChanged;
    return indexJobToolCalls(room, toolJobs, store, Date.now(), mx);
  }, [changed, liveChanged, mx, room, store, toolJobs]);

  useEffect(() => {
    const unmatched = toolJobs.filter((job) => !index.get(callKey(job)));
    if (unmatched.length === 0) return;
    if (attemptedRef.current?.mx !== mx) attemptedRef.current = { mx, ids: new Set() };
    hydrateUnmatchedJobLongTexts(mx, room, unmatched, attemptedRef.current.ids);
  }, [index, mx, room, toolJobs]);

  // Historical receipts can follow message and cache changes, not every live activity frame.
  const receipts = useMemo(() => {
    void changed;
    return indexSubagentReceipts(room, unframed, mx, loadedThread);
  }, [changed, loadedThread, mx, room, unframed]);
  return {
    receipts,
    toolCallFor: useCallback(
      (job: BackgroundJob) => (job.toolCallId && index.get(callKey(job))) || undefined,
      [index]
    ),
  };
};

/**
 * What the jobs bar joins its jobs to (`presentBackgroundJobs`): `listed` when the visible
 * rows show both usage and current calls.
 */
export const useJobLookups = (
  room: Room,
  jobs: readonly BackgroundJob[],
  listed: boolean,
  showRows = listed
): BackgroundJobLookups => {
  const mx = useMatrixClient();
  const [subStore, wfStore] = [getSubagentRunStore(mx), getWorkflowRunStore(mx)];
  const trust = useAgentTrustVersion(room.roomId, mx);
  const ignored = useIgnoredUsers();
  const candidates = useMemo(() => {
    void trust;
    return showRows
      ? jobs.filter(
          (job): job is SubagentJob =>
            job.kind === 'subagent' &&
            !!job.subagent &&
            !ignored.includes(job.agentId) &&
            isTrustedMindroomAgent(job.agentId, mx.getUserId(), room)
        )
      : [];
  }, [ignored, jobs, mx, room, showRows, trust]);
  const pickUnframed = useCallback(() => {
    const runs = subStore.runs(room.roomId);
    return candidates.filter((job) => !runOfJob(runs, job));
  }, [candidates, room.roomId, subStore]);
  // Receipt scans follow unframed scopes, not each tool or usage update on a framed row.
  const unframed = useRoomSelection(
    subStore,
    room.roomId,
    pickUnframed,
    (picked) => picked.map(sessionKey),
    showRows
  );
  const pickRuns = useCallback(() => {
    const all = subStore.runs(room.roomId);
    const turns = new Map(unframed.map((job) => [sessionKey(job), [] as SubagentRun[]]));
    if (turns.size)
      for (const run of all) {
        turns.get(receiptKey(run.sender, run.meta.threadId, run.meta.subagent))?.push(run);
      }
    for (const session of turns.values())
      session.sort((a, b) => b.meta.startedAt - a.meta.startedAt);
    return {
      runs: [...new Set(jobs.flatMap((job) => runOfJob(all, job) ?? []))],
      hints: new Map(
        unframed.map((job) => [
          sessionKey(job),
          previousHint(job, turns.get(sessionKey(job)) ?? []),
        ])
      ),
    };
  }, [jobs, room.roomId, subStore, unframed]);
  const pickWf = useCallback(
    () =>
      new Map(
        jobs.flatMap((j) => {
          const e =
            j.kind === 'workflow' && j.workflow ? wfStore.get(room.roomId, j.workflow) : undefined;
          return e && j.workflow ? [[j.workflow, e] as const] : [];
        })
      ),
    [jobs, room.roomId, wfStore]
  );
  const { runs, hints } = useRoomSelection(
    subStore,
    room.roomId,
    pickRuns,
    (p) => [p.runs.map((r) => shownOfRun(r, listed)), [...p.hints]],
    listed
  );
  const workflowRuns = useRoomSelection(
    wfStore,
    room.roomId,
    pickWf,
    (p) => [...p.values()].map((e) => shownOfWorkflowRun(e, listed)),
    listed
  );
  const { receipts, toolCallFor } = useReplyLookups(room, jobs, listed, unframed);
  return useMemo(
    () => ({
      runs,
      toolCallFor,
      workflowRuns,
      subagentHintFor: (job: BackgroundJob) => {
        if (!job.subagent) return undefined;
        const key = receiptKey(job.agentId, job.threadId, job.subagent);
        const prior = hints.get(key);
        const receipt = receipts.get(key);
        if (!receipt) return prior;
        return {
          title: prior?.title ?? receipt.title,
          previousModel: prior?.previousModel,
          requestedModel: prior?.previousModel ? undefined : receipt.requestedModel,
        };
      },
    }),
    [hints, receipts, runs, toolCallFor, workflowRuns]
  );
};
