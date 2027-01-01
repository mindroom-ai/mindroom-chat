// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { Activity } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MatrixEvent, type IContent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pendingRoomDestinationAtom } from '../../navigation/destinationContext';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { RoomProvider } from '../../matrix/hooks/useRoom';
import { MINDROOM_BACKGROUND_JOB_CANCEL_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import { keepCancelsOf } from '../../matrix/state/sentCancels';
import {
  WORKFLOW_CONTROL_EVENT_TYPE,
  WORKFLOW_RUN_CONTENT_KEY,
  type WorkflowRunCard as WorkflowRunCardData,
} from '../../matrix/protocol/workflowRunContent';
import { parseWorkflowFrame, parseWorkflowRunGraph } from '../../matrix/protocol/workflowFrame';
import { Button as kitButton } from '../../ui/kit/Button.css';
import { ManualExpansionStateContext } from '../../ui/manualExpansionState';
import { getWorkflowRunStore } from '../live/workflowRunStore';
import frames from '../live/__fixtures__/workflow-frames-v1.json';
import { RenderMessageContent } from '../content/RenderMessageContent';
import { WorkflowRunCard } from './WorkflowRunCard';
import { WorkflowRunControls } from './WorkflowRunSummary';

const ROOM_ID = '!room:example.org';
const THREAD_ID = '$thread-sample-1';
const VIEWER = '@alex:example.org';
const OTHER = '@sam:example.org';
const AGENT = '@mindroom_panels:example.org';
const firstFrame = frames[0]!;
const RUN = firstFrame.run;

const makeCard = (overrides: Partial<WorkflowRunCardData> = {}): WorkflowRunCardData => ({
  run: RUN,
  jobId: 'job-wf-1',
  requester: VIEWER,
  title: 'Audit the sample module',
  status: 'running',
  counts: {
    queued: 0,
    running: 2,
    waiting: 0,
    completed: 0,
    failed: 0,
    indeterminate: 0,
    cached: 0,
  },
  usage: {
    inputTokens: 1000,
    outputTokens: 200,
    toolCalls: 4,
    costUsd: 0.12,
    projectedCostUsd: 0.45,
    costUnknown: false,
  },
  phases: ['Audit', 'Verify'],
  attempt: 1,
  startedAt: 1795389735,
  endedAt: null,
  error: null,
  large: false,
  ...overrides,
});

const receiptToggle = () => screen.getByRole('button', { name: /Audit the sample module/ });

const expectClasses = (button: HTMLElement, classes: string) => {
  expect(Array.from(button.classList)).toEqual(expect.arrayContaining(classes.split(/\s+/)));
};

const makeClient = ({
  userId = VIEWER,
  canCancel = true,
  sendEvent = vi.fn(async () => ({ event_id: '$sent-1' })),
}: {
  userId?: string;
  canCancel?: boolean;
  sendEvent?: ReturnType<typeof vi.fn>;
} = {}) => {
  const powerLevelsEvent = new MatrixEvent({
    type: 'm.room.power_levels',
    state_key: '',
    room_id: ROOM_ID,
    sender: VIEWER,
    content: {
      users_default: canCancel ? 50 : 0,
      events_default: 50,
      events: { [MINDROOM_BACKGROUND_JOB_CANCEL_EVENT]: 50 },
    },
  });
  const createEvent = new MatrixEvent({
    type: 'm.room.create',
    state_key: '',
    room_id: ROOM_ID,
    sender: OTHER,
    content: { room_version: '11' },
  });
  const currentState = {
    getStateEvents: (type: string) => {
      if (type === 'm.room.power_levels') return powerLevelsEvent;
      if (type === 'm.room.create') return createEvent;
      return null;
    },
  };
  const room = Object.assign(new EventEmitter(), {
    roomId: ROOM_ID,
    getLiveTimeline: () => ({ getState: () => currentState }),
  }) as unknown as Room;

  const mx = Object.assign(new EventEmitter(), {
    getUserId: () => userId,
    getRoom: (id: string) => (id === ROOM_ID ? room : null),
    makeTxnId: () => 'txn-1',
    sendEvent,
  }) as unknown as MatrixClient;
  (room as unknown as { client: MatrixClient }).client = mx;

  return mx;
};

describe('WorkflowRunCard', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    cleanup();
    keepCancelsOf(ROOM_ID, new Set());
    vi.useRealTimers();
  });

  it.each([
    ['running', 'Checking exports', 'Checking exports'],
    ['waiting', undefined, 'Waiting for a sample'],
    ['completed', undefined, undefined],
    ['failed', 'Checking exports', undefined],
  ] as const)('shows description and live progress for %s', (status, statusText, expected) => {
    const mx = makeClient();
    const description = 'Check that sample exports match the reference.';
    const graph = parseWorkflowRunGraph({
      log: ['Checks started', ' Waiting for a sample ', ' '],
    })!;
    const { container } = render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={makeCard({ description, graph, status, statusText })}
          roomId={ROOM_ID}
        />
      </MatrixClientProvider>
    );
    if (expected === undefined) {
      const toggle = receiptToggle();
      const panel = document.getElementById(toggle.getAttribute('aria-controls')!);
      expect(panel?.hidden).toBe(true);
      fireEvent.click(toggle);
      expect(panel?.hidden).toBe(false);
      expect(container.querySelector('[data-workflow-run-progress]')).toBeNull();
    }
    expect(screen.getByText(description)).toBeTruthy();
    expect(container.querySelector('[data-workflow-live-status]')?.textContent).toBe(expected);
  });

  it('shows and announces live progress including queued steps but not double-counting cached steps', () => {
    const mx = makeClient();
    const counts = {
      queued: 6,
      completed: 8,
      failed: 1,
      indeterminate: 2,
      running: 2,
      waiting: 1,
      cached: 5,
    };
    const card = makeCard({ counts });
    const { rerender } = render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard card={card} roomId={ROOM_ID} />
      </MatrixClientProvider>
    );
    const progress = screen.getByRole('progressbar', { name: 'Audit the sample module' });
    expect(progress.getAttribute('aria-valuemin')).toBe('0');
    expect(progress.getAttribute('aria-valuemax')).toBe('20');
    expect(progress.getAttribute('aria-valuenow')).toBe('8');
    expect(progress.getAttribute('aria-valuetext')).toBe('8/20 steps');
    const segments = Array.from(progress.querySelectorAll('span'));
    expect(segments.map((part) => part.style.inlineSize)).toEqual(['40%', '15%', '10%', '5%']);
    expect(segments.every((part) => part.getAttribute('aria-hidden') === 'true')).toBe(true);

    rerender(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard card={{ ...card, counts: { ...counts, queued: 86 } }} roomId={ROOM_ID} />
      </MatrixClientProvider>
    );
    expect(progress.getAttribute('aria-valuemax')).toBe('100');
    expect(progress.getAttribute('aria-valuenow')).toBe('8');
    expect(progress.getAttribute('aria-valuetext')).toBe('8/100 steps');
  });

  it('prefers the live run over the card it was posted with', () => {
    const mx = makeClient();
    const store = getWorkflowRunStore(mx);
    const liveFrame = parseWorkflowFrame({
      ...firstFrame,
      meta: {
        ...firstFrame.meta,
        status: 'waiting',
        counts: {
          queued: 0,
          running: 8,
          waiting: 1,
          completed: 12,
          failed: 0,
          indeterminate: 0,
          cached: 0,
        },
      },
    })!;
    store.ingest(ROOM_ID, AGENT, liveFrame, Date.now());

    render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={makeCard({ status: 'running' })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
        />
      </MatrixClientProvider>
    );

    expect(screen.getByText('Waiting for you')).toBeTruthy();
    expect(screen.getByText('12 steps done, 8 running, 1 waiting')).toBeTruthy();
  });

  it('reports one completed step without live counters on a finished card', () => {
    const mx = makeClient();
    const card = makeCard();
    render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={{
            ...card,
            status: 'completed',
            counts: { ...card.counts, running: 0, completed: 1 },
          }}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
        />
      </MatrixClientProvider>
    );
    expect(receiptToggle().textContent).toContain('1 step done');
    expect(screen.queryByText(/0 running|0 waiting/)).toBeNull();
  });

  it.each(['running', 'completed'] as const)('rounds a lower-bound cost down when %s', (status) => {
    const mx = makeClient();
    const card = makeCard({ status });
    render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={{ ...card, usage: { ...card.usage, costUsd: 0.509, costUnknown: true } }}
          roomId={ROOM_ID}
        />
      </MatrixClientProvider>
    );
    if (status === 'completed') {
      expect(receiptToggle().textContent).toContain('at least $0.50 so far');
    } else {
      expect(screen.getByText('at least $0.50 so far', { exact: true })).toBeTruthy();
    }
  });

  it('disables the same Stop button after sending one job cancel event', async () => {
    const sendEvent = vi.fn(async () => ({ event_id: '$cancel-1' }));
    const mx = makeClient({ sendEvent });

    render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard card={makeCard()} roomId={ROOM_ID} threadId={THREAD_ID} sender={AGENT} />
      </MatrixClientProvider>
    );

    const stop = screen.getByRole<HTMLButtonElement>('button', { name: 'Stop' });
    fireEvent.click(stop);
    expect(sendEvent).toHaveBeenCalledWith(
      ROOM_ID,
      MINDROOM_BACKGROUND_JOB_CANCEL_EVENT,
      { job_id: 'job-wf-1', 'm.relates_to': { rel_type: 'm.thread', event_id: THREAD_ID } },
      'txn-1'
    );
    const stopping = await screen.findByRole<HTMLButtonElement>('button', { name: 'Stopping…' });
    expect(stopping).toBe(stop);
    expect(stopping.disabled).toBe(true);
    stopping.click();
    expect(sendEvent).toHaveBeenCalledTimes(1);
    expectClasses(stopping, kitButton({ size: 'sm', tone: 'critical', fill: 'Soft' }));
  });

  it('offers Resume to the requester of an interrupted run only, and Run again on a finished one', async () => {
    const sendEvent = vi.fn(async () => ({ event_id: '$resume-1' }));
    const mx = makeClient({ userId: VIEWER, sendEvent });

    const { rerender } = render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={makeCard({
            status: 'interrupted',
            endedAt: 1795389800,
            error: 'Stopped at the cost limit ($1.00 of $1.00).',
          })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
          sender={AGENT}
        />
      </MatrixClientProvider>
    );

    expect(receiptToggle().textContent).toContain('Stopped at the cost limit ($1.00 of $1.00).');
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    fireEvent.click(receiptToggle());
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(sendEvent).toHaveBeenCalledWith(
      ROOM_ID,
      WORKFLOW_CONTROL_EVENT_TYPE,
      { run: RUN, action: 'resume', 'm.relates_to': { rel_type: 'm.thread', event_id: THREAD_ID } },
      'txn-1'
    );
    expect(await screen.findByText('Starting…')).toBeTruthy();

    rerender(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={makeCard({ status: 'completed', endedAt: 1795389800, attempt: 2 })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
          sender={AGENT}
        />
      </MatrixClientProvider>
    );
    expect(screen.getByRole('button', { name: 'Run again' })).toBeTruthy();

    const otherClient = makeClient({ userId: OTHER });
    rerender(
      <MatrixClientProvider value={otherClient}>
        <WorkflowRunCard
          card={makeCard({ status: 'interrupted', endedAt: 1795389800 })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
          sender={AGENT}
        />
      </MatrixClientProvider>
    );
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
  });

  it('shows why a run failed, how many calls failed, and saved workflow name when present', () => {
    const mx = makeClient();
    render(
      <MatrixClientProvider value={mx}>
        <WorkflowRunCard
          card={makeCard({
            name: 'audit-module',
            status: 'failed',
            endedAt: 1795389800,
            error: 'RuntimeError: checks failed',
            counts: {
              queued: 0,
              running: 0,
              waiting: 0,
              completed: 5,
              failed: 2,
              indeterminate: 1,
              cached: 0,
            },
          })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
        />
      </MatrixClientProvider>
    );

    expect(screen.getByText('audit-module')).toBeTruthy();
    expect(receiptToggle().textContent).toContain('RuntimeError: checks failed');
    fireEvent.click(receiptToggle());
    expect(screen.getAllByText('RuntimeError: checks failed')).toHaveLength(2);
    expect(screen.getByText('3 failed')).toBeTruthy();
  });

  it('shows no Stop to a viewer who may not cancel jobs, and none on a finished run', () => {
    const restricted = makeClient({ canCancel: false });
    const { rerender } = render(
      <MatrixClientProvider value={restricted}>
        <WorkflowRunCard
          card={makeCard({ status: 'running' })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
        />
      </MatrixClientProvider>
    );
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();

    const allowed = makeClient({ canCancel: true });
    rerender(
      <MatrixClientProvider value={allowed}>
        <WorkflowRunCard
          card={makeCard({ status: 'completed', endedAt: 1795389800 })}
          roomId={ROOM_ID}
          threadId={THREAD_ID}
        />
      </MatrixClientProvider>
    );
    const toggle = receiptToggle();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('does not render a card for workflow content from a person', () => {
    const mx = makeClient();
    const content: IContent = {
      msgtype: 'm.notice',
      body: 'Plain fallback text from a person',
      [WORKFLOW_RUN_CONTENT_KEY]: {
        run: RUN,
        job_id: 'job-wf-1',
        requester: VIEWER,
        title: 'Spoofed workflow',
        status: 'running',
        counts: {
          queued: 0,
          running: 1,
          waiting: 0,
          completed: 0,
          failed: 0,
          indeterminate: 0,
          cached: 0,
        },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          tool_calls: 0,
          cost_usd: '0',
          cost_unknown: false,
        },
        phases: [],
        attempt: 1,
        started_at: 1795389735,
        ended_at: null,
        error: null,
        large: false,
      },
    };
    const personEvent = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$ev-person',
      room_id: ROOM_ID,
      sender: OTHER,
      origin_server_ts: 1,
      content,
    });
    render(
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={mx}>
          <RenderMessageContent
            displayName="Sam"
            msgType="m.notice"
            ts={1}
            edited={false}
            getContent={() => content as never}
            mediaAutoLoad={false}
            urlPreview={false}
            linkifyOpts={{}}
            htmlReactParserOptions={{}}
            roomId={ROOM_ID}
            eventId="$ev-person"
            mEvent={personEvent}
          />
        </MatrixClientProvider>
      </ClientConfigProvider>
    );

    expect(screen.getByText('Plain fallback text from a person')).toBeTruthy();
    expect(screen.queryByText('Spoofed workflow')).toBeNull();
  });

  it('shows Graph on the card only when there is a graph to show and opens the panel', () => {
    const mx = makeClient();
    const jotaiStore = createStore();
    const { rerender } = render(
      <JotaiProvider store={jotaiStore}>
        <MatrixClientProvider value={mx}>
          <WorkflowRunCard
            card={makeCard({ graph: undefined })}
            roomId={ROOM_ID}
            threadId={THREAD_ID}
          />
        </MatrixClientProvider>
      </JotaiProvider>
    );
    expect(screen.queryByRole('button', { name: 'Graph' })).toBeNull();

    const cardWithGraph = makeCard({
      status: 'completed',
      endedAt: 1795389800,
      graph: parseWorkflowRunGraph({ phases: ['Audit'] })!,
    });
    rerender(
      <JotaiProvider store={jotaiStore}>
        <MatrixClientProvider value={mx}>
          <WorkflowRunCard
            card={cardWithGraph}
            roomId={ROOM_ID}
            threadId={THREAD_ID}
            sender={AGENT}
          />
        </MatrixClientProvider>
      </JotaiProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(getWorkflowRunStore(mx).getView(ROOM_ID, RUN)?.graph).toBeDefined();
    expect(jotaiStore.get(pendingRoomDestinationAtom)).toEqual({
      roomId: ROOM_ID,
      id: 'workflow',
      request: RUN,
      threadId: THREAD_ID,
    });
  });

  it('does not let a stale live running frame override a newer durable waiting card edit', () => {
    vi.useFakeTimers();
    const mx = makeClient();
    const store = getWorkflowRunStore(mx);
    store.ingest(
      ROOM_ID,
      AGENT,
      {
        run: RUN,
        sid: '1795389735000-a1b2c3d4',
        seq: 1,
        meta: {
          agent: 'panels',
          threadId: THREAD_ID,
          title: 'Audit the sample module',
          status: 'running',
          attempt: 1,
          startedAt: 1795389735,
          endedAt: null,
          large: false,
          counts: {
            queued: 0,
            running: 2,
            waiting: 0,
            completed: 1,
            failed: 0,
            indeterminate: 0,
            cached: 0,
          },
          usage: {
            inputTokens: 1000,
            outputTokens: 100,
            toolCalls: 2,
            costUsd: 0.05,
            costUnknown: false,
          },
        },
        snapshot: parseWorkflowRunGraph({ phases: ['Audit'] })!,
      },
      1000
    );
    vi.advanceTimersByTime(30_000);

    const waitingCard = makeCard({
      status: 'waiting',
      counts: {
        queued: 0,
        running: 1,
        waiting: 1,
        completed: 1,
        failed: 0,
        indeterminate: 0,
        cached: 0,
      },
    });
    render(
      <JotaiProvider>
        <MatrixClientProvider value={mx}>
          <WorkflowRunCard
            card={waitingCard}
            roomId={ROOM_ID}
            threadId={THREAD_ID}
            sender={AGENT}
          />
        </MatrixClientProvider>
      </JotaiProvider>
    );

    const cardEl = document.querySelector(`[data-workflow-run-card="${RUN}"]`);
    expect(cardEl?.getAttribute('data-workflow-run-status')).toBe('waiting');
    expect(screen.getByRole('button', { name: 'Graph' })).toBeTruthy();
  });

  it('keeps newer live progress instead of reverting to an older running card on timeout', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const mx = makeClient();
    const store = getWorkflowRunStore(mx);
    const oldCard = makeCard({
      status: 'running',
      counts: {
        queued: 50,
        running: 1,
        waiting: 0,
        completed: 0,
        failed: 0,
        indeterminate: 0,
        cached: 0,
      },
    });
    render(
      <JotaiProvider>
        <MatrixClientProvider value={mx}>
          <WorkflowRunCard
            card={oldCard}
            roomId={ROOM_ID}
            threadId={THREAD_ID}
            sender={AGENT}
            updatedAt={1000}
          />
        </MatrixClientProvider>
      </JotaiProvider>
    );
    act(() => {
      store.ingest(
        ROOM_ID,
        AGENT,
        {
          run: RUN,
          sid: '1795389735000-a1b2c3d4',
          seq: 2,
          meta: {
            agent: 'panels',
            threadId: THREAD_ID,
            title: 'Audit the sample module',
            status: 'running',
            attempt: 1,
            startedAt: 1795389735,
            endedAt: null,
            large: false,
            counts: {
              queued: 5,
              running: 1,
              waiting: 0,
              completed: 45,
              failed: 0,
              indeterminate: 0,
              cached: 0,
            },
            usage: {
              inputTokens: 2000,
              outputTokens: 200,
              toolCalls: 4,
              costUsd: 0.05,
              costUnknown: false,
            },
          },
          snapshot: parseWorkflowRunGraph({ phases: ['Audit'] })!,
        },
        5000
      );
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByText('45 steps done, 1 running, 0 waiting')).toBeTruthy();
  });

  it('shows the Reused count when a resumed run reuses cached nodes', () => {
    const mx = makeClient();
    const card = makeCard({
      attempt: 2,
      counts: {
        queued: 0,
        running: 1,
        waiting: 0,
        completed: 6,
        failed: 0,
        indeterminate: 0,
        cached: 6,
      },
    });
    render(
      <JotaiProvider>
        <MatrixClientProvider value={mx}>
          <WorkflowRunCard card={card} roomId={ROOM_ID} threadId={THREAD_ID} sender={AGENT} />
        </MatrixClientProvider>
      </JotaiProvider>
    );
    expect(screen.getByText('Reused: 6')).toBeTruthy();
  });

  it('hides Graph on an inherited card from another room and keeps it on a same-room card', () => {
    const mx = makeClient();
    const cardWithGraph = makeCard({
      status: 'completed',
      endedAt: 1795389800,
      graph: parseWorkflowRunGraph({ phases: ['Audit'] })!,
    });
    const otherRoom = { roomId: '!other:example.org' } as unknown as Room;
    const sameRoom = { roomId: ROOM_ID } as unknown as Room;

    const { rerender } = render(
      <JotaiProvider>
        <MatrixClientProvider value={mx}>
          <RoomProvider value={otherRoom}>
            <WorkflowRunCard
              card={cardWithGraph}
              roomId={ROOM_ID}
              threadId={THREAD_ID}
              sender={AGENT}
              readOnly
            />
          </RoomProvider>
        </MatrixClientProvider>
      </JotaiProvider>
    );
    expect(screen.queryByRole('button', { name: 'Graph' })).toBeNull();

    rerender(
      <JotaiProvider>
        <MatrixClientProvider value={mx}>
          <RoomProvider value={sameRoom}>
            <WorkflowRunCard
              card={cardWithGraph}
              roomId={ROOM_ID}
              threadId={THREAD_ID}
              sender={AGENT}
              readOnly
            />
          </RoomProvider>
        </MatrixClientProvider>
      </JotaiProvider>
    );
    expect(screen.getByRole('button', { name: 'Graph' })).toBeTruthy();
  });

  it.each([
    'before timeout',
    'after timeout',
    'during a retry',
    'after a retry',
    'in a hidden shelf',
  ])('shares a Run again guard across remounts and handles failure %s', async (timing) => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const first = new Promise<{ event_id: string }>((_, fail) => {
      reject = fail;
    });
    const sendEvent = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({ event_id: '$retry' });
    const mx = makeClient({ sendEvent });
    const card = makeCard({ status: 'completed', endedAt: 1795389800 });
    const expansion = new Map<string, boolean>();
    const onError = vi.fn();
    const hiddenShelf = timing === 'in a hidden shelf';
    const wrap = (showRow: boolean, showGraph = false, hideShelf = false) => (
      <MatrixClientProvider value={mx}>
        <ManualExpansionStateContext value={expansion}>
          <Activity mode={hideShelf ? 'hidden' : 'visible'}>
            {showRow && (
              <WorkflowRunCard card={card} roomId={ROOM_ID} threadId={THREAD_ID} sender={AGENT} />
            )}
          </Activity>
        </ManualExpansionStateContext>
        {showGraph && (
          <section aria-label="Graph controls">
            <WorkflowRunControls
              room={mx.getRoom(ROOM_ID)!}
              run={RUN}
              view={{ ...card, sender: AGENT, live: undefined }}
              jobId={null}
              threadId={THREAD_ID}
              onError={onError}
            />
          </section>
        )}
      </MatrixClientProvider>
    );
    const { rerender } = render(wrap(true));
    fireEvent.click(receiptToggle());
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm run again' }));
    expect(sendEvent).toHaveBeenCalledTimes(1);

    if (!hiddenShelf) {
      rerender(wrap(false));
      expect(screen.queryByRole('button', { name: 'Starting…' })).toBeNull();
      rerender(wrap(true));
    }
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Starting…' }).disabled).toBe(
      true
    );
    rerender(wrap(true, true));
    const graph = within(screen.getByRole('region', { name: 'Graph controls' }));
    expect(graph.getByRole<HTMLButtonElement>('button', { name: 'Starting…' }).disabled).toBe(true);
    const advance = async () => {
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
    };
    const expire = async () => {
      await advance();
      expect(screen.getAllByRole('button', { name: 'Run again' })).toHaveLength(2);
    };
    if (timing !== 'before timeout' && !hiddenShelf) await expire();

    const retried = timing === 'during a retry' || timing === 'after a retry';
    if (retried) {
      fireEvent.click(graph.getByRole('button', { name: 'Run again' }));
      await act(async () => {
        fireEvent.click(graph.getByRole('button', { name: 'Confirm run again' }));
      });
      expect(sendEvent).toHaveBeenCalledTimes(2);
      if (timing === 'after a retry') await expire();
    }
    if (hiddenShelf) rerender(wrap(true, true, true));
    else if (!retried) fireEvent.click(receiptToggle());
    onError.mockClear();
    await act(async () => reject(new Error('Run again failed')));
    if (retried) {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(onError).not.toHaveBeenCalled();
      expect(screen.queryAllByRole('button', { name: 'Starting…' })).toHaveLength(
        timing === 'during a retry' ? 2 : 0
      );
    } else {
      expect(screen.queryByRole('alert')).toBeNull();
      await advance();
      if (hiddenShelf) rerender(wrap(true, true));
      else fireEvent.click(receiptToggle());
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(onError).toHaveBeenLastCalledWith(screen.getByRole('alert').textContent);
      expect(screen.getAllByRole('button', { name: 'Run again' })).toHaveLength(2);
    }
  });

  it('keeps action tones and restores focus around Run again confirmation', async () => {
    const sendEvent = vi.fn(async () => ({ event_id: '$resume-2' }));
    const mx = makeClient({ userId: VIEWER, sendEvent });
    const graph = parseWorkflowRunGraph({ phases: ['Audit'] })!;
    const outerKeyDown = vi.fn();
    const wrap = (card: ReturnType<typeof makeCard>) => (
      <div onKeyDown={outerKeyDown}>
        <JotaiProvider>
          <MatrixClientProvider value={mx}>
            <WorkflowRunCard card={card} roomId={ROOM_ID} threadId={THREAD_ID} sender={AGENT} />
          </MatrixClientProvider>
        </JotaiProvider>
      </div>
    );

    const { rerender } = render(
      wrap(makeCard({ status: 'completed', endedAt: 1795389800, graph }))
    );
    const primaryClass = kitButton({ size: 'sm', tone: 'primary', fill: 'Soft' });
    const neutralClass = kitButton({ size: 'sm', tone: 'neutral', fill: 'Soft' });
    const graphButton = screen.getByRole('button', { name: 'Graph' });
    const toggle = receiptToggle();
    expectClasses(graphButton, primaryClass);
    expect(graphButton.parentElement).toBe(toggle.parentElement);
    expect(toggle.querySelector('button')).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expectClasses(screen.getByRole('button', { name: 'Run again' }), neutralClass);

    // 1st click enters confirmation and moves focus to Cancel; Cancel restores focus to Run again.
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(sendEvent).not.toHaveBeenCalled();
    const confirm = screen.getByRole('button', { name: 'Confirm run again' });
    expectClasses(confirm, primaryClass);
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    expectClasses(cancelBtn, neutralClass);
    expect(document.activeElement).toBe(cancelBtn);

    // Collapsing the receipt hides the actions without losing the pending confirmation.
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: 'Confirm run again' })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Confirm run again' })).toBeTruthy();

    // Escape outside the confirmation container is not swallowed and leaves confirmation open.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Graph' }), { key: 'Escape' });
    expect(outerKeyDown).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Confirm run again' })).toBeTruthy();

    fireEvent.click(cancelBtn);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run again' }));

    // Scoped Escape inside confirmation stops propagation and restores focus to Run again.
    outerKeyDown.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm run again' }), { key: 'Escape' });
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run again' }));

    // Confirm sends resume.
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm run again' }));
    });
    expect(sendEvent).toHaveBeenCalledWith(
      ROOM_ID,
      WORKFLOW_CONTROL_EVENT_TYPE,
      { run: RUN, action: 'resume', 'm.relates_to': { rel_type: 'm.thread', event_id: THREAD_ID } },
      'txn-1'
    );

    // A failed run keeps one-click neutral Resume.
    sendEvent.mockClear();
    rerender(wrap(makeCard({ status: 'failed', attempt: 2, endedAt: 1795389850, graph })));
    const resumeBtn = screen.getByRole('button', { name: 'Resume' });
    expectClasses(resumeBtn, neutralClass);
    await act(async () => {
      fireEvent.click(resumeBtn);
    });
    expect(sendEvent).toHaveBeenCalledTimes(1);
  });
});
