// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { createEditor } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import * as dom from '../lib/dom';
import { AutoDiscoveryInfoProvider } from '../matrix/hooks/useAutoDiscoveryInfo';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  getPowersLevelFromMatrixEvent,
  PowerLevelsContextProvider,
} from '../matrix/hooks/usePowerLevels';
import { STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import {
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../matrix/protocol/longText';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  parseWorkflowRunCard,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../matrix/protocol/workflowRunContent';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { pendingRoomDestinationAtom } from '../navigation/destinationContext';
import { getWorkflowRunStore } from '../messages/live/workflowRunStore';
import { NO_MODEL_CHANGES } from '../messages/modelChanges';
import { NO_VOICE_TRANSCRIPTS } from '../messages/voiceTranscripts';
import {
  AGENT,
  completedWorkflowIds,
  ROOM,
  START,
  VIEWER,
  runId,
  workflowContent,
} from '../messages/workflow-run/workflowRunEvents.test-utils';
import { MessageLayout } from '../preferences/settings';
import { ManualExpansionStateContext } from '../ui/manualExpansionState';
import { planQuietUpdates } from './quietUpdateFolds';
import { renderTimelineTiles } from './roomTimelineRows';
import { viewThreadTurnFolds } from './threadTurnFolds';
import { projectThreadSilentRuns } from './useThreadSilentRuns';
import type { TimelineMessageData } from './message-rendering/types';
import { useTimelineMessageFeature } from './message-rendering/useTimelineMessageFeature';

vi.unmock('../ui/glass/GlassPrimitives');

const root = '$root';
const wake = (index: number, number = index) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    sender: AGENT,
    event_id: `$wake${index}`,
    origin_server_ts: START + index * 1000,
    content: {
      msgtype: 'm.text',
      [SOURCE_KIND_KEY]: 'reactive_trigger',
      body: `Inspect sample ${index}.\n<untrusted_event_data>\n${JSON.stringify({
        source_type: 'github_pr',
        data: { repo: 'sample/widgets', number, items: [{ type: 'comment' }] },
      })}\n</untrusted_event_data>`,
    },
  });
const content = workflowContent(1);
const workflow = new MatrixEvent({
  type: 'm.room.message',
  room_id: ROOM,
  sender: AGENT,
  event_id: '$run1',
  origin_server_ts: START + 2000,
  content: {
    ...content,
    [WORKFLOW_RUN_CONTENT_KEY]: { ...content[WORKFLOW_RUN_CONTENT_KEY], graph: { log: ['Done'] } },
  },
});
const messageData: TimelineMessageData = {
  threadRecordMap: new Map(),
  approvalTimeline: {
    hiddenEventIds: new Set(),
    historyByResponseId: new Map(),
    fallbackGroupsByEventId: new Map(),
  },
  threadSummaryTimeline: { hiddenEventIds: new Set(), markersByEventId: new Map() },
  secretRequestTimeline: { hiddenEventIds: new Set() },
  voiceTranscripts: NO_VOICE_TRANSCRIPTS,
  modelChanges: NO_MODEL_CHANGES,
  handleOpenReply: () => undefined,
};
const renderActivity = (startOpen = false) => {
  trustAgentsOfViewer(VIEWER);
  const mx = createClient({ baseUrl: 'https://example.test', userId: VIEWER });
  const room = new Room(ROOM, mx, VIEWER);
  const jotai = createStore();
  const manualExpansion = new Map<string, boolean>();
  const timelineSet = room.getUnfilteredTimelineSet();
  const editor = createEditor();
  timelineSet.relations.aggregateChildEvent(
    new MatrixEvent({
      type: 'm.reaction',
      room_id: ROOM,
      sender: VIEWER,
      event_id: '$reaction',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$run1', key: '👍' } },
    })
  );
  function Timeline({
    initiallyOpen,
    rows,
    audits,
    loadOlderAt,
  }: {
    initiallyOpen: boolean;
    rows: MatrixEvent[];
    audits: MatrixEvent[];
    loadOlderAt?: number;
  }) {
    const { rows: events, view: auditView } = projectThreadSilentRuns(
      rows,
      audits,
      root,
      undefined,
      new Set(),
      room
    );
    const { activityFolds } = planQuietUpdates(events, {
      room,
      timelineSetFor: () => timelineSet,
      isSkipped: () => false,
      breakBefore: (_event, index) => index - 1 === loadOlderAt,
      protects: () => false,
      audits: auditView,
      completedWorkflowIds: completedWorkflowIds(
        events.filter((event) => parseWorkflowRunCard(event.getContent()))
      ),
    });
    const [open, setOpen] = useState(initiallyOpen);
    const feature = useTimelineMessageFeature({
      room,
      editor,
      threadId: root,
      showThreadRepliesInRoom: false,
      messageLayout: MessageLayout.Modern,
      messageSpacing: '400',
      hideActivity: false,
    });
    const view = viewThreadTurnFolds(
      activityFolds.map(({ eventIds, count, prCount, lastTs }) => ({
        hiddenIds: eventIds,
        count,
        activity: { prCount, lastTs },
      })),
      () => open
    );
    return (
      <>
        {renderTimelineTiles({
          virtualItems: events.map((event, index) => ({
            index,
            key: event.getId()!,
            start: 0,
            end: 0,
            size: index ? 0 : 40,
            lane: 0,
          })),
          threadId: root,
          threadEvents: events,
          timelineSet,
          messageData,
          focusItem: undefined,
          ignoredUsersSet: new Set(),
          showHiddenEvents: false,
          isQuietMarkerRow: feature.isQuietMarkerRow,
          joinsQuietMarkerRun: feature.joinsQuietMarkerRun,
          measureElement: () => undefined,
          renderEvent: feature.renderEvent,
          silentRuns: auditView,
          showFirstDate: true,
          threadUnreadId: audits[0]?.getId() ?? '$wake1',
          threadLoadOlderAt: loadOlderAt,
          threadLoadOlderNode: <button type="button">Load older</button>,
          turnFolds: { view, toggle: () => setOpen(!open) },
        })}
      </>
    );
  }
  return {
    jotai,
    mx,
    timelineSet,
    mount: (
      initiallyOpen = startOpen,
      rows = [wake(1), workflow, wake(3)],
      audits: MatrixEvent[] = [],
      loadOlderAt?: number
    ) =>
      render(
        <Provider store={jotai}>
          <MatrixClientProvider value={mx}>
            <AutoDiscoveryInfoProvider
              value={{ 'm.homeserver': { base_url: 'https://example.test' } }}
            >
              <PowerLevelsContextProvider value={getPowersLevelFromMatrixEvent()}>
                <ManualExpansionStateContext value={manualExpansion}>
                  <MemoryRouter>
                    <Timeline
                      initiallyOpen={initiallyOpen}
                      rows={rows}
                      audits={audits}
                      loadOlderAt={loadOlderAt}
                    />
                  </MemoryRouter>
                </ManualExpansionStateContext>
              </PowerLevelsContextProvider>
            </AutoDiscoveryInfoProvider>
          </MatrixClientProvider>
        </Provider>
      ),
  };
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows the original timeline messages and controls only while the activity is open', async () => {
  const { jotai, mx, mount } = renderActivity();
  const { container } = mount();
  const line = screen.getByRole('button', { name: '2 PR updates · 1 workflow' });
  const rows = () => Array.from(container.querySelectorAll<HTMLElement>('[data-message-item]'));
  const identity = (row: HTMLElement) =>
    (row.matches('[data-message-id]') ? row : row.querySelector('[data-message-id]'))?.getAttribute(
      'data-message-id'
    );
  const dividers = screen.getAllByRole('separator');
  expect(dividers).toHaveLength(2);
  expect(line.getAttribute('aria-expanded')).toBe('false');
  expect(rows()).toHaveLength(0);
  expect(getWorkflowRunStore(mx).getView(ROOM, runId(1))).toBeUndefined();

  line.focus();
  fireEvent.click(line);
  expect(document.activeElement).toBe(line);
  expect(line.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getAllByRole('separator')).toEqual(dividers);
  expect(rows().map(identity)).toEqual(['$wake1', '$run1', '$wake3']);
  for (const id of ['$wake1', '$run1', '$wake3']) {
    expect(container.querySelectorAll(`[data-message-id="${id}"]`)).toHaveLength(1);
  }
  fireEvent.click(within(rows()[0]!).getByRole('button', { name: /Pull request update/ }));
  expect(screen.getByText('Inspect sample 1.')).toBeTruthy();
  expect(container.querySelectorAll('[data-workflow-run-card]')).toHaveLength(1);
  const card = rows()[1]!;
  expect(within(card).getByRole('button', { name: /👍\s*1/, pressed: true })).toBeTruthy();
  const copy = vi.spyOn(dom, 'copyToClipboard').mockResolvedValue(true);
  // jsdom has no layout, but the menu's focus trap needs visible items.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  fireEvent.keyDown(card, { key: 'ContextMenu' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Link' }));
  await waitFor(() =>
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('/$run1'), expect.any(HTMLElement))
  );
  fireEvent.click(within(card).getByRole('button', { name: 'Graph' }));
  expect(jotai.get(pendingRoomDestinationAtom)).toMatchObject({
    id: 'workflow',
    threadId: root,
    request: runId(1),
  });

  fireEvent.click(line);
  expect(line.getAttribute('aria-expanded')).toBe('false');
  expect(rows()).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Graph' })).toBeNull();
  expect(screen.getAllByRole('separator')).toEqual(dividers);
});

it('reveals the native NO_REPLY row at its source index and counts it with its wake', () => {
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: 'NO_REPLY',
    [STREAM_STATUS_KEY]: 'completed',
    'm.relates_to': { 'io.mindroom.in_reply_to': { event_id: '$wake3' } },
  };
  const paired = new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    sender: AGENT,
    event_id: '$paired',
    origin_server_ts: START + 4000,
    content,
  });
  const { container } = renderActivity().mount(false, [wake(1), workflow, wake(3), paired]);
  const row = () => container.querySelector('[data-message-id="$paired"]');
  expect(row()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '2 PR updates · 1 workflow' }));
  expect(row()?.getAttribute('data-message-item')).toBe('3');
  expect(within(row() as HTMLElement).getByText('NO_REPLY')).toBeTruthy();
});

const auditForWake1 = (end: number) =>
  new MatrixEvent({
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    room_id: ROOM,
    sender: AGENT,
    event_id: '$audit',
    origin_server_ts: START + end,
    content: {
      'io.mindroom.tool_trace': {
        version: 2,
        events: [
          { type: 'tool_call_completed', tool_name: 'read_sensor', result_preview: 'Sample read' },
        ],
      },
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'example',
        agent_name: 'sample',
        trigger_event_id: '$wake1',
        outcome: 'no_report',
        started_at_ms: START + 1000,
        ended_at_ms: START + end,
      },
    },
  });

it('opens the original Checked details and tools using the latest wake, not a stale sidecar', async () => {
  const { mx, mount, timelineSet } = renderActivity();
  vi.spyOn(mx, 'getVersions').mockRejectedValue(new Error('Unexpected request'));
  const original = wake(1).getContent();
  const latest = wake(2).getContent();
  const preview = withLongTextSidecarMetadata(
    {
      msgtype: 'm.file',
      url: 'mxc://example.test/activity-original',
      body: 'Preview only',
      [SOURCE_KIND_KEY]: 'reactive_trigger',
    },
    500
  );
  const target = new MatrixEvent({ ...wake(1).event, content: preview });
  await hydrateLongTextSource(
    getLongTextSource(preview)!,
    async () => JSON.stringify(original),
    mx
  );
  // Relation history can supply the visible edit before the SDK applies it to the event.
  timelineSet.relations.aggregateChildEvent(
    new MatrixEvent({
      ...wake(2).event,
      event_id: '$wake-edit',
      origin_server_ts: START + 1500,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$wake1' },
        'm.new_content': latest,
      },
    })
  );
  expect(target.getContent().msgtype).toBe('m.file');
  const { container } = mount(false, [target, workflow], [auditForWake1(1750)]);
  const line = screen.getByRole('button', { name: '1 PR update · 1 workflow' });
  expect(container.querySelector('[data-silent-run-break]')).toBeNull();
  fireEvent.click(line);
  expect(container.querySelectorAll('[data-silent-run-break]')).toHaveLength(1);
  expect(screen.getAllByRole('separator')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: /1 update.*nothing to report/i }));
  fireEvent.click(screen.getByRole('button', { name: /Pull request update/ }));
  expect(screen.getAllByText('Inspect sample 2.')).toHaveLength(1);
  expect(screen.queryByText('Inspect sample 1.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /read.sensor/i }));
  expect(screen.getByText('Sample read')).toBeTruthy();
  const copy = vi.spyOn(dom, 'copyToClipboard').mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Copy Text' }));
  await waitFor(() => expect(copy).toHaveBeenCalledWith(latest.body, expect.any(HTMLElement)));
  fireEvent.click(line);
  expect(container.querySelector('[data-silent-run-break]')).toBeNull();
});

it('folds an audited PR wake with the next workflow immediately below Load older', () => {
  const threadRoot = new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    sender: VIEWER,
    event_id: root,
    origin_server_ts: START,
    content: { msgtype: 'm.text', body: 'Thread root' },
  });
  renderActivity().mount(false, [threadRoot, wake(1), workflow], [auditForWake1(1500)], 0);
  const loadOlder = screen.getByRole('button', { name: 'Load older' });
  const activity = screen.getByRole('button', { name: '1 PR update · 1 workflow' });
  expect(
    loadOlder.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Checked 1 update/ })).toBeNull();
});
