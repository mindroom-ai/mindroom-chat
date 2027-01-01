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
  completedWorkflowCandidates,
  ROOM,
  START,
  VIEWER,
  runId,
  workflowContent,
  workflowEvent,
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
      completedWorkflows: completedWorkflowCandidates(
        events.filter((event) => parseWorkflowRunCard(event.getContent())),
        root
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
      activityFolds.map(({ eventIds, activity }) => ({
        hiddenIds: eventIds,
        count: activity.items.length,
        activity,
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
          isQuietMarkerRow: () => false,
          measureElement: () => undefined,
          renderEvent: (row, data, receipt) =>
            receipt ? (
              feature.renderEvent(row, data, receipt)
            ) : (
              <p data-source-row={row.index}>{row.eventId}</p>
            ),
          silentRuns: auditView,
          showFirstDate: true,
          threadUnreadId: '$wake1',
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

it('reveals original details, workflow actions and Graph within the dated, unread anchor', async () => {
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
  const receipt = container.querySelector<HTMLElement>('[data-message-id="$run1"]')!;
  expect(within(receipt).getByRole('button', { name: /👍\s*1/, pressed: true })).toBeTruthy();
  const copy = vi.spyOn(dom, 'copyToClipboard').mockResolvedValue(true);
  // jsdom has no layout, but the menu's focus trap needs visible items.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  fireEvent.keyDown(receipt, { key: 'ContextMenu' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Link' }));
  await waitFor(() =>
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('/$run1'), expect.any(HTMLElement))
  );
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

it('keeps Show all open across remount', () => {
  const { mount } = renderActivity(true);
  const rows = Array.from({ length: 11 }, (_, i) => wake(i + 1, 7));
  const first = mount(true, rows);
  fireEvent.click(screen.getByRole('button', { name: 'sample/widgets#7 · 11 updates' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  first.unmount();
  mount(true, rows);
  expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull();
  expect(screen.getAllByRole('button', { name: /Comment/ })).toHaveLength(11);
});

it('renders a paired quiet reply through the original timeline renderer at its source index', () => {
  const replyContent: Record<string, unknown> = {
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
    content: replyContent,
  });
  const { mount } = renderActivity(true);
  mount(true, [wake(1), workflow, wake(3), paired]);
  expect(screen.queryByText('$paired')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'sample/widgets#3 · 1 update' }));
  expect(screen.getByText('$paired').getAttribute('data-source-row')).toBe('3');
});

const auditForWake1 = (end: number) =>
  new MatrixEvent({
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    room_id: ROOM,
    sender: AGENT,
    event_id: '$audit',
    origin_server_ts: START + end,
    content: {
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

it('shows the silent audit’s trusted sender and individual duration without repeating the wake', () => {
  renderActivity(true).mount(true, [wake(1), workflow, wake(3)], [auditForWake1(1500)]);
  fireEvent.click(screen.getByRole('button', { name: 'sample/widgets#1 · 1 update' }));
  expect(screen.getByText('@sample')).toBeTruthy();
  expect(screen.queryByText(AGENT)).toBeNull();
  expect(screen.getByText('1s', { exact: true })).toBeTruthy();
  expect(screen.getAllByText('Inspect sample 1.')).toHaveLength(1);
});

it.each([false, true])('shows the classified PR wake details (inline edit: %s)', async (edited) => {
  const { mx, mount, timelineSet } = renderActivity(true);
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
  if (edited) {
    // Relation history can supply the latest visible edit without the SDK applying it to the row.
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
  }
  mount(true, [target, workflow], [auditForWake1(1750)]);
  const number = edited ? 2 : 1;
  fireEvent.click(screen.getByRole('button', { name: `sample/widgets#${number} · 1 update` }));
  expect(screen.queryByText(`Inspect sample ${number}.`)).toBeTruthy();
  expect(screen.queryByText(`Inspect sample ${edited ? 1 : 2}.`)).toBeNull();
  const copy = vi.spyOn(dom, 'copyToClipboard').mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Copy Text' }));
  await waitFor(() =>
    expect(copy).toHaveBeenCalledWith((edited ? latest : original).body, expect.any(HTMLElement))
  );
});

it.each([false, true])(
  'uses the original PR wake position before claiming its audit (conversation: %s)',
  (withConversation) => {
    const conversation = new MatrixEvent({
      type: 'm.room.message',
      room_id: ROOM,
      sender: VIEWER,
      event_id: '$conversation',
      origin_server_ts: START + 1500,
      content: { msgtype: 'm.text', body: 'Can we talk about this first?' },
    });
    const rows = [wake(1), ...(withConversation ? [conversation] : []), workflow, workflowEvent(3)];
    renderActivity().mount(false, rows, [auditForWake1(4000)]);
    const combined = screen.queryByRole('button', { name: '1 PR update · 2 workflows' });
    if (!withConversation) {
      expect(combined).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Checked 1 update/ })).toBeNull();
      return;
    }
    expect(combined).toBeNull();
    expect(screen.getByText('$conversation')).toBeTruthy();
    expect(screen.getByText('$run1')).toBeTruthy();
    expect(screen.getByText('$run3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Checked 1 update/ }));
    fireEvent.click(screen.getByRole('button', { name: /Pull request update/ }));
    expect(screen.getByText('Inspect sample 1.')).toBeTruthy();
  }
);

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
