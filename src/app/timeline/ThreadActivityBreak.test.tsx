// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { STREAM_STATUS_KEY } from '../matrix/protocol/aiRun';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  parseWorkflowRunCard,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../matrix/protocol/workflowRunContent';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { pendingRoomDestinationAtom } from '../navigation/destinationContext';
import { getWorkflowRunStore } from '../messages/live/workflowRunStore';
import {
  AGENT,
  completedWorkflowCandidates,
  ROOM,
  START,
  VIEWER,
  runId,
  workflowContent,
  workflowEvent,
} from '../messages/workflow-run/workflowRunEvents.test-utils';
import { ManualExpansionStateContext } from '../ui/manualExpansionState';
import { planQuietUpdates } from './quietUpdateFolds';
import { renderTimelineTiles } from './roomTimelineRows';
import { viewThreadTurnFolds } from './threadTurnFolds';
import { projectThreadSilentRuns } from './useThreadSilentRuns';
import type { TimelineMessageData } from './message-rendering/types';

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
const messageData = {
  threadSummaryTimeline: { hiddenEventIds: new Set() },
  secretRequestTimeline: { hiddenEventIds: new Set() },
} as unknown as TimelineMessageData;
const renderActivity = (startOpen = false) => {
  trustAgentsOfViewer(VIEWER);
  const mx = createClient({ baseUrl: 'https://example.test', userId: VIEWER });
  const room = new Room(ROOM, mx, VIEWER);
  const jotai = createStore();
  const manualExpansion = new Map<string, boolean>();
  const timelineSet = room.getUnfilteredTimelineSet();
  function Timeline({
    initiallyOpen,
    rows,
    audits,
  }: {
    initiallyOpen: boolean;
    rows: MatrixEvent[];
    audits: MatrixEvent[];
  }) {
    const { rows: events, view: auditView } = projectThreadSilentRuns(
      rows,
      audits,
      root,
      undefined,
      new Set(),
      room
    );
    const {
      activityFolds: [fold],
    } = planQuietUpdates(events, {
      room,
      timelineSetFor: () => timelineSet,
      isSkipped: () => false,
      protects: () => false,
      audits: auditView,
      completedWorkflows: completedWorkflowCandidates(
        events.filter((event) => parseWorkflowRunCard(event.getContent())),
        root
      ),
    });
    const [open, setOpen] = useState(initiallyOpen);
    const view = viewThreadTurnFolds(
      [{ ...fold!, hiddenIds: fold!.eventIds, count: 3 }],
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
          isQuietMarkerRow: () => false,
          measureElement: () => undefined,
          renderEvent: ({ eventId, index }) => <p data-source-row={index}>{eventId}</p>,
          silentRuns: auditView,
          showFirstDate: true,
          threadUnreadId: '$wake1',
          turnFolds: { view, toggle: () => setOpen(!open) },
        })}
      </>
    );
  }
  return {
    jotai,
    mx,
    mount: (
      initiallyOpen = startOpen,
      rows = [wake(1), workflow, wake(3)],
      audits: MatrixEvent[] = []
    ) =>
      render(
        <Provider store={jotai}>
          <MatrixClientProvider value={mx}>
            <ManualExpansionStateContext value={manualExpansion}>
              <Timeline initiallyOpen={initiallyOpen} rows={rows} audits={audits} />
            </ManualExpansionStateContext>
          </MatrixClientProvider>
        </Provider>
      ),
  };
};
afterEach(cleanup);

it('keeps one dated, unread anchor and reveals the original details and Graph directly from groups', () => {
  const { jotai, mx, mount } = renderActivity();
  const { container } = mount();
  const line = screen.getByRole('button', { name: '2 PR updates · 1 workflow' });
  const panel = document.getElementById(line.getAttribute('aria-controls')!);
  const anchor = line.closest('[data-index]')!;
  expect(line.getAttribute('aria-expanded')).toBe('false');
  expect(panel?.hidden).toBe(true);
  const dividers = screen.getAllByRole('separator');
  expect(dividers).toHaveLength(2);
  expect(dividers.every((divider) => anchor.contains(divider))).toBe(true);
  expect(getWorkflowRunStore(mx).getView(ROOM, runId(1))).toBeUndefined();
  line.focus();
  fireEvent.click(line);
  expect(document.activeElement).toBe(line);
  expect(line.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getAllByRole('separator')).toEqual(dividers);
  expect(container.querySelectorAll('[data-index]')).toHaveLength(1);
  expect(container.querySelector('[data-source-row]')).toBeNull();
  expect(container.querySelector('[data-trigger-wake-details]')).toBeNull();
  const pr = screen.getByRole('button', { name: 'sample/widgets#1 · 1 update' });
  fireEvent.click(pr);
  expect(
    within(document.getElementById(pr.getAttribute('aria-controls')!)!).getByText(
      'Inspect sample 1.'
    )
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Graph' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Workflows (1)' }));
  expect(container.querySelectorAll('[data-workflow-run-card]')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
  expect(jotai.get(pendingRoomDestinationAtom)).toMatchObject({
    id: 'workflow',
    threadId: root,
    request: runId(1),
  });
});

it('shows chronological rows in timestamp order and remembers the mode and expansion across remount', () => {
  const { mount } = renderActivity(true);
  const { unmount } = mount();
  fireEvent.click(screen.getByRole('button', { name: 'View by time' }));
  const disclosures = screen
    .getAllByRole('button')
    .filter((button) => /Comment|Example workflow/.test(button.textContent ?? ''));
  expect(disclosures.map((button) => button.querySelector('time')?.dateTime)).toEqual(
    [1, 2, 3].map((seconds) => new Date(START + seconds * 1000).toISOString())
  );
  expect(
    screen.getByRole('button', { name: /Example workflow 1/ }).querySelector('bdi')?.textContent
  ).toBe('Example workflow 1');
  const secondPr = screen.getByRole('button', { name: /sample\/widgets#3.*Comment/ });
  fireEvent.click(secondPr);
  expect(screen.getByText('Inspect sample 3.')).toBeTruthy();
  unmount();
  mount();
  expect(screen.getByRole('button', { name: 'Group by source' })).toBeTruthy();
  expect(
    screen.getByRole('button', { name: /sample\/widgets#3.*Comment/ }).getAttribute('aria-expanded')
  ).toBe('true');
  expect(screen.getByText('Inspect sample 3.')).toBeTruthy();
});

it('renders a paired quiet reply through the original timeline renderer at its source index', () => {
  const paired = new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    sender: AGENT,
    event_id: '$paired',
    origin_server_ts: START + 4000,
    content: {
      msgtype: 'm.text',
      body: 'NO_REPLY',
      [STREAM_STATUS_KEY]: 'completed',
      'm.relates_to': { 'io.mindroom.in_reply_to': { event_id: '$wake3' } },
    },
  });
  const { mount } = renderActivity(true);
  mount(true, [wake(1), workflow, wake(3), paired]);
  expect(screen.queryByText('$paired')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'sample/widgets#3 · 1 update' }));
  expect(screen.getByText('$paired').getAttribute('data-source-row')).toBe('3');
});

it('shows the same trusted sender label as a standalone silent audit', () => {
  const audit = new MatrixEvent({
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    room_id: ROOM,
    sender: AGENT,
    event_id: '$audit',
    origin_server_ts: START + 1500,
    content: {
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'example',
        agent_name: 'sample',
        trigger_event_id: '$wake1',
        outcome: 'no_report',
        started_at_ms: START + 1000,
        ended_at_ms: START + 1500,
      },
    },
  });
  renderActivity(true).mount(true, [wake(1), workflow, wake(3)], [audit]);
  fireEvent.click(screen.getByRole('button', { name: 'sample/widgets#1 · 1 update' }));
  expect(screen.getByText('@sample')).toBeTruthy();
  expect(screen.queryByText(AGENT)).toBeNull();
});

it('keeps PR and workflow sections open when an older row becomes their first member', () => {
  const { mount } = renderActivity(true);
  const rows = [wake(1, 7), workflow, wake(3)];
  const { unmount } = mount(true, rows);
  for (const name of ['sample/widgets#7 · 1 update', 'Workflows (1)'])
    fireEvent.click(screen.getByRole('button', { name }));
  unmount();
  mount(true, [wake(0, 7), workflowEvent(0, { ts: START + 500 }), ...rows]);
  for (const name of ['sample/widgets#7 · 2 updates', 'Workflows (2)'])
    expect(screen.getByRole('button', { name }).getAttribute('aria-expanded')).toBe('true');
});
