// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { screen, within } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { pendingRoomDestinationAtom } from '../navigation/destinationContext';
import { isPassiveService, type BackgroundJob } from '../matrix/protocol/backgroundJobsContract';
import type { SubagentMeta } from '../matrix/protocol/subagentFrame';
import type { ToolTraceEvent } from '../matrix/protocol/toolTrace';
import { getSubagentRunStore } from '../messages/live/subagentRunStore';
import { getWorkflowRunStore } from '../messages/live/workflowRunStore';
import { PaneCollapsedContext } from '../lib/hooks/usePaneCollapsed';
import { BackgroundJobsBar } from './BackgroundJobsBar';
import { readSubagentReceipt } from './subagentJobHints';
import { BackgroundJobRow } from './BackgroundJobRow';
import type { BackgroundJobsBarItem } from './backgroundJobsPresentation';
import { keepCancelsOf } from '../matrix/state/sentCancels';
import { showUsageDetails } from '../../test/utils/showUsageDetails';

const state = vi.hoisted(() => ({
  jobs: [] as BackgroundJob[],
  total: undefined as number | undefined,
  passiveTotal: undefined as number | undefined,
  send: vi.fn(),
}));
// One client, whose sends go to the test's current `send`, so the stores it keys stay.
const mx = vi.hoisted(() => ({
  getUserId: () => '@me:example.org',
  sendEvent: (...args: unknown[]) => state.send(...args),
  makeTxnId: () => 'txn',
}));
vi.mock('../matrix/hooks/useRoomBackgroundJobs', () => ({
  useRoomBackgroundJobs: () => {
    const total = state.total ?? state.jobs.length;
    const passiveTotal = state.passiveTotal ?? state.jobs.filter(isPassiveService).length;
    return { jobs: state.jobs, total, passiveTotal, activeTotal: total - passiveTotal };
  },
}));
vi.mock('../matrix/hooks/useIgnoredUsers', () => {
  const ignored: string[] = [];
  return { useIgnoredUsers: () => ignored };
});
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mx,
}));
const navigation = vi.hoisted(() => ({ navigateRoomThread: vi.fn() }));
vi.mock('../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => navigation }));
// The room's signals, which a bar follows only while it shows a tool job's call.
const signals = vi.hoisted(() => ({ subscribe: vi.fn(() => () => undefined) }));
vi.mock('../threads/cross-room/threadSignalsReader', () => ({
  subscribeRoomSignals: signals.subscribe,
}));
vi.mock('../threads/fork/ThreadForkDivider', () => ({
  useThreadTitle: (_room: unknown, threadId: string) => `Title of ${threadId}`,
}));
vi.mock('./BackgroundJobsBar.css', () => ({
  Anchor: 'Anchor',
  Listed: 'Listed',
  Bar: 'Bar',
  Status: 'Status',
  Action: 'Action',
  Toggle: 'Toggle',
  TitleIcon: 'TitleIcon',
  Title: 'Title',
  CompactTitle: 'CompactTitle',
  Chevron: 'Chevron',
  Jobs: 'Jobs',
  JobList: 'JobList',
  GroupHeading: 'GroupHeading',
  GroupName: 'GroupName',
  ColumnName: 'ColumnName',
  StatColumn: 'StatColumn',
  Job: 'Job',
  Nested: 'Nested',
  Stack: 'Stack',
  StackedLogo: 'StackedLogo',
  JobText: 'JobText',
  Headline: 'Headline',
  Detail: 'Detail',
  Task: 'Task',
  RowOpen: 'RowOpen',
  Name: 'Name',
  Model: 'Model',
  Resumed: 'Resumed',
  Activity: 'Activity',
  Preview: 'Preview',
  Pill: { waiting: 'Pill', stopping: 'Pill', ended: 'Pill', failed: 'Pill' },
  PillButton: 'PillButton',
  PillHint: 'PillHint',
  PillText: 'PillText',
  PillIcon: 'PillIcon',
  WithThreads: 'WithThreads',
  WithServiceInventory: 'WithServiceInventory',
  Num: 'Num',
  Stat: 'Stat',
  Actions: 'Actions',
  IconButton: 'IconButton',
  StopButton: 'StopButton',
  StopAll: 'StopAll',
  StopLabel: 'StopLabel',
  Stopping: 'Stopping',
  Summary: 'Summary',
  SummarySeparator: 'SummarySeparator',
  SummaryWaiting: 'SummaryWaiting',
  SummaryWaitingIcon: 'SummaryWaitingIcon',
  SummaryWaitingText: 'SummaryWaitingText',
  Elapsed: 'Elapsed',
  ElapsedCaption: 'ElapsedCaption',
  Alert: 'Alert',
  ToolName: 'ToolName',
  Folded: 'Folded',
  FoldedText: 'FoldedText',
  FoldedToggle: 'FoldedToggle',
  FoldedActions: 'FoldedActions',
  Quiet: 'Quiet',
}));
vi.mock('./InlineTyping.css', () => ({
  InlineTyping: 'InlineTyping',
  Trigger: 'Trigger',
  Name: 'Name',
  VisuallyHidden: 'VisuallyHidden',
}));
const reviewDialog = vi.hoisted(() => ({
  lastProps: undefined as
    | {
        room: Room;
        job: BackgroundJobsBarItem;
        viewThreadId: string | null;
        onClose: () => void;
        returnFocus: React.RefObject<HTMLElement | null>;
        focusConversation?: () => void;
        fallbackFocus?: () => void;
      }
    | undefined,
}));
vi.mock('./JobApprovalDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./JobApprovalDialog')>();
  return {
    ...actual,
    JobApprovalDialog: (props: {
      room: Room;
      job: BackgroundJobsBarItem;
      viewThreadId: string | null;
      onClose: () => void;
      returnFocus: React.RefObject<HTMLElement | null>;
      focusConversation?: () => void;
      fallbackFocus?: () => void;
    }) => {
      reviewDialog.lastProps = props;
      return (
        <div
          data-testid="job-approval-dialog"
          data-job-id={props.job.jobId}
          data-view-thread-id={props.viewThreadId ?? ''}
        >
          <button type="button" data-close-review="" onClick={props.onClose}>
            Close review
          </button>
        </div>
      );
    },
  };
});
vi.mock('../subagents/RunLogo.css', () => ({
  Logo: 'Logo',
  Dot: { running: 'Dot', waiting: 'Dot', stopping: 'Dot', stopped: 'Dot', finished: 'Dot' },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      `${key}${values ? JSON.stringify(values) : ''}`,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

const job = (jobId: string, overrides: Partial<BackgroundJob> = {}): BackgroundJob => ({
  jobId,
  agentId: '@mindroom_code:example.org',
  threadId: '$thread',
  kind: 'tool',
  tool: `tool_${jobId}`,
  status: 'running',
  startedAt: '2026-10-11T00:00:00+00:00',
  ...overrides,
});

const room = {
  roomId: '!room:example.org',
  currentState: { getStateEvents: () => [] },
  getMember: () => null,
  getEventForTxnId: () => undefined,
  // The agent's reply is not loaded, so it never reads as streaming.
  getThread: () => null,
  getLiveTimeline: () => ({ getEvents: () => [] }),
  getUnfilteredTimelineSet: () => undefined,
  getJoinedMembers: () => [],
  on: () => undefined,
  removeListener: () => undefined,
} as unknown as Room;
let container: HTMLDivElement;
let root: Root;

const render = (
  threadId: string | null = '$thread',
  canCancel = true,
  readOnly = false,
  targetRoom: Room = room,
  focusConversation?: () => void,
  typingNames?: readonly string[]
) =>
  act(() => {
    root.render(
      <BackgroundJobsBar
        room={targetRoom}
        threadId={threadId}
        canCancel={canCancel}
        readOnly={readOnly}
        focusConversation={focusConversation}
        typingNames={typingNames}
      />
    );
  });
const tr = (key: string, values: Record<string, unknown>) => `${key}${JSON.stringify(values)}`;
// Without the usage details, a tool job's Stop names it as its row does: what it does, in words.
const taskName = (tool: string) => tr('mindroomUi.backgroundJobs.toolNames.use', { tool });
const cancelA = tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: taskName('tool a') });
const cancelB = tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: taskName('tool b') });
const stoppingA = tr('mindroomUi.backgroundJobs.stoppingJob', { tool: taskName('tool a') });
const title = () => container.querySelector('[role="region"]')?.getAttribute('aria-label');
const click = (label: string) =>
  act(async () => {
    button(label)?.click();
  });
const button = (label: string) =>
  [...container.querySelectorAll('button')].find(
    (item) => item.getAttribute('aria-label') === label || item.textContent === label
  );
const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-expanded]');
const expand = () =>
  act(() => {
    toggle()?.click();
  });
// jsdom has no PointerEvent; React reads the pointer type from the native event.
const pointer = (
  type: 'pointerover' | 'pointerout' | 'pointerdown',
  pointerType: string,
  target: Element | null = container.querySelector('[role="region"]'),
  relatedTarget: Element | null = null
) =>
  act(() => {
    const event = new MouseEvent(type, { bubbles: true, relatedTarget });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    target?.dispatchEvent(event);
  });

beforeEach(() => {
  keepCancelsOf(room.roomId, new Set());
  navigation.navigateRoomThread.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.jobs = [];
  state.total = undefined;
  state.passiveTotal = undefined;
  reviewDialog.lastProps = undefined;
  state.send = vi.fn().mockResolvedValue({ event_id: '$sent' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  getDefaultStore().set(pendingRoomDestinationAtom, undefined);
  getSubagentRunStore(mx as never).clear();
  vi.unstubAllGlobals();
  showUsageDetails(false);
});

it('renders nothing without jobs', () => {
  render();
  expect(container.innerHTML).toBe('');
});

it('shows one job folded as its row on the title line, which lists it as several do', () => {
  state.jobs = [job('a')];
  render();
  // Without the usage details, the bar's title says it runs its task, named in words as its row's
  // headline.
  expect(title()).toBe(tr('mindroomUi.backgroundJobs.running', { tool: taskName('tool a') }));
  // How it stands is said apart, since its row's title is the job itself.
  expect(screen.getByRole('status').textContent).toBe(title());
  expect(toggle()?.querySelector('[role="status"]')).toBeNull();
  // With them, by its tool.
  act(() => showUsageDetails());
  expect(title()).toBe('mindroomUi.backgroundJobs.running{"tool":"tool_a"}');
  act(() => showUsageDetails(false));
  expect(container.querySelector('.Jobs')).toBeNull();
  const folded = container.querySelector('[data-job-folded]');
  expect(folded?.querySelector('.Logo')).not.toBeNull();
  // Without the usage details, its headline says what the tool does, in words.
  expect(folded?.querySelector('.Task')?.textContent).toBe(taskName('tool a'));
  // Its Stop names the task it stops, with its icon only, as a listed row's.
  expect(button(cancelA)?.getAttribute('title')).toBe(cancelA);
  expect(button(cancelA)?.textContent).toBe('');
  // Its title lists it: the same row in the table, the count on the title line, Stop task.
  expect(toggle()?.textContent).toBe(taskName('tool a'));
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  toggle()?.focus();
  expand();
  expect(container.querySelectorAll('.Jobs li')).toHaveLength(1);
  expect(container.querySelector('[data-job-folded]')).toBeNull();
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelector('.Title')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.jobTotal', { count: 1 })
  );
  expect(container.querySelector('.Summary')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.tools', { count: 1 })
  );
  // Focus follows the title to its new place.
  expect(document.activeElement).toBe(toggle());
  // One job has one Stop, the labelled one under the list, not its row's icon too.
  const stops = [...container.querySelectorAll('button[data-cancel-job]')];
  expect(stops.map((stop) => stop.textContent)).toEqual(['mindroomUi.backgroundJobs.stopTask']);
  expect(container.querySelector('.Jobs [data-cancel-job]')).toBeNull();
  // Escape folds it back, with focus on its title.
  act(() => {
    toggle()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.querySelector('[data-job-folded]')).not.toBeNull();
  expect(document.activeElement).toBe(toggle());
});

it('opens inline typing details without listing the job or putting the live status in a button', () => {
  state.jobs = [job('a')];
  render(null, true, false, room, undefined, ['Avery']);
  const folded = container.querySelector('[data-job-folded]')!;
  const inline = folded.querySelector<HTMLElement>('[data-inline-typing]')!;
  const message = tr('featureUi.room.typing.statusSingle', { names: '\u2068Avery\u2069' });
  const trigger = within(inline).getByRole('button', { name: 'Avery' });
  expect(trigger.querySelector('b[dir="auto"]')?.textContent).toBe('Avery');
  expect(inline.closest('button')).toBeNull();
  expect(folded.firstElementChild).toBe(inline);
  expect(inline.nextElementSibling?.matches('[data-job-logo]')).toBe(true);
  const stop = button(cancelA)!;
  expect(toggle()!.compareDocumentPosition(stop)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(trigger.nextElementSibling?.matches('[role="status"]')).toBe(true);
  expect(trigger.nextElementSibling?.textContent).toBe(message);

  act(() => trigger.click());
  expect(screen.getByRole('tooltip').textContent).toBe(message);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('[data-job-folded]')).toBe(folded);
  expect(screen.queryByRole('listitem')).toBeNull();
});

it('keeps one jobs status outside the toggle when a compact typing count appears', () => {
  state.jobs = [job('a'), job('b', { status: 'awaiting_approval' })];
  state.total = 7;
  render(null);
  const heading = tr('mindroomUi.backgroundJobs.jobCountShowing', { count: 7, shown: 2 });
  const jobsToggle = toggle()!;
  expect(screen.getByRole('status').textContent).toBe(heading);

  render(null, true, false, room, undefined, ['Avery', 'ميكا']);
  const inline = container.querySelector<HTMLElement>('[data-inline-typing]')!;
  const message = tr('featureUi.room.typing.statusMultiple', {
    names: '\u2068Avery\u2069 and \u2068ميكا\u2069',
  });
  const stopAll = screen.getByRole('button', { name: 'mindroomUi.backgroundJobs.stopAll' });
  const count = tr('featureUi.room.typing.inlineCount', { count: 2 });
  const trigger = within(inline).getByRole('button', { name: count });
  expect(inline.nextElementSibling).toBe(jobsToggle);
  expect(jobsToggle.compareDocumentPosition(stopAll)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(inline.dataset.typingCount).toBe('2');
  expect(trigger.textContent).toBe(count);
  expect(within(inline).getByRole('status').textContent).toBe(message);
  expect(screen.getAllByRole('status').map((status) => status.textContent)).toEqual([
    heading,
    message,
  ]);
  expect(within(jobsToggle).queryByRole('status')).toBeNull();
  const compactTitle = jobsToggle.querySelector('.CompactTitle');
  expect(compactTitle?.hasAttribute('aria-hidden')).toBe(false);
  expect(compactTitle?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.compactCount', { count: 7 })
  );
  expect(jobsToggle.querySelector('[data-needs-approval]')).toBeTruthy();

  act(() => trigger.click());
  expect(screen.getByRole('tooltip').textContent).toBe(message);
  expect(jobsToggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('listitem')).toBeNull();
});

it('shows the next job folded after the list it was pinned open in emptied', async () => {
  vi.useFakeTimers();
  try {
    state.jobs = [job('a')];
    render();
    expand();
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    state.jobs = [];
    render();
    await act(() => vi.advanceTimersByTime(2_000));
    expect(container.innerHTML).toBe('');
    state.jobs = [job('b')];
    render();
    expect(container.querySelector('[data-job-folded]')).not.toBeNull();
    expect(container.querySelector('.Jobs')).toBeNull();
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  } finally {
    vi.useRealTimers();
  }
});

it("names each listed job's Stop the task it stops, with its icon only", () => {
  state.jobs = [job('a'), job('b')];
  render();
  expand();
  expect(button(cancelA)?.getAttribute('title')).toBe(cancelA);
  expect(button(cancelB)?.getAttribute('title')).toBe(cancelB);
  expect(button(cancelA)?.textContent).toBe('');
});

it('keeps the jobs it showed for a moment after they end, as finished and without Stop', async () => {
  vi.useFakeTimers();
  try {
    state.jobs = [job('a')];
    render();
    state.jobs = [];
    render();
    expect(title()).toBe(tr('mindroomUi.backgroundJobs.finished', { tool: taskName('tool a') }));
    expect(button(cancelA)).toBeUndefined();
    state.jobs = [job('a'), job('b')];
    render();
    state.jobs = [];
    render('$thread', true, false, room, undefined, ['Avery']);
    expect(title()).toBe('mindroomUi.backgroundJobs.jobCountFinished{"count":2}');
    expect(toggle()?.querySelector('.CompactTitle')?.textContent).toBe(title());
    expect(button('mindroomUi.backgroundJobs.stopAll')).toBeUndefined();
    await act(() => vi.advanceTimersByTime(2_000));
    expect(container.innerHTML).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a held job's time where it ended as its list folds and opens again", () => {
  vi.useFakeTimers({ now: Date.parse('2026-10-11T00:00:10+00:00') });
  try {
    state.jobs = [job('a'), job('b')];
    render();
    state.jobs = [];
    render();
    expand();
    const elapsed = () => container.querySelector('[data-job-elapsed]')?.textContent;
    const ended = elapsed();
    expect(ended).toBeTruthy();
    // Its time has stopped and it has no Stop: each held row says it is done, in words.
    const done = [...container.querySelectorAll('.Job')].map(
      (row) => row.querySelector('[data-job-done]')?.textContent
    );
    expect(done).toEqual(['mindroomUi.subagents.completed', 'mindroomUi.subagents.completed']);
    expand();
    expect(elapsed()).toBeUndefined();
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expand();
    expect(elapsed()).toBe(ended);
  } finally {
    vi.useRealTimers();
  }
});

it('shows several jobs on one line, and lists them while the title is pressed', async () => {
  state.jobs = [job('a'), job('b')];
  render();
  expect(container.querySelector('ul')).toBeNull();
  expect(button('mindroomUi.backgroundJobs.stopAll')).toBeDefined();
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expand();
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelectorAll('li')).toHaveLength(2);
  // Listed, the bar spans the dock's line, whatever shares it.
  expect(container.querySelector('.Anchor')?.classList).toContain('Listed');
  // A mouse leaving does not close a list the title opened.
  pointer('pointerout', 'mouse');
  expect(container.querySelector('ul')).not.toBeNull();
  expand();
  expect(container.querySelector('ul')).toBeNull();
});

it('keeps a running service visible and stops it with the usual thread-scoped event', async () => {
  state.jobs = [job('a', { service: true })];
  render();
  expect(container.textContent).toContain('mindroomUi.backgroundJobs.serviceRunning');
  expand();
  expect(container.querySelector('li')?.textContent).toContain(
    'mindroomUi.backgroundJobs.serviceRunning'
  );
  expect(button(cancelA)).toBeDefined();
  await click(cancelA);
  expect(state.send).toHaveBeenCalledWith(
    room.roomId,
    'io.mindroom.background_job_cancel',
    {
      job_id: 'a',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
    },
    'txn'
  );
  expect(container.querySelector('li')?.textContent).toContain(
    'mindroomUi.backgroundJobs.stopping'
  );
  expect(container.querySelector('li')?.textContent).not.toContain(
    'mindroomUi.backgroundJobs.serviceRunning'
  );
});

it.each([
  { inventory: 'only services', total: 2, passiveTotal: 2, listedService: true },
  { inventory: 'unlisted work', total: 3, passiveTotal: 2, listedService: true },
  { inventory: 'listed work and services', total: 2, passiveTotal: 1, listedService: false },
])(
  'uses the same Stop all label and name when the room inventory shows $inventory',
  async ({ total, passiveTotal, listedService }) => {
    state.jobs = [job('a', { service: true }), job('b', { service: listedService })];
    state.total = total;
    state.passiveTotal = passiveTotal;
    render(null);
    expect(title()).toContain(total === passiveTotal ? 'serviceCount' : 'jobsAndServices');
    const stopLabel = 'mindroomUi.backgroundJobs.stopAll';
    expect(screen.getByRole('button', { name: stopLabel }).textContent).toBe(stopLabel);
    await click(stopLabel);
    expect(state.send).toHaveBeenCalledWith(
      room.roomId,
      'io.mindroom.background_job_cancel',
      { all: true },
      'txn'
    );
  }
);

it('renders both counts in the compact jobs and services heading', () => {
  state.jobs = [job('a'), job('b', { service: true })];
  render(null);
  expect(toggle()?.querySelector('.CompactTitle')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.jobsAndServices', {
      jobs: tr('mindroomUi.backgroundJobs.compactCount', { count: 1 }),
      services: tr('mindroomUi.backgroundJobs.serviceCount', { count: 1 }),
    })
  );
});

it('keeps Stop all thread-scoped when the thread lists only services', async () => {
  state.jobs = [
    job('a', { service: true }),
    job('b', { service: true }),
    job('c', { threadId: '$other' }),
  ];
  state.total = 4;
  render();
  expect(title()).toBe(tr('mindroomUi.backgroundJobs.serviceCount', { count: 2 }));
  await click('mindroomUi.backgroundJobs.stopAll');
  expect(state.send).toHaveBeenCalledWith(
    room.roomId,
    'io.mindroom.background_job_cancel',
    { all: true, 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } },
    'txn'
  );
});

it('says not everything could be stopped when Stop all fails with a service in the view', async () => {
  state.jobs = [job('a'), job('b', { service: true })];
  state.send.mockRejectedValue(new Error('offline'));
  render();
  await click('mindroomUi.backgroundJobs.stopAll');
  expect(screen.getByRole('alert').textContent).toBe(
    'mindroomUi.backgroundJobs.stopAllWithServicesFailed'
  );
});

it('counts the live jobs the agents did not list in the main timeline only', () => {
  state.jobs = [job('a'), job('b', { threadId: '$other' })];
  state.total = 90;
  render(null);
  expect(title()).toBe('mindroomUi.backgroundJobs.jobCountShowing{"count":90,"shown":2}');
  expand();
  expect(container.querySelectorAll('li')).toHaveLength(2);
  // A thread cannot tell which of the room's unlisted jobs are its own.
  state.jobs = [job('a'), job('b')];
  render('$thread');
  expect(title()).toBe('mindroomUi.backgroundJobs.jobCount{"count":2}');
});

it('closes the list on Escape, back on the title, and on a press outside', async () => {
  state.jobs = [job('a'), job('b')];
  render();
  expand();
  button(cancelA)?.focus();
  const roomEscape = vi.fn();
  window.addEventListener('keydown', roomEscape);
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
  });
  window.removeEventListener('keydown', roomEscape);
  expect(container.querySelector('ul')).toBeNull();
  expect(document.activeElement).toBe(toggle());
  // The room's own Escape (to the composer) does not take focus from the title.
  expect(roomEscape).not.toHaveBeenCalled();
  // Escape with focus elsewhere closes the list too.
  expand();
  act(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.querySelector('ul')).toBeNull();
  expand();
  act(() => {
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  });
  expect(container.querySelector('ul')).toBeNull();
});

it('lists several jobs while a mouse rests on the title, not for a passing pointer or a touch', async () => {
  vi.useFakeTimers();
  try {
    state.jobs = [job('a'), job('b')];
    render();
    const listed = () => container.querySelector('ul') !== null;
    // Not from the rest of the bar, such as Stop all.
    pointer('pointerover', 'mouse', button('mindroomUi.backgroundJobs.stopAll') ?? null);
    await act(() => vi.advanceTimersByTime(500));
    expect(listed()).toBe(false);
    pointer('pointerout', 'mouse');
    pointer('pointerover', 'mouse', toggle());
    pointer('pointerout', 'mouse');
    await act(() => vi.advanceTimersByTime(500));
    expect(listed()).toBe(false);
    // Nor for one passing over the title to Stop all.
    const stopAll = button('mindroomUi.backgroundJobs.stopAll') ?? null;
    pointer('pointerover', 'mouse', toggle());
    pointer('pointerout', 'mouse', toggle(), stopAll);
    pointer('pointerover', 'mouse', stopAll, toggle());
    await act(() => vi.advanceTimersByTime(500));
    expect(listed()).toBe(false);
    pointer('pointerout', 'mouse');
    pointer('pointerover', 'touch', toggle());
    await act(() => vi.advanceTimersByTime(500));
    expect(listed()).toBe(false);
    pointer('pointerover', 'mouse', toggle());
    await act(() => vi.advanceTimersByTime(100));
    expect(listed()).toBe(false);
    await act(() => vi.advanceTimersByTime(60));
    expect(listed()).toBe(true);
    // A press inside the bar keeps the list.
    pointer('pointerdown', 'mouse', container.querySelector('li'));
    expect(listed()).toBe(true);
    pointer('pointerout', 'mouse');
    expect(listed()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the jobs listed once focus is in the list, and closes them when focus leaves the bar', async () => {
  vi.useFakeTimers();
  const outside = document.createElement('button');
  document.body.appendChild(outside);
  try {
    state.jobs = [job('a'), job('b')];
    render();
    pointer('pointerover', 'mouse', toggle());
    await act(() => vi.advanceTimersByTime(200));
    act(() => button(cancelA)?.focus());
    pointer('pointerout', 'mouse');
    expect(container.querySelector('ul')).not.toBeNull();
    act(() => outside.focus());
    expect(container.querySelector('ul')).toBeNull();
  } finally {
    outside.remove();
    vi.useRealTimers();
  }
});

it('shows Stopping until the job leaves the state', async () => {
  state.jobs = [job('a')];
  render();
  await click(cancelA);
  state.jobs = [job('a')];
  render();
  expect(button(cancelA)).toBeUndefined();
  // The bar's title and region name say so, not that the job is running.
  expect(title()).toBe(stoppingA);
  state.jobs = [];
  render();
  expect(container.innerHTML).toBe('');
});

it('keeps a sent cancel stopping when a later Stop all fails', async () => {
  state.jobs = [job('a'), job('b')];
  render();
  expand();
  await click(cancelA);
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render();
  await click('mindroomUi.backgroundJobs.stopAll');
  expect(button(cancelA)).toBeUndefined();
  expect(button(cancelB)).toBeDefined();
});

it('keeps a job stopping when Stop all reached it, though its own earlier cancel then fails', async () => {
  state.jobs = [job('a'), job('b')];
  let failSingle: (error: Error) => void = () => undefined;
  state.send = vi.fn().mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        failSingle = reject;
      })
  );
  render();
  expand();
  await click(cancelA);
  state.send.mockResolvedValue({ event_id: '$all' });
  render();
  await click('mindroomUi.backgroundJobs.stopAll');
  await act(async () => failSingle(new Error('offline')));
  expect(button(cancelA)).toBeUndefined();
  expect(button(cancelB)).toBeUndefined();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('lists jobs without cancel controls for a viewer who may not cancel', () => {
  state.jobs = [job('a'), job('b')];
  render('$thread', false);
  expand();
  expect(container.textContent).toContain(taskName('tool a'));
  // Only the title, which lists the jobs, is a button.
  expect([...container.querySelectorAll('button')]).toEqual([toggle()]);
});

it('keeps a cancel stopping across a switch to another thread and back', async () => {
  state.jobs = [job('a'), job('b', { threadId: '$other' })];
  render('$thread');
  await click(cancelA);
  render('$other');
  render('$thread');
  expect(title()).toBe(stoppingA);
  expect(button(cancelA)).toBeUndefined();
});

it('drops the error of a failed cancel once the job is cancelled from elsewhere', async () => {
  state.jobs = [job('a')];
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render();
  await click(cancelA);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  state.jobs = [job('a', { status: 'cancel_requested' })];
  render();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('keeps the error of a job still listed when a cancel of a job that ended fails later', async () => {
  state.jobs = [job('a'), job('b')];
  const fails: Array<(error: Error) => void> = [];
  state.send = vi.fn(
    () =>
      new Promise((_resolve, reject) => {
        fails.push(reject);
      })
  );
  render();
  expand();
  await click(cancelA);
  await click(cancelB);
  await act(async () => fails[1]!(new Error('offline')));
  state.jobs = [job('b')];
  render();
  await act(async () => fails[0]!(new Error('offline')));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    tr('mindroomUi.backgroundJobs.stopStepFailed', { step: taskName('tool b') })
  );
});

it('leaves a failed cancel behind when the view moves to another thread', async () => {
  state.jobs = [job('a'), job('b', { threadId: '$other' })];
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render(null);
  await click('mindroomUi.backgroundJobs.stopAll');
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  render('$thread');
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('keeps a late cancel failure out of the thread the view moved to', async () => {
  state.jobs = [job('a'), job('b', { threadId: '$other' })];
  let fail: (error: Error) => void = () => undefined;
  state.send = vi.fn(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      })
  );
  render(null);
  await click('mindroomUi.backgroundJobs.stopAll');
  render('$thread');
  await act(async () => fail(new Error('offline')));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button(cancelA)).toBeDefined();
});

it('keeps a sent cancel stopping after the bar is unmounted and shown again', async () => {
  state.send = vi.fn(() => new Promise<never>(() => {}));
  state.jobs = [job('a')];
  render();
  await click(cancelA);
  act(() => root.unmount());
  root = createRoot(container);
  render();
  expect(title()).toBe(stoppingA);
  expect(button(cancelA)).toBeUndefined();
});

it('moves keyboard focus to the next cancel button, and to the bar after Stop all', async () => {
  state.send = vi.fn(() => new Promise<never>(() => {}));
  state.jobs = [job('a'), job('b'), job('c')];
  render();
  expand();
  button(cancelA)?.focus();
  await click(cancelA);
  expect(document.activeElement).toBe(button(cancelB));
  await click('mindroomUi.backgroundJobs.stopAll');
  expect(document.activeElement).toBe(container.querySelector('[role="region"]'));
});

it('keeps keyboard focus in the bar when two jobs become one, and one becomes two', async () => {
  state.send = vi.fn(() => new Promise<never>(() => {}));
  state.jobs = [job('a'), job('b')];
  render();
  expand();
  button(cancelA)?.focus();
  await click(cancelA);
  expect(document.activeElement).toBe(button(cancelB));
  // The one job left folds to its row; focus stays in the bar.
  state.jobs = [job('b')];
  render();
  expect(container.querySelector('[data-job-folded]')).not.toBeNull();
  expect(document.activeElement).toBe(container.querySelector('[role="region"]'));
  // One job's focused Stop does not turn into Stop all under the pointer or keyboard.
  button(cancelB)?.focus();
  state.jobs = [job('b'), job('c')];
  render();
  expect(document.activeElement).toBe(container.querySelector('[role="region"]'));
});

it('keeps focus in the bar when its one job is replaced by another', async () => {
  state.send = vi.fn(() => new Promise<never>(() => {}));
  state.jobs = [job('a')];
  render();
  button(cancelA)?.focus();
  state.jobs = [job('b')];
  render();
  expect(document.activeElement).toBe(container.querySelector('[role="region"]'));
});

it('does not take focus for a new job after the bar went away with focus in it', () => {
  state.send = vi.fn(() => new Promise<never>(() => {}));
  state.jobs = [job('a')];
  render();
  act(() => button(cancelA)?.click());
  expect(document.activeElement).toBe(container.querySelector('[role="region"]'));
  state.jobs = [];
  render();
  state.jobs = [job('b')];
  render();
  expect(document.activeElement).toBe(document.body);
});

it('leaves focus where the person moved it when the jobs change later', async () => {
  state.jobs = [job('a')];
  render();
  await act(async () => {
    const stop = button(cancelA);
    stop?.focus();
    // A browser blurs with no related target when focus goes to the page; jsdom names the
    // document instead, so the browser's event comes first.
    stop?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    stop?.blur();
  });
  state.jobs = [job('a'), job('b')];
  render();
  expect(document.activeElement).toBe(document.body);
});

// The mocked t, for a sub-agent job's strings.

// A frame of sub-agent `subagent`'s run `run-<subagent>`, as the room's Sub-agents panel gets it.
const ingestRun = (
  subagent: string,
  extra: Partial<SubagentMeta> = {},
  tools: ToolTraceEvent[] = [],
  seq = 0
) =>
  act(() =>
    getSubagentRunStore(mx as never).ingest(
      room.roomId,
      '@mindroom_code:example.org',
      {
        run: `run-${subagent}`,
        sid: 'sid',
        seq,
        meta: {
          agent: 'mindroom_dev',
          subagent,
          caller: 'code',
          root: 'code',
          parent: null,
          threadId: '$thread',
          source: 'delegate',
          status: 'running',
          startedAt: 1,
          endedAt: null,
          ...extra,
        },
        snapshot: { md: '', reasoning: '', tools, status: 'streaming', activity: '', segments: [] },
      },
      Date.now()
    )
  );
const subagentJob = (jobId: string, overrides: Partial<BackgroundJob> = {}) =>
  job(jobId, { kind: 'subagent', tool: 'run_subagent', ...overrides });

const session = '0123456789ab';
const turnStart = '2026-10-11T00:00:00Z';
const continuation = subagentJob('next', {
  subagent: session,
  run: 'run-next',
  tool: 'dev',
  startedAt: turnStart,
});
const jobModelText = () => container.querySelector('[data-job-model]')?.textContent;

it("updates a held sub-agent's outcome without extending the hold and still opens the run", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const subagent = 'session-empty';
  ingestRun('previous-pass', {
    subagent,
    status: 'failed',
    interruptedByRestart: true,
    endedAt: 2,
  });
  state.jobs = [subagentJob('empty', { subagent, run: 'run-empty' })];
  render();
  state.jobs = [];
  render();
  expect(container.querySelector('[data-job-folded]')?.textContent).toContain(
    'mindroomUi.backgroundJobs.ended'
  );
  expect(container.querySelector('[data-job-done], [data-cancel-job], [data-job-open]')).toBeNull();

  const task = 'Summarize the release notes';
  ingestRun('empty', { subagent, task, startedAt: 3 });
  expect(container.querySelector('[data-job-folded]')?.textContent).toContain(
    'mindroomUi.backgroundJobs.ended'
  );
  expand();
  expect(toggle()?.querySelector('.Title')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.heldStatus', {
      status: 'mindroomUi.backgroundJobs.ended',
      tool: task,
    })
  );
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  ingestRun(
    'empty',
    {
      subagent,
      task,
      startedAt: 3,
      status: 'failed',
      endedAt: 4,
      result: 'No answer was returned.',
    },
    [],
    1
  );
  const failure = 'mindroomUi.subagents.failed';
  expect(container.querySelector('li')?.textContent).toContain(failure);
  const label = tr('mindroomUi.backgroundJobs.heldStatus', { status: failure, tool: task });
  expect(toggle()?.querySelector('.Title')?.textContent).toBe(label);
  expect(container.querySelector('[role="status"]')?.textContent).toBe(label);
  expect(title()).toBe(label);

  expand();
  const row = container.querySelector('[data-job-folded]');
  expect(row?.textContent).toContain(failure);
  expect(row?.querySelector('[data-job-done], [data-cancel-job]')).toBeNull();
  expect(row?.querySelector('[data-job-state]')?.getAttribute('data-job-state')).toBe('stopped');
  await click(tr('mindroomUi.backgroundJobs.openFor', { name: task }));
  expect(getDefaultStore().get(pendingRoomDestinationAtom)).toEqual({
    roomId: room.roomId,
    threadId: '$thread',
    id: 'subagents',
    request: 'run-empty',
  });
  act(() => {
    vi.advanceTimersByTime(999);
  });
  expect(title()).toBe(label);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(title()).toBeUndefined();
});

it.each([
  ['running', false, 'backgroundJobs.ended', 'finished'],
  ['awaiting_approval', false, 'backgroundJobs.ended', 'finished'],
  ['paused', false, 'backgroundJobs.ended', 'finished'],
  ['completed', false, 'subagents.completed', 'finished'],
  ['denied', true, 'subagents.denied', 'stopped'],
  ['cancelled', false, 'subagents.cancelled', 'stopped'],
  ['failed', true, 'subagents.interrupted', 'finished'],
] as const)(
  'labels a held %s run with its actual outcome (restart: %s)',
  (status, restart, label, dot) => {
    ingestRun('ended', {
      status,
      ...(restart ? { interruptedByRestart: true as const } : {}),
      endedAt: label === 'backgroundJobs.ended' ? null : 2,
    });
    state.jobs = [subagentJob('ended', { subagent: 'ended', run: 'run-ended' })];
    render();
    state.jobs = [];
    render();
    expect(container.querySelector('[data-job-folded]')?.textContent).toContain(
      `mindroomUi.${label}`
    );
    expect(container.querySelector('[data-job-state]')?.getAttribute('data-job-state')).toBe(dot);
    expand();
    expect(toggle()?.querySelector('.Title')?.textContent).toBe(
      status === 'completed'
        ? tr('mindroomUi.backgroundJobs.jobTotalFinished', { count: 1 })
        : title()
    );
  }
);

it('updates the folded group heading and announcement when a held job fails', () => {
  state.jobs = [
    subagentJob('group-child', { subagent: 'group-child', run: 'run-group-child' }),
    job('tool'),
  ];
  render('$thread', true, false, room, undefined, ['Avery']);
  state.jobs = [];
  render('$thread', true, false, room, undefined, ['Avery']);
  const checkHeading = (heading: string) => {
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle()?.querySelector('.Title')?.textContent).toBe(heading);
    expect(toggle()?.querySelector('.CompactTitle')?.textContent).toBe(heading);
    expect(title()).toBe(heading);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(heading);
  };
  checkHeading(tr('mindroomUi.backgroundJobs.jobCountEnded', { count: 2 }));

  ingestRun('group-child', { status: 'failed', endedAt: 2 });
  checkHeading(tr('mindroomUi.backgroundJobs.jobCountEndedWithFailures', { count: 2, failed: 1 }));
  expand();
  expect(container.querySelector('.Jobs .Pill')?.textContent).toBe('mindroomUi.subagents.failed');
  expect(container.querySelector('[data-job-done]')?.textContent).toBe(
    'mindroomUi.subagents.completed'
  );
});

it('keeps a held job with only a session key neutral when a newer turn fails', () => {
  const startedAt = Date.parse(turnStart) / 1_000;
  const partialJob = subagentJob('partial', { subagent: session, startedAt: turnStart });
  ingestRun(session, { startedAt, title: 'First turn' });
  state.jobs = [partialJob, job('tool')];
  render();
  state.jobs = [];
  render();
  const ended = tr('mindroomUi.backgroundJobs.jobCountEnded', { count: 2 });
  expect(title()).toBe(ended);

  ingestRun('newer', {
    subagent: session,
    title: 'Newer turn',
    status: 'failed',
    startedAt: startedAt + 1,
    endedAt: startedAt + 2,
  });
  expect(title()).toBe(ended);
  expand();
  const row = container.querySelector('.Jobs li');
  expect(row?.textContent).toContain('Newer turn');
  expect(row?.querySelector('.Pill')?.textContent).toBe('mindroomUi.backgroundJobs.ended');
});

it('marks a folded resumed turn and only borrows the prior title and previous model', () => {
  showUsageDetails(true);
  ingestRun(session, {
    status: 'completed',
    title: 'Draft plan',
    task: 'Do not show the earlier task',
    model: { modelConfig: 'old-model', modelDisplayName: 'Old Model' },
    usage: { inputTokens: 100, outputTokens: 1, toolCalls: 42 },
  });
  state.jobs = [continuation];
  render();
  expect(container.querySelector('[data-job-folded]')?.textContent).toContain(
    'mindroomUi.backgroundJobs.resumed'
  );
  expect(container.querySelector('.ElapsedCaption')?.textContent).toBe(
    'mindroomUi.backgroundJobs.jobAge'
  );
  expect(container.querySelector('.Elapsed')?.getAttribute('title')).toContain('jobAge');
  expect(toggle()?.textContent).toMatch(/^Draft plan/);
  expect(toggle()?.title).not.toContain('earlier task');
  expect(jobModelText()).toBe(
    tr('mindroomUi.backgroundJobs.previousModel', { model: 'Old Model' })
  );
  expect(container.querySelector('[data-job-open], [data-job-activity]')).toBeNull();
  expect(container.querySelector('[data-job-stat="calls"]')?.textContent).toBe('');
  const identity = toggle()!.textContent;
  expect(title()).toBe(tr('mindroomUi.backgroundJobs.running', { tool: identity }));
  expect(container.querySelector('[data-cancel-job]')?.getAttribute('aria-label')).toBe(
    tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: identity })
  );
  expand();
  expect(container.querySelector('li .Task')?.textContent).toBe(identity);
  expect(container.querySelector('li .ElapsedCaption')?.textContent).toBe(
    'mindroomUi.backgroundJobs.jobAge'
  );
  expect(container.querySelector('[data-cancel-job]')?.getAttribute('aria-label')).toContain(
    identity
  );

  ingestRun('next', {
    subagent: session,
    title: 'Current pass',
    model: { modelConfig: 'new-model', modelDisplayName: 'New Model' },
  });
  expect(container.querySelector('li .Task')?.textContent).toBe('Current pass');
  expect(container.querySelector('li .ElapsedCaption')?.textContent).toBe(
    'mindroomUi.backgroundJobs.turnElapsed'
  );
  expect(jobModelText()).toBe('New Model');
  expect(container.querySelector('[data-job-open]')).not.toBeNull();
});

it.each(['frame first', 'removal first'] as const)(
  'times the exact run of a restarted job through its terminal frame (%s)',
  async (order) => {
    const now = Date.parse(turnStart) + 12_000;
    const originalStart = now - 60_000;
    vi.useFakeTimers();
    vi.setSystemTime(originalStart + 30_000);
    try {
      const original = {
        ...continuation,
        subagent: 'run-original',
        run: 'run-original',
        startedAt: new Date(originalStart).toISOString(),
      };
      const elapsed = () => container.querySelector('[data-job-elapsed]')?.textContent;
      ingestRun('original', {
        subagent: original.subagent,
        title: 'Original turn',
        startedAt: (originalStart + 1000) / 1000,
        model: { modelConfig: 'old-model', modelDisplayName: 'Old Model' },
      });
      state.jobs = [original];
      render();
      expect(elapsed()).toBe('30s');
      state.jobs = [];
      render();
      expect(elapsed()).toBe('30s');

      vi.setSystemTime(now);
      const restarted = { ...original, run: 'run-restarted' };
      state.jobs = [restarted];
      act(() => showUsageDetails(true));
      render();
      expect(toggle()?.textContent).toMatch(/^Original turn · dev #run-orig/);
      expect(jobModelText()).toBeUndefined();
      expect(elapsed()).toBe('1m 0s');
      expect(container.querySelector('.Elapsed')?.getAttribute('title')).toContain('jobAge');
      await act(() => vi.advanceTimersByTime(1_000));
      expect(elapsed()).toBe('1m 1s');
      expect(container.querySelector('[data-job-open]')).toBeNull();

      ingestRun('restarted', {
        subagent: original.subagent,
        title: 'Restarted turn',
        startedAt: Date.parse(turnStart) / 1000,
      });
      expect(elapsed()).toBe('13s');
      expect(container.querySelector('.Elapsed .VisuallyHidden')?.textContent).toMatch(
        /turnElapsed.*13s.*2026/
      );
      const removeJob = () => {
        state.jobs = [];
        render();
      };
      if (order === 'removal first') {
        removeJob();
        expect(elapsed()).toBe('13s');
        expect(container.querySelector('[data-job-folded]')?.textContent).toContain(
          'mindroomUi.backgroundJobs.ended'
        );
      }
      ingestRun(
        'restarted',
        {
          subagent: original.subagent,
          title: 'Restarted turn',
          startedAt: Date.parse(turnStart) / 1000,
          endedAt: Date.parse(turnStart) / 1000 + 7,
          status: 'completed',
        },
        [],
        1
      );
      expect(elapsed()).toBe('7s');
      if (order === 'frame first') {
        await act(() => vi.advanceTimersByTime(1_000));
        expect(elapsed()).toBe('7s');
        removeJob();
      }
      expect(elapsed()).toBe('7s');
      expect(container.querySelector('[data-job-done]')?.textContent).toBe(
        'mindroomUi.subagents.completed'
      );

      state.jobs = [restarted];
      render();
      await click(tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: 'Restarted turn' }));
      expect(state.send).toHaveBeenCalledWith(
        room.roomId,
        'io.mindroom.background_job_cancel',
        { job_id: original.jobId, 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } },
        'txn'
      );
    } finally {
      vi.useRealTimers();
    }
  }
);

it('clears a held end when the resumed job returns in a folded group', () => {
  vi.useFakeTimers();
  try {
    const start = Date.parse(turnStart);
    vi.setSystemTime(start + 30_000);
    state.jobs = [continuation];
    render();
    state.jobs = [];
    render();
    expect(container.querySelector('[data-job-elapsed]')?.textContent).toBe('30s');

    vi.setSystemTime(start + 45_000);
    state.jobs = [continuation, job('other')];
    render();
    expect(container.querySelector('[data-job-elapsed]')).toBeNull();
    state.jobs = [];
    render();
    expand();
    const resumed = container.querySelector('li .ElapsedCaption')?.parentElement;
    expect(resumed?.querySelector('[data-job-elapsed]')?.textContent).toBe('45s');
  } finally {
    vi.useRealTimers();
  }
});

it.each([[{ modelConfig: 'failed-model', modelDisplayName: 'Failed Turn Model' }], [undefined]])(
  'never skips a failed predecessor to show an older turn model (%j)',
  (model) => {
    showUsageDetails(true);
    ingestRun(session, {
      status: 'completed',
      title: 'Original heading',
      model: { modelConfig: 'older-model', modelDisplayName: 'Older Model' },
    });
    ingestRun('failed', {
      subagent: session,
      status: 'failed',
      startedAt: 2,
      model,
    });
    state.jobs = [continuation];
    render();
    expect(toggle()?.textContent).toMatch(/^Original heading/);
    expect(jobModelText()).toBe(
      model
        ? tr('mindroomUi.backgroundJobs.previousModel', { model: model.modelDisplayName })
        : undefined
    );
  }
);

it('distinguishes untitled sessions by agent display name and session, including with details off', () => {
  const member = {
    userId: '@mindroom_dev:example.org',
    name: 'Dev Helper',
    rawDisplayName: 'Dev Helper',
    getMxcAvatarUrl: () => undefined,
  };
  const namedRoom = {
    ...room,
    getJoinedMembers: () => [member],
    getMember: () => member,
  } as unknown as Room;
  state.jobs = [
    continuation,
    { ...continuation, jobId: 'first', subagent: 'abcdef123456', run: 'abcdef123456' },
  ];
  render(null, true, false, namedRoom);
  expand();
  const rows = [...container.querySelectorAll('li')];
  const names = rows.map((row) => row.querySelector('.Task')!.textContent);
  expect(names).toEqual([
    expect.stringContaining('Dev Helper'),
    expect.stringContaining('Dev Helper'),
  ]);
  expect(new Set(names).size).toBe(2);
  expect(rows[0]?.textContent).toContain('mindroomUi.backgroundJobs.resumed');
  expect(rows[1]?.textContent).not.toContain('mindroomUi.backgroundJobs.resumed');
  expect(rows[1]?.querySelector('.Elapsed .VisuallyHidden')?.textContent).toContain(
    'backgroundJobs.started'
  );
  expect(container.querySelector('[data-job-model], [data-job-stat]')).toBeNull();
});

const receipt = (extra: ToolTraceEvent = {}): ToolTraceEvent => ({
  type: 'tool_call_completed',
  tool_name: 'run_subagent',
  args_preview: 'agent_name=dev, model=asked-model, minimal=true, title=Draft plan, task=Free text',
  result_preview: JSON.stringify({ subagent_id: session }),
  ...extra,
});
const roomWithTrace = (
  events: ToolTraceEvent[],
  sender = continuation.agentId,
  threadId = '$thread',
  roomId = room.roomId,
  redacted = false
) => {
  const reply = new MatrixEvent({
    type: 'm.room.message',
    event_id: '$parent',
    sender,
    room_id: roomId,
    unsigned: redacted
      ? {
          redacted_because: {
            type: 'm.room.redaction',
            event_id: '$redaction',
            sender,
            room_id: roomId,
            origin_server_ts: 1,
            content: { redacts: '$parent' },
            unsigned: {},
          },
        }
      : {},
    content: {
      msgtype: 'm.text',
      body: 'Visible reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
      'io.mindroom.tool_trace': { version: 3, events },
    },
  });
  const timelineSet = {
    relations: { getChildEventsForEvent: () => undefined },
    getLiveTimeline: () => ({ getEvents: () => [reply], getNeighbouringTimeline: () => null }),
  };
  return {
    ...room,
    getThread: () => ({ getUnfilteredTimelineSet: () => timelineSet, lastReply: () => reply }),
  } as unknown as Room;
};

it('reopens from the already-loaded parent receipt without presenting the requested model as live', () => {
  const target = roomWithTrace([receipt()]);
  state.jobs = [continuation];
  showUsageDetails(true);
  render('$thread', true, false, target);
  expect(toggle()?.textContent).toMatch(/^Draft plan/);
  expect(jobModelText()).toBe(
    tr('mindroomUi.backgroundJobs.requestedModel', { model: 'asked-model' })
  );
  expect(container.querySelector('[data-job-open], [data-job-activity]')).toBeNull();
  expect(toggle()?.title).not.toContain('Free text');
  act(() => showUsageDetails(false));
  expect(toggle()?.textContent).toMatch(/^Draft plan/);
  expect(jobModelText()).toBeUndefined();
});

it('shows the original title with the second turn model until the third turn is framed', () => {
  const target = roomWithTrace([receipt()]);
  ingestRun('second', {
    subagent: session,
    status: 'completed',
    task: 'Second turn task',
    model: { modelConfig: 'second-model', modelDisplayName: 'Second Model' },
  });
  state.jobs = [continuation];
  render('$thread', true, false, target);
  expect(toggle()?.textContent).toMatch(/^Draft plan · dev #01234567/);
  expect(toggle()?.title).not.toContain('Second turn task');
  expect(jobModelText()).toBeUndefined();

  act(() => showUsageDetails(true));
  expect(toggle()?.textContent).toMatch(/^Draft plan · dev #01234567/);
  expect(jobModelText()).toBe(
    tr('mindroomUi.backgroundJobs.previousModel', { model: 'Second Model' })
  );
  expect(container.querySelector('[data-job-open], [data-job-activity]')).toBeNull();

  ingestRun('next', { subagent: session, task: 'Current turn task' });
  expect(toggle()?.textContent).toBe('Current turn task');
  expect(jobModelText()).toBeUndefined();
  expect(container.querySelector('[data-job-open]')).not.toBeNull();
});

it.each([
  [
    'background_after=0.5, model=asked-model, title=Draft plan, task=Clipped…',
    { title: 'Draft plan', requestedModel: 'asked-model' },
    true,
  ],
  [
    'agent_name=dev, title=Draft plan, model=not-metadata, background_after=0, task=Text',
    { title: 'Draft plan' },
    false,
  ],
  [
    'model=asked-model, task=Compare, model=not-metadata, title=Not a title',
    { requestedModel: 'asked-model' },
    false,
  ],
  [
    'model=asked-model, title=Logs, metrics and traces, task=Compare',
    { requestedModel: 'asked-model' },
    false,
  ],
  ['task=Compare, model=not-metadata, title=Not a title', undefined, false],
  ['title=An incomplete ti', undefined, true],
] as const)('uses only the intact receipt prefix: %s', (args_preview, expected, truncated) => {
  expect(readSubagentReceipt(receipt({ args_preview, truncated }))?.hint).toEqual(expected);
});

it.each([
  [
    'partial JSON',
    () => roomWithTrace([receipt({ result_preview: `{"subagent_id":"${session}"…` })]),
  ],
  ['result prose', () => roomWithTrace([receipt({ result_preview: `Subagent ID: ${session}` })])],
  [
    'another session',
    () => roomWithTrace([receipt({ result_preview: '{"subagent_id":"other"}' })]),
  ],
  ['another publisher', () => roomWithTrace([receipt()], '@mindroom_other:example.org')],
  ['another thread', () => roomWithTrace([receipt()], continuation.agentId, '$elsewhere')],
  [
    'another room',
    () => roomWithTrace([receipt()], continuation.agentId, '$thread', '!other:example.org'),
  ],
  [
    'redaction',
    () => roomWithTrace([receipt()], continuation.agentId, '$thread', room.roomId, true),
  ],
  ['failed call', () => roomWithTrace([receipt({ is_error: true })])],
  [
    'conflict',
    () => roomWithTrace([receipt(), receipt({ args_preview: 'title=Conflict, task=Text' })]),
  ],
] as const)('ignores %s when retrieving display-only receipt hints', (_why, target) => {
  state.jobs = [continuation];
  showUsageDetails(true);
  render('$thread', true, false, target());
  expect(toggle()?.textContent).not.toMatch(/Draft plan|Conflict/);
  expect(jobModelText()).toBeUndefined();
});

it("opens the Sub-agents panel on a sub-agent job's run from its row's title, and from no other", async () => {
  ingestRun('s1');
  // The room's bar lists every thread's jobs: the panel opens for the job's own thread.
  state.jobs = [
    subagentJob('a', { threadId: '$other', subagent: 's1', run: 'run-s1' }),
    subagentJob('c'),
    subagentJob('d', { subagent: 's2' }),
    job('b'),
  ];
  render(null);
  expand();
  const opens = [...container.querySelectorAll('[data-job-open]')];
  expect(opens).toHaveLength(1);
  expect(opens[0]?.closest('li')?.textContent).toContain('mindroom_dev');
  expect(opens[0]?.getAttribute('aria-label')).toBe(
    tr('mindroomUi.backgroundJobs.openFor', { name: 'mindroom_dev' })
  );
  // The title is the button, its words its text; the row has no other Open.
  expect(opens[0]?.classList.contains('Task')).toBe(true);
  expect(opens[0]?.textContent).toBe('mindroom_dev');
  // Its other buttons: its thread's, then its Stop.
  const rowButtons = [...(opens[0]?.closest('li')?.querySelectorAll('button') ?? [])];
  expect(rowButtons.slice(1).map((item) => item.matches('[data-job-thread]'))).toEqual([
    true,
    false,
  ]);
  expect(rowButtons[2]?.matches('[data-cancel-job]')).toBe(true);
  await act(async () => (opens[0] as HTMLButtonElement).click());
  expect(getDefaultStore().get(pendingRoomDestinationAtom)).toEqual({
    roomId: room.roomId,
    threadId: '$other',
    id: 'subagents',
    request: 'run-s1',
  });
  // The list stays as it was; the panel opens beside it.
  expect(container.querySelectorAll('li')).toHaveLength(4);
});

it("opens one sub-agent job's run from beside its title, whose title stays the status", async () => {
  ingestRun('s1');
  state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' })];
  render('$thread');
  const open = container.querySelector<HTMLButtonElement>('[data-job-open]');
  expect(open?.getAttribute('aria-label')).toBe(
    tr('mindroomUi.backgroundJobs.openFor', { name: 'mindroom_dev' })
  );
  // The title's live text is not inside the button, so its changes are still announced.
  expect(open?.querySelector('[role="status"]')).toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.running', { tool: 'mindroom_dev' })
  );
  // The one job's row: its logo with its dot, its title, how long it has run, Open, then Stop.
  expect(container.querySelector('[data-job-logo]')?.getAttribute('data-job-logo')).toBe('agent');
  expect(container.querySelector('[data-job-state]')?.getAttribute('data-job-state')).toBe(
    'running'
  );
  expect(container.querySelector('[data-job-elapsed]')).not.toBeNull();
  expect(
    button(tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: 'mindroom_dev' }))
  ).toBeDefined();
  await act(async () => open?.click());
  expect(getDefaultStore().get(pendingRoomDestinationAtom)).toEqual({
    roomId: room.roomId,
    threadId: '$thread',
    id: 'subagents',
    request: 'run-s1',
  });

  // One tool job has no Open, and shows a terminal for a logo.
  state.jobs = [job('a')];
  render();
  expect(container.querySelector('[data-job-open]')).toBeNull();
  expect(container.querySelector('[data-job-logo]')?.getAttribute('data-job-logo')).toBe('tool');
});

it('marks a folded job with Open, Thread and either Stop or Stopping', async () => {
  const expectActions = (count: number) => {
    const row = container.querySelector('[data-job-folded]')!;
    expect(row.querySelector('.FoldedActions')?.children).toHaveLength(count);
    expect(row.hasAttribute('data-job-three-actions')).toBe(count === 3);
  };
  state.jobs = [job('a')];
  render(null);
  expectActions(2); // No Open.
  ingestRun('s1');
  state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' })];
  render();
  expectActions(2); // No Thread.
  render(null, false);
  expectActions(2); // No Stop.
  render(null);
  expectActions(3);
  await click(tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: 'mindroom_dev' }));
  expect(screen.getByTitle('mindroomUi.backgroundJobs.stopping')).toBeDefined();
  expectActions(3);
});

it('folds one sub-agent job into its row: title, agent, model, its call and numbers, Open', () => {
  showUsageDetails();
  ingestRun(
    's1',
    {
      title: 'Rework the export queue retry policy',
      model: { modelConfig: 'fable', modelProvider: 'anthropic', modelId: 'claude-fable-5.2' },
      usage: { inputTokens: 1_300_000, outputTokens: 100_000, toolCalls: 34, costUsd: 1.3 },
    },
    [{ type: 'tool_call_started', tool_name: 'run_shell_command', args_preview: 'uv run pytest' }]
  );
  state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' })];
  render('$thread');
  const row = container.querySelector('[data-job-folded]')!;
  expect(row.querySelector('.Task')?.textContent).toBe('Rework the export queue retry policy');
  // Its title lists it; Open beside it shows its run.
  expect(row.querySelector('.Task')?.getAttribute('aria-expanded')).toBe('false');
  expect(row.querySelector('[data-job-model]')?.textContent).toBe('Fable');
  expect(row.querySelector('[data-job-activity]')?.textContent).toBe(
    'run_shell_command uv run pytest'
  );
  const cells = [...row.querySelectorAll('[data-job-stat]')].map((cell) => cell.textContent);
  expect(cells).toEqual(['34', '1.4M', '$1.30']);
  expect(row.querySelector('[data-job-open]')?.getAttribute('aria-label')).toBe(
    tr('mindroomUi.backgroundJobs.openFor', { name: 'Rework the export queue retry policy' })
  );
  // Its run's thread is the view's, so it names none.
  expect(row.querySelector('[data-job-thread]')).toBeNull();
  // Listed, its row is the same, its title opening its run.
  expand();
  const listed = container.querySelector('li[data-job-kind="subagent"]')!;
  expect(listed.querySelector('[data-job-activity]')?.textContent).toBe(
    'run_shell_command uv run pytest'
  );
  expect(listed.querySelector('.RowOpen')?.textContent).toBe(
    'Rework the export queue retry policy'
  );
});

it("shows a sub-agent's title, with its task as the title's tooltip", () => {
  ingestRun('s1', { title: 'Refactor login form', task: 'Refactor the login form\nwith tests' }, [
    { type: 'tool_call_started', tool_name: 'run_shell_command', args_preview: 'just test' },
  ]);
  state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' }), job('b')];
  render();
  expand();
  const task = container.querySelector('li[data-job-kind="subagent"] .Task');
  expect(task?.textContent).toBe('Refactor login form');
  expect(task?.getAttribute('title')).toBe('Refactor the login form\nwith tests');
});

it("shows an untitled sub-agent's agent, model, task, the call it makes now and what it used", () => {
  showUsageDetails();
  ingestRun(
    's1',
    {
      model: { modelConfig: 'opus', modelProvider: 'anthropic', modelId: 'claude-opus-5.5' },
      task: 'Port the fix\nwith tests',
      usage: { inputTokens: 1_850_000, outputTokens: 50_000, toolCalls: 31, costUsd: 1.3 },
    },
    [
      { type: 'tool_call_completed', tool_name: 'read_file', args_preview: 'a.ts' },
      { type: 'tool_call_started', tool_name: 'run_shell_command', args_preview: 'just test' },
    ]
  );
  state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' }), job('b')];
  render();
  expand();
  const row = container.querySelector('li[data-job-kind="subagent"]')!;
  expect(row.querySelector('[data-job-logo]')?.getAttribute('data-model-provider')).toBe(
    'anthropic'
  );
  expect(row.querySelector('[data-job-model]')?.textContent).toBe('Opus');
  expect(row.querySelector('.Task')?.textContent).toBe('Port the fix');
  // The call it makes now, never one it completed.
  expect(row.querySelector('[data-job-activity] .ToolName')?.textContent).toBe('run_shell_command');
  expect(row.querySelector('[data-job-activity] .Preview')?.textContent).toBe('just test');
  expect(row.textContent).not.toContain('read_file');
  // Each number in its column, bare, with its words as its title.
  const cells = [...row.querySelectorAll('[data-job-stat]')];
  expect(cells.map((cell) => cell.textContent)).toEqual(['31', '1.9M', '$1.30']);
  expect(cells.map((cell) => cell.getAttribute('title'))).toEqual([
    tr('mindroomUi.subagents.calls', { count: 31 }),
    tr('mindroomUi.backgroundJobs.tokens', { count: 1_900_000, tokens: '1.9M' }),
    '$1.30',
  ]);
  // The job runs in the view's thread, so it names no thread.
  expect(row.querySelector('[data-job-thread]')).toBeNull();
});

it('shows no cost before any token, and counts one token as one', () => {
  showUsageDetails();
  const stats = (usage: SubagentMeta['usage']) => {
    act(() => getSubagentRunStore(mx as never).clear());
    ingestRun('s1', { usage });
    state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' }), job('b')];
    render();
    if (!toggle()?.getAttribute('aria-expanded')?.includes('true')) expand();
    return [...container.querySelectorAll('li [data-job-stat]')]
      .slice(0, 3)
      .map((cell) => cell.getAttribute('title') ?? '');
  };
  expect(stats({ inputTokens: 0, outputTokens: 0, toolCalls: 2, costUsd: 0 })).toEqual([
    tr('mindroomUi.subagents.calls', { count: 2 }),
    '',
    '',
  ]);
  expect(stats({ inputTokens: 1, outputTokens: 0, toolCalls: 0 })).toEqual([
    '',
    tr('mindroomUi.backgroundJobs.tokens', { count: 1, tokens: '1' }),
    '',
  ]);
});

it('shows a sub-agent job without what it does now, its numbers, agent or model, until the usage details are shown', () => {
  const task = 'Summarize the notes of this week\nKeep it short.';
  ingestRun(
    's1',
    {
      title: "Summarize this week's meeting notes",
      task,
      model: { modelConfig: 'fable', modelProvider: 'anthropic', modelId: 'claude-fable-5.2' },
      usage: { inputTokens: 1_300_000, outputTokens: 100_000, toolCalls: 34, costUsd: 1.3 },
    },
    [
      {
        type: 'tool_call_started',
        tool_name: 'read_file',
        args_preview: 'path=notes/2026-11-16.md',
      },
    ]
  );
  state.jobs = [subagentJob('a', { subagent: 's1', run: 'run-s1' })];
  render('$thread');
  const folded = container.querySelector('[data-job-folded]')!;
  expect(folded.querySelector('.Task')?.textContent).toBe("Summarize this week's meeting notes");
  expect(folded.querySelector('.Task')?.getAttribute('title')).toBe(task);
  // No line under the title: not who, nor on what model, nor what it does now.
  expect(folded.querySelector('.Detail')).toBeNull();
  expect(folded.querySelector('[data-job-activity]')).toBeNull();
  expect(folded.querySelector('[data-job-model]')).toBeNull();
  expect(folded.querySelector('[data-job-stat]')).toBeNull();
  // The time and the buttons stay; the grid has no number columns.
  expect(folded.querySelector('[data-job-elapsed]')).not.toBeNull();
  expect(folded.querySelector('[data-job-open]')).not.toBeNull();
  expect(container.querySelector('.Bar')?.classList.contains('Quiet')).toBe(true);
  // Listed, its row and its group's heading have none either.
  expand();
  const listed = container.querySelector('li[data-job-kind="subagent"]')!;
  expect(listed.querySelector('.Detail')).toBeNull();
  expect(listed.querySelector('.RowOpen')?.getAttribute('title')).toBe(task);
  expect(listed.querySelector('[data-job-stat]')).toBeNull();
  expect(container.querySelector('.StatColumn')).toBeNull();
  expect(container.querySelector('.ColumnName')?.textContent).toBe(
    'mindroomUi.backgroundJobs.column.time'
  );

  // Shown, the row is the one with every number.
  act(() => showUsageDetails());
  expect(container.querySelector('.Bar')?.classList.contains('Quiet')).toBe(false);
  expect(listed.querySelector('[data-job-activity]')?.textContent).toBe(
    'read_file path=notes/2026-11-16.md'
  );
  expect(container.querySelectorAll('.StatColumn')).toHaveLength(3);
});

it('heads a tool job with its tool in plain words, without its call, until the usage details are shown', () => {
  const item = (extra: Partial<BackgroundJobsBarItem> = {}): BackgroundJobsBarItem => ({
    jobId: 'a',
    name: 'read_file',
    headline: 'read_file',
    stopping: false,
    finished: false,
    subagent: false,
    threadId: '$thread',
    state: 'running',
    startedAt: Date.parse('2026-10-11T00:00:00+00:00'),
    depth: 0,
    ...extra,
  });
  const row = (shown: BackgroundJobsBarItem) =>
    act(() => {
      root.render(
        <ul>
          <BackgroundJobRow room={room} item={shown} viewThreadId="$thread" stop={null} />
        </ul>
      );
    });
  const headline = () => container.querySelector('.Task')?.textContent;
  const tooltip = () => container.querySelector('.Task')?.getAttribute('title');
  const activity = () => container.querySelector('[data-job-activity]')?.textContent ?? null;
  const read = { tool: 'read_file', preview: 'path=notes/2026-11-16.md' };
  // Its name in words, with the raw tool name in the tooltip.
  row(item({ activity: read, headline: 'mindroomUi.backgroundJobs.toolNames.readFile' }));
  expect(headline()).toBe('mindroomUi.backgroundJobs.toolNames.readFile');
  expect(tooltip()).toBe('read_file');
  expect(activity()).toBeNull();
  // With the usage details, its headline is its tool, its call on the line under it.
  act(() => showUsageDetails());
  row(item({ activity: read }));
  expect(headline()).toBe('read_file');
  expect(activity()).toBe('path=notes/2026-11-16.md');
});

it("follows a tool job's call in the room only while the usage details show it", () => {
  signals.subscribe.mockClear();
  state.jobs = [job('a', { toolCallId: 'call-1' })];
  // Folded, its one row is on show, but says no call without the usage details.
  render();
  expect(signals.subscribe).not.toHaveBeenCalled();
  act(() => showUsageDetails());
  expect(signals.subscribe).toHaveBeenCalled();
});

it("names the thread of a job that runs outside the view's, and shows it when pressed", async () => {
  state.jobs = [job('a', { threadId: '$other' }), job('b')];
  render(null);
  expand();
  const chips = [...container.querySelectorAll<HTMLButtonElement>('[data-job-thread]')];
  expect(chips.map((chip) => chip.getAttribute('aria-label'))).toEqual([
    tr('thread.aria.openThread', { title: 'Title of $other' }),
    tr('thread.aria.openThread', { title: 'Title of $thread' }),
  ]);
  // Each one sits with its row's buttons, before its Stop.
  expect(chips[0]?.nextElementSibling?.matches('[data-cancel-job]')).toBe(true);
  await act(async () => chips[0]?.click());
  expect(navigation.navigateRoomThread).toHaveBeenCalledWith(room.roomId, '$other');

  render('$thread');
  expect(container.querySelectorAll('[data-job-thread]')).toHaveLength(0);
});

it('heads the sub-agents and the tools only when both are listed, and sums them up in the title', () => {
  state.jobs = [job('a'), subagentJob('b'), job('c', { status: 'awaiting_approval' })];
  render();
  expand();
  expect([...container.querySelectorAll('h3')].map((heading) => heading.textContent)).toEqual([
    tr('mindroomUi.backgroundJobs.groupSubagents', { number: 1 }),
    tr('mindroomUi.backgroundJobs.groupTools', { number: 2 }),
  ]);
  expect(container.querySelector('.Summary')?.textContent).toBe(
    [
      tr('mindroomUi.subagents.nested', { count: 1 }),
      tr('mindroomUi.backgroundJobs.tools', { count: 2 }),
    ].join(' · ')
  );
  const waiting = container.querySelector('.SummaryWaiting');
  expect(waiting?.querySelector('.SummarySeparator[aria-hidden="true"]')?.textContent).toBe('· ');
  expect(waiting?.querySelector('svg.SummaryWaitingIcon[aria-hidden="true"]')).toBeTruthy();
  expect(waiting?.querySelector('.SummaryWaitingText')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.needApproval', { count: 1 })
  );

  state.jobs = [job('a'), job('c')];
  render();
  expect(container.querySelectorAll('h3')).toHaveLength(0);
  expect(container.querySelector('.Summary')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.tools', { count: 2 })
  );
});

it('ticks the time each job has run out of the screen reader, which hears when it started', () => {
  vi.useFakeTimers({ now: Date.parse('2026-10-11T00:00:10+00:00') });
  try {
    state.jobs = [job('a')];
    render();
    const elapsed = container.querySelector('[data-job-elapsed]');
    expect(elapsed?.getAttribute('aria-hidden')).toBe('true');
    const before = elapsed?.textContent;
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(container.querySelector('[data-job-elapsed]')?.textContent).not.toBe(before);
    expect(container.querySelector('.Elapsed .VisuallyHidden')?.textContent).toContain(
      'mindroomUi.backgroundJobs.started'
    );
  } finally {
    vi.useRealTimers();
  }
});

it('says in its row that a job waits for approval, until it is stopping', () => {
  state.jobs = [job('a'), job('b', { status: 'awaiting_approval' })];
  render();
  expand();
  const rows = [...container.querySelectorAll('li')];
  expect(rows.map((row) => row.textContent?.includes('backgroundJobs.waiting'))).toEqual([
    false,
    true,
  ]);
  state.jobs = [job('a'), job('b', { status: 'cancel_requested' })];
  render();
  expect(container.textContent).not.toContain('backgroundJobs.waiting');
});

it('shows a failed cancel again in the view it was sent from', async () => {
  state.jobs = [job('a'), job('b', { threadId: '$other' })];
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render(null);
  await click('mindroomUi.backgroundJobs.stopAll');
  render('$thread');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  render(null);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'mindroomUi.backgroundJobs.stopAllFailed'
  );
});

it('shows a failed cancel only while its job is listed', async () => {
  state.jobs = [job('a')];
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render();
  await click(cancelA);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  state.jobs = [job('b')];
  render();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('shows Stopping without a cancel button for a job cancelled elsewhere', () => {
  state.jobs = [job('a', { status: 'cancel_requested' }), job('b', { status: 'cancel_requested' })];
  render();
  expand();
  expect(container.textContent).toContain('mindroomUi.backgroundJobs.stopping');
  expect([...container.querySelectorAll('button')]).toEqual([toggle()]);
});

it('restores the button and shows an error when the send fails', async () => {
  state.jobs = [job('a')];
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render();
  await act(async () => {
    button(cancelA)?.click();
  });
  expect(container.textContent).not.toContain('mindroomUi.backgroundJobs.stopping');
  expect(button(cancelA)).toBeDefined();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.stopStepFailed', { step: taskName('tool a') })
  );
  // With the usage details, it names its tool.
  act(() => showUsageDetails());
  await act(async () => {
    button('mindroomUi.backgroundJobs.stopTaskFor{"tool":"tool_a"}')?.click();
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'mindroomUi.backgroundJobs.stopFailed{"tool":"tool_a"}'
  );
  state.jobs = [continuation];
  render();
  const headline = 'dev #01234567';
  await click(tr('mindroomUi.backgroundJobs.stopTaskFor', { tool: headline }));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    tr('mindroomUi.backgroundJobs.stopFailed', { tool: headline })
  );
});

it('says the jobs could not be stopped when Stop all fails', async () => {
  state.jobs = [job('a'), job('b')];
  state.send = vi.fn().mockRejectedValue(new Error('offline'));
  render();
  await click('mindroomUi.backgroundJobs.stopAll');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'mindroomUi.backgroundJobs.stopAllFailed'
  );
});

it('stop all sends one event for the view and marks every job stopping', async () => {
  state.jobs = [job('a'), job('b')];
  render();
  await act(async () => {
    button('mindroomUi.backgroundJobs.stopAll')?.click();
  });
  expect(state.send).toHaveBeenCalledTimes(1);
  expect(
    container.querySelectorAll('button[aria-label^="mindroomUi.backgroundJobs.stopTaskFor"]')
  ).toHaveLength(0);
});

it('renders a workflow run job row with title, counts, usage cells, and Stop', () => {
  showUsageDetails(true);
  const runId = 'wf-11111111111111111111111111111111';
  const workflowStore = getWorkflowRunStore(mx as never);
  workflowStore.ingest(
    '!room:example.org',
    '@mindroom_panels:example.org',
    {
      run: runId,
      sid: '1795389735000-a1b2c3d4',
      seq: 1,
      meta: {
        agent: 'panels',
        threadId: '$thread',
        title: 'Audit the sample module',
        status: 'running',
        attempt: 1,
        startedAt: 1795389735,
        endedAt: null,
        large: false,
        counts: {
          queued: 0,
          running: 2,
          waiting: 1,
          completed: 4,
          failed: 0,
          indeterminate: 0,
          cached: 0,
        },
        usage: {
          inputTokens: 12000,
          outputTokens: 3000,
          toolCalls: 5,
          costUsd: 0.25,
          projectedCostUsd: 0.5,
          costUnknown: false,
        },
      },
      snapshot: {
        phases: ['Audit'],
        groups: [],
        nodes: [],
        edges: [],
        messages: [],
        log: [],
        omitted: {
          queued: 0,
          running: 0,
          waiting: 0,
          completed: 0,
          failed: 0,
          edges: 0,
          groups: 0,
          phases: 0,
          log: 0,
          messages: 0,
        },
      },
    },
    Date.now()
  );
  state.jobs = [
    {
      jobId: 'job-wf-row',
      agentId: '@mindroom_panels:example.org',
      threadId: '$thread',
      kind: 'workflow',
      tool: 'workflow',
      status: 'running',
      startedAt: '2026-11-23T00:00:00+00:00',
      workflow: runId,
    },
  ];
  render();
  expect(container.querySelector('[data-job-kind="workflow"]')).not.toBeNull();
  expect(container.textContent).toContain('Audit the sample module');
  expect(container.textContent).toContain('mindroomUi.workflowRun.counts');
  expect(container.querySelector('[data-job-stat="calls"]')?.textContent).toBe('5');
  expect(container.querySelector('[data-cancel-job]')).not.toBeNull();
  const openBtn = container.querySelector<HTMLButtonElement>('[data-job-open]');
  expect(openBtn).not.toBeNull();
  act(() => {
    openBtn?.click();
  });
  expect(getDefaultStore().get(pendingRoomDestinationAtom)).toEqual({
    roomId: '!room:example.org',
    id: 'workflow',
    request: runId,
    threadId: '$thread',
  });
  act(() => workflowStore.clear());
});

it('opens approval review from the folded waiting pill without toggling, and keeps it open until closed or the room changes', () => {
  state.jobs = [job('a', { status: 'awaiting_approval' })];
  render(null);
  const pill = container.querySelector<HTMLButtonElement>('[data-job-review-approval]');
  expect(pill).not.toBeNull();
  expect(pill?.textContent).toContain('mindroomUi.backgroundJobs.waiting');
  expect(pill?.getAttribute('aria-label')).toBe(
    tr('mindroomUi.backgroundJobs.reviewApprovalFor', { tool: taskName('tool a') })
  );
  act(() => {
    pill?.click();
  });
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(
    container.querySelector('[data-testid="job-approval-dialog"]')?.getAttribute('data-job-id')
  ).toBe('a');
  expect(reviewDialog.lastProps?.viewThreadId).toBeNull();
  expect(reviewDialog.lastProps?.returnFocus.current).toBe(pill);

  // Flipping waiting off or removing the job does not auto-close the open review dialog.
  state.jobs = [];
  render(null);
  expect(container.querySelector('[data-testid="job-approval-dialog"]')).not.toBeNull();

  // Switching rooms closes the dialog.
  const otherRoom = { ...room, roomId: '!other:example.org' } as unknown as Room;
  render(null, true, false, otherRoom);
  expect(container.querySelector('[data-testid="job-approval-dialog"]')).toBeNull();
});

it('opens approval review from an expanded waiting tool row, collapses the list, and returns focus to the toggle', () => {
  state.jobs = [job('a'), job('b', { status: 'awaiting_approval' })];
  render(null);
  expand();
  const rows = [...container.querySelectorAll('li')];
  expect(rows[0]?.hasAttribute('data-job-reviewable')).toBe(false);
  expect(rows[1]?.hasAttribute('data-job-reviewable')).toBe(true);
  const reviewButtons = rows[1]?.querySelectorAll<HTMLButtonElement>('[data-job-review-approval]');
  expect(reviewButtons).toHaveLength(1);
  expect(reviewButtons?.[0]?.classList.contains('RowOpen')).toBe(true);
  // The pill inside a reviewable tool row is a non-interactive span (one focus stop per row).
  expect(rows[1]?.querySelector('span.Pill')?.textContent).toContain(
    'mindroomUi.backgroundJobs.waiting'
  );

  act(() => {
    reviewButtons?.[0]?.click();
  });
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('li')).toBeNull();
  expect(
    container.querySelector('[data-testid="job-approval-dialog"]')?.getAttribute('data-job-id')
  ).toBe('b');
  expect(reviewDialog.lastProps?.returnFocus.current).toBe(toggle());

  act(() => {
    container.querySelector<HTMLButtonElement>('[data-close-review]')?.click();
  });
  expect(container.querySelector('[data-testid="job-approval-dialog"]')).toBeNull();
});

it('on a waiting sub-agent row with a run, clicking the waiting pill opens review without opening the Sub-agents panel while clicking the row still opens it', () => {
  ingestRun('s1');
  state.jobs = [
    subagentJob('a', { subagent: 's1', run: 'run-s1', status: 'awaiting_approval' }),
    job('b'),
  ];
  render('$thread');
  expand();
  const row = container.querySelector('li[data-job-kind="subagent"]');
  expect(row?.hasAttribute('data-job-reviewable')).toBe(false);
  const pill = row?.querySelector<HTMLButtonElement>('button.PillButton[data-job-review-approval]');
  expect(pill).not.toBeNull();

  act(() => {
    pill?.click();
  });
  expect(
    container.querySelector('[data-testid="job-approval-dialog"]')?.getAttribute('data-job-id')
  ).toBe('a');
  expect(getDefaultStore().get(pendingRoomDestinationAtom)).toBeUndefined();

  act(() => {
    container.querySelector<HTMLButtonElement>('[data-close-review]')?.click();
  });
  expand();
  const openBtn = container.querySelector<HTMLButtonElement>(
    'li[data-job-kind="subagent"] [data-job-open]'
  );
  act(() => {
    openBtn?.click();
  });
  expect(getDefaultStore().get(pendingRoomDestinationAtom)).toEqual({
    roomId: room.roomId,
    threadId: '$thread',
    id: 'subagents',
    request: 'run-s1',
  });
  expect(container.querySelector('[data-testid="job-approval-dialog"]')).toBeNull();
});

it('disables clickable approval review when readOnly is true', () => {
  state.jobs = [job('a', { status: 'awaiting_approval' })];
  render('$thread', false, true);
  expect(container.textContent).toContain('mindroomUi.backgroundJobs.waiting');
  expect(container.querySelectorAll('[data-job-review-approval]')).toHaveLength(0);

  state.jobs = [job('a'), job('b', { status: 'awaiting_approval' })];
  render('$thread', false, true);
  expand();
  expect(container.textContent).toContain('mindroomUi.backgroundJobs.waiting');
  expect(container.querySelectorAll('[data-job-review-approval]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-job-reviewable]')).toHaveLength(0);
});

it.each([false, true])('opens the secret thread without review (expanded: %s)', (expanded) => {
  state.jobs = [job('a', { status: 'awaiting_approval', waitingOn: 'secret' })];
  if (expanded) state.jobs.push(job('b', { status: 'awaiting_approval' }));
  render(null);
  if (expanded) {
    expect(container.querySelector('[data-needs-approval]')?.textContent).toContain(
      tr('mindroomUi.backgroundJobs.waitingCount', { count: 2 })
    );
    expand();
  }
  const open = container.querySelector<HTMLButtonElement>('button[data-job-open-secret]');
  expect(open?.getAttribute('aria-label')).toBe(
    tr('mindroomUi.backgroundJobs.openSecretFor', { tool: taskName('tool a') })
  );
  expect(open?.classList.contains(expanded ? 'RowOpen' : 'PillButton')).toBe(true);
  expect(!!open?.closest('[data-job-actionable]')).toBe(expanded);
  expect(open?.closest('[data-job-reviewable]')).toBeNull();
  act(() => open?.click());
  expect(navigation.navigateRoomThread).toHaveBeenCalledWith(room.roomId, '$thread');
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(reviewDialog.lastProps).toBeUndefined();
});

it.each([
  ['$thread', '$thread', false],
  [null, null, false],
  [null, '~local-echo', false],
  [null, '$thread', true],
] as const)(
  'keeps secret waits passive in view %s for %s (read only: %s)',
  (view, threadId, readOnly) => {
    state.jobs = [job('a', { status: 'awaiting_approval', waitingOn: 'secret', threadId })];
    render(view, true, readOnly);
    expect(container.querySelector('span.Pill')?.textContent).toBe(
      'mindroomUi.backgroundJobs.waitingSecret'
    );
    expect(
      container.querySelector('[data-job-open-secret], [data-job-review-approval]')
    ).toBeNull();
  }
);

it('shows a passive desktop pill with a tooltip and a screen-reader hint, plus the thread button', () => {
  state.jobs = [job('a', { status: 'awaiting_approval', waitingOn: 'desktop' })];
  render(null);
  const pill = container.querySelector('span.Pill.PillHint');
  const hint = 'mindroomUi.backgroundJobs.waitingDesktopHint';
  expect(pill?.querySelector('.PillText')?.textContent).toBe(
    'mindroomUi.backgroundJobs.waitingDesktop'
  );
  expect(pill?.getAttribute('title')).toBe(hint);
  expect(pill?.querySelector('.VisuallyHidden:not([aria-hidden])')?.textContent?.trim()).toBe(hint);
  expect(container.querySelector('[data-job-open-secret], [data-job-review-approval]')).toBeNull();
  expect(container.querySelector('[data-job-thread="$thread"]')).not.toBeNull();
});

it('restores focus to the surviving bar toggle when the folded pill disappears after approval, or focusConversation when the bar unmounts', async () => {
  vi.useFakeTimers();
  try {
    const focusConversation = vi.fn();
    state.jobs = [job('a', { status: 'awaiting_approval' })];
    render(null, true, false, room, focusConversation);
    const pill = container.querySelector<HTMLButtonElement>('[data-job-review-approval]')!;
    act(() => {
      pill.click();
    });
    expect(reviewDialog.lastProps?.returnFocus.current).toBe(pill);

    // Approval resolves: pill unmounts while job stays running in the folded bar.
    state.jobs = [job('a', { status: 'running' })];
    render(null, true, false, room, focusConversation);
    expect(pill.isConnected).toBe(false);
    act(() => {
      reviewDialog.lastProps?.fallbackFocus?.();
    });
    expect(document.activeElement).toBe(toggle());
    expect(focusConversation).not.toHaveBeenCalled();

    // Job finishes, hold expires, and bar unmounts while dialog stays open: fallbackFocus calls focusConversation.
    state.jobs = [];
    render(null, true, false, room, focusConversation);
    await act(() => vi.advanceTimersByTime(2_000));
    expect(container.querySelector('[data-jobs-bar]')).toBeNull();
    expect(container.querySelector('[data-testid="job-approval-dialog"]')).not.toBeNull();
    act(() => {
      reviewDialog.lastProps?.fallbackFocus?.();
    });
    expect(focusConversation).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('skips rendering and subscriptions while its pane is collapsed', () => {
  state.jobs = [job('a', { toolCallId: 'call-1' })];
  signals.subscribe.mockClear();
  act(() => {
    root.render(
      <PaneCollapsedContext.Provider value>
        <BackgroundJobsBar room={room} threadId={null} canCancel />
      </PaneCollapsedContext.Provider>
    );
  });
  expect(container.querySelector('[data-jobs-bar]')).toBeNull();
  expect(signals.subscribe).not.toHaveBeenCalled();
});
