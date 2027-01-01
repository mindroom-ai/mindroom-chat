import { createClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { AGENT, ROOM, START, VIEWER } from '../messages/workflow-run/workflowRunEvents.test-utils';
import { planQuietUpdates, type QuietUpdateRules } from './quietUpdateFolds';
import { projectThreadSilentRuns } from './useThreadSilentRuns';

export const ROOT = '$root';
export const event = (
  id: string,
  ts: number,
  content: Record<string, unknown>,
  sender = AGENT,
  type = 'm.room.message'
) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender,
    origin_server_ts: START + ts,
    type,
    content,
  });
export const prData = { repo: 'sample/widgets', number: 7, items: [{ type: 'comment' }] };
export const wakeContent = (data: unknown = prData) => ({
  msgtype: 'm.text',
  body: `Check the update.\n<untrusted_event_data>\n${JSON.stringify({ source_type: 'github_pr', data })}\n</untrusted_event_data>`,
  [SOURCE_KIND_KEY]: 'reactive_trigger',
});
export const wake = (ts: number, data?: unknown, sender?: string) =>
  event(`$pr${ts}`, ts, wakeContent(data), sender);
export const reply = (ts: number, target?: string) =>
  event(`$reply${ts}`, ts, {
    msgtype: 'm.text',
    body: 'NO_REPLY',
    [STREAM_STATUS_KEY]: 'completed',
    'm.relates_to': target ? { 'io.mindroom.in_reply_to': { event_id: target } } : undefined,
  });
export const run = (ts: number, trigger: string) =>
  event(
    `$audit${ts}`,
    ts,
    {
      'm.relates_to': { rel_type: RelationType.Reference, event_id: ROOT },
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'example',
        agent_name: 'sample',
        trigger_event_id: trigger,
        description: 'Check sample/widgets#7',
        outcome: 'no_report',
        started_at_ms: START,
        ended_at_ms: START + ts,
      },
    },
    AGENT,
    SILENT_SCHEDULE_RUN_EVENT_TYPE
  );
export const fixture = (overrides?: Partial<QuietUpdateRules>) => {
  trustAgentsOfViewer(VIEWER);
  const mx = createClient({ baseUrl: 'https://example.test', userId: VIEWER });
  const room = new Room(ROOM, mx, VIEWER);
  mx.store.storeRoom(room);
  const rules: QuietUpdateRules = {
    room,
    timelineSetFor: () => room.getUnfilteredTimelineSet(),
    isSkipped: () => false,
    protects: () => false,
    completedWorkflowIds: new Set(),
    ...overrides,
  };
  return {
    mx,
    room,
    rules,
    plan: (events: MatrixEvent[]) => planQuietUpdates(events, rules),
    project: (
      events: MatrixEvent[],
      audits: MatrixEvent[],
      ignored = new Set<string>(),
      showHiddenEvents = false
    ) => projectThreadSilentRuns(events, audits, ROOT, undefined, ignored, room, showHiddenEvents),
  };
};
export const inThread = (row: MatrixEvent) => {
  const content = row.getContent<{ 'm.relates_to'?: Record<string, unknown> }>();
  return new MatrixEvent({
    ...row.event,
    content: {
      ...content,
      'm.relates_to': {
        ...content['m.relates_to'],
        rel_type: RelationType.Thread,
        event_id: ROOT,
      },
    },
  });
};
