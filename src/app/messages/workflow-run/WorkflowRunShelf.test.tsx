// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from '@testing-library/react';
import { EventEmitter } from 'node:events';
import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  parseWorkflowRunCard,
  WORKFLOW_CONTROL_EVENT_TYPE,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../../matrix/protocol/workflowRunContent';
import * as messageRenderers from '../../plugins/messageRenderers';
import { openWorkflowRunPanel, workflowRunPanelAtom } from '../../navigation/workflowPanel';
import { ManualExpansionStateContext } from '../../ui/manualExpansionState';
import { getWorkflowRunStore } from '../live/workflowRunStore';
import {
  AGENT,
  ROOM,
  START,
  VIEWER,
  runId,
  workflowContent,
  workflowEdit,
  workflowEvent,
} from './workflowRunEvents.test-utils';
import { WorkflowRunShelf } from './WorkflowRunShelf';
import { useSyncWorkflowRunPanelCard } from './useSyncWorkflowRunPanelCard';
import { planWorkflowRunShelves, useWorkflowRunShelfPlan } from './workflowRunShelves';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const rows = (events: readonly MatrixEvent[]) => ({
  roomId: ROOM,
  events,
  viewerId: VIEWER,
  isHidden: () => false,
  timelineSetFor: () => undefined,
});

const usePlanWithGraphSync = (shelfRows: ReturnType<typeof rows>) => {
  const plan = useWorkflowRunShelfPlan(shelfRows);
  useSyncWorkflowRunPanelCard(shelfRows.roomId, plan);
  return plan;
};

it('shows bounded status dots and partial cost without registering any collapsed cards', () => {
  const events = [
    workflowEvent(1, { costUsd: 0.509 }),
    workflowEvent(2, { status: 'failed', costUsd: null }),
    workflowEvent(3, { status: 'interrupted' }),
    workflowEvent(4, { status: 'cancelled' }),
    ...Array.from({ length: 6 }, (_, i) => workflowEvent(i + 5)),
  ];
  const { byAnchor } = planWorkflowRunShelves(rows(events));
  const group = byAnchor.get('$run1')!;
  const mx = { getRoom: () => null } as unknown as MatrixClient;
  const store = getWorkflowRunStore(mx);
  const showCard = vi.spyOn(store, 'showCard');
  const disclosureState = new Map<string, boolean>();
  const element = (
    <MatrixClientProvider value={mx}>
      <ManualExpansionStateContext value={disclosureState}>
        <WorkflowRunShelf group={group} roomId={ROOM} />
      </ManualExpansionStateContext>
    </MatrixClientProvider>
  );
  const { container, unmount } = render(element);
  const shelf = container.querySelector<HTMLElement>('[data-workflow-run-shelf]')!;
  const toggle = within(shelf).getByRole('button', { name: /10 workflows/ });
  expect(toggle.textContent).toMatch(
    /7 done · 1 failed · 1 interrupted · 1 cancelled · 55 steps done · at least \$4\.50.*Failed/
  );
  expect(screen.getByText('+2').parentElement?.childElementCount).toBe(9);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)?.hidden).toBe(true);
  expect(shelf.querySelectorAll('[data-workflow-run-card]')).toHaveLength(0);
  expect(showCard).not.toHaveBeenCalled();

  fireEvent.click(toggle);
  expect(shelf.querySelectorAll('[data-workflow-run-card]')).toHaveLength(10);
  expect(shelf.querySelectorAll('[data-workflow-run-status="failed"]')).toHaveLength(1);
  expect(showCard).toHaveBeenCalledTimes(10);
  unmount();
  render(element);
  expect(screen.getByRole('button', { name: /10 workflows/ }).getAttribute('aria-expanded')).toBe(
    'true'
  );
  cleanup();
  store.clear();
});

it('keeps a shelf open when an older run becomes its anchor, and clears it on close', () => {
  const events = [workflowEvent(1), workflowEvent(2), workflowEvent(3)];
  const initial = planWorkflowRunShelves(rows(events.slice(1))).byAnchor.get('$run2')!;
  const prepended = planWorkflowRunShelves(rows(events)).byAnchor.get('$run1')!;
  const mx = { getRoom: () => null } as unknown as MatrixClient;
  const disclosureState = new Map<string, boolean>();
  const shelf = (group: typeof initial) => (
    <MatrixClientProvider value={mx}>
      <ManualExpansionStateContext value={disclosureState}>
        <WorkflowRunShelf key={group.members[0].eventId} group={group} roomId={ROOM} />
      </ManualExpansionStateContext>
    </MatrixClientProvider>
  );
  const { rerender } = render(shelf(initial));
  fireEvent.click(screen.getByRole('button', { name: /2 workflows/ }));

  rerender(shelf(prepended));
  const toggle = screen.getByRole('button', { name: /3 workflows/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(toggle);

  rerender(shelf(initial));
  expect(screen.getByRole('button', { name: /2 workflows/ }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  cleanup();
  getWorkflowRunStore(mx).clear();
});

it.each(['mounted', 'remounted'] as const)(
  'keeps a %s shelf closed when a resumed run finishes and rejoins',
  (lifecycle) => {
    const firstTwo = [workflowEvent(1), workflowEvent(2)];
    const finished = planWorkflowRunShelves(rows([...firstTwo, workflowEvent(3)])).byAnchor.get(
      '$run1'
    )!;
    const resumed = planWorkflowRunShelves(
      rows([...firstTwo, workflowEvent(3, { status: 'running' })])
    ).byAnchor.get('$run1')!;
    const mx = { getRoom: () => null } as unknown as MatrixClient;
    const disclosureState = new Map<string, boolean>();
    const shelf = (group: typeof finished) => (
      <MatrixClientProvider value={mx}>
        <ManualExpansionStateContext value={disclosureState}>
          <WorkflowRunShelf group={group} roomId={ROOM} />
        </ManualExpansionStateContext>
      </MatrixClientProvider>
    );
    const { rerender, unmount } = render(shelf(finished));
    const threeRunToggle = () => screen.getByRole('button', { name: /3 workflows/ });
    fireEvent.click(threeRunToggle());

    rerender(shelf(resumed));
    const twoRunToggle = screen.getByRole('button', { name: /2 workflows/ });
    expect(twoRunToggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(twoRunToggle);
    expect(twoRunToggle.getAttribute('aria-expanded')).toBe('false');

    if (lifecycle === 'remounted') {
      unmount();
      render(shelf(finished));
    } else {
      rerender(shelf(finished));
    }
    expect(threeRunToggle().getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(threeRunToggle());
    cleanup();
    render(shelf(finished));
    expect(threeRunToggle().getAttribute('aria-expanded')).toBe('true');
    cleanup();
    getWorkflowRunStore(mx).clear();
  }
);

it.each(['mounted', 'remounted'] as const)(
  'keeps the newer close when a %s shelf merges with a closed shelf',
  (lifecycle) => {
    const events = [1, 2, 3, 4, 5].map((index) => workflowEvent(index, { requester: VIEWER }));
    const finished = planWorkflowRunShelves(rows(events));
    const split = planWorkflowRunShelves(
      rows(
        events.map((event, index) =>
          index === 2 ? workflowEvent(3, { status: 'running' }) : event
        )
      )
    );
    const room = {
      roomId: ROOM,
      getLiveTimeline: () => ({ getState: () => null }),
    } as unknown as Room;
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => room,
      getUserId: () => VIEWER,
    }) as unknown as MatrixClient;
    (room as unknown as { client: MatrixClient }).client = mx;
    const disclosureState = new Map<string, boolean>();
    const shelves = (plan: typeof finished) => (
      <MatrixClientProvider value={mx}>
        <ManualExpansionStateContext value={disclosureState}>
          {Array.from(plan.byAnchor, ([anchor, group]) => (
            <WorkflowRunShelf key={anchor} group={group} roomId={ROOM} />
          ))}
        </ManualExpansionStateContext>
      </MatrixClientProvider>
    );
    const { rerender, unmount } = render(shelves(finished));
    const mergedToggle = () => screen.getByRole('button', { name: /5 workflows/ });
    fireEvent.click(mergedToggle());
    if (lifecycle === 'mounted') {
      fireEvent.click(screen.getByRole('button', { name: /Example workflow 1/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    }

    rerender(shelves(split));
    const [left, right] = screen.getAllByRole('button', { name: /2 workflows/ });
    expect(right!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(right!);
    expect(right!.getAttribute('aria-expanded')).toBe('false');
    expect(left!.getAttribute('aria-expanded')).toBe('true');

    if (lifecycle === 'remounted') {
      unmount();
      render(shelves(finished));
    } else {
      rerender(shelves(finished));
      expect(mergedToggle()).toBe(left);
    }
    expect(mergedToggle().getAttribute('aria-expanded')).toBe('false');
    if (lifecycle === 'mounted') {
      expect(screen.queryByRole('button', { name: 'Confirm run again' })).toBeNull();
      fireEvent.click(mergedToggle());
      expect(screen.getByRole('button', { name: 'Confirm run again' })).toBeTruthy();
      fireEvent.click(mergedToggle());
    }

    cleanup();
    render(shelves(finished));
    expect(mergedToggle().getAttribute('aria-expanded')).toBe('false');
    cleanup();
    getWorkflowRunStore(mx).clear();
  }
);

it('keeps confirmation and a pending Resume when the shelf is closed and reopened', async () => {
  vi.useFakeTimers();
  const group = planWorkflowRunShelves(
    rows([
      workflowEvent(1, { requester: VIEWER }),
      workflowEvent(2, { status: 'failed', requester: VIEWER }),
    ])
  ).byAnchor.get('$run1')!;
  const sendEvent = vi.fn(async () => ({ event_id: '$control' }));
  const room = {
    roomId: ROOM,
    getLiveTimeline: () => ({ getState: () => null }),
  } as unknown as Room;
  const mx = Object.assign(new EventEmitter(), {
    getRoom: () => room,
    getUserId: () => VIEWER,
    makeTxnId: () => 'sample-txn',
    sendEvent,
  }) as unknown as MatrixClient;
  (room as unknown as { client: MatrixClient }).client = mx;
  const store = getWorkflowRunStore(mx);
  const showCard = vi.spyOn(store, 'showCard');
  render(
    <MatrixClientProvider value={mx}>
      <WorkflowRunShelf group={group} roomId={ROOM} />
    </MatrixClientProvider>
  );
  const shelf = screen.getByRole('button', { name: /2 workflows/ });
  fireEvent.click(shelf);
  fireEvent.click(screen.getByRole('button', { name: /Example workflow 1/ }));
  fireEvent.click(screen.getByRole('button', { name: /Example workflow 2/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Resume' })));
  expect(sendEvent).toHaveBeenCalledWith(
    ROOM,
    WORKFLOW_CONTROL_EVENT_TYPE,
    { action: 'resume', run: runId(2) },
    'sample-txn'
  );
  showCard.mockClear();
  fireEvent.click(shelf);
  expect(screen.queryByRole('button', { name: 'Confirm run again' })).toBeNull();
  act(() => {
    vi.advanceTimersByTime(14_000);
  });
  expect(showCard).not.toHaveBeenCalled();

  fireEvent.click(shelf);
  expect(screen.getByRole('button', { name: 'Confirm run again' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Starting…' }).disabled).toBe(true);
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  expect(sendEvent).toHaveBeenCalledTimes(1);
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Resume' }).disabled).toBe(false);
  cleanup();
  store.clear();
});

it('forwards a terminal edit to the open Graph panel without mounting the shelf', () => {
  const first = workflowEvent(1);
  const second = workflowEvent(2, { status: 'running' });
  const mx = {} as MatrixClient;
  const store = getWorkflowRunStore(mx);
  const jotai = createStore();
  const original = parseWorkflowRunCard(second.getContent())!;
  store.showCard(ROOM, AGENT, original, second.getTs());
  openWorkflowRunPanel(jotai, ROOM, original.run);
  const showCard = vi.spyOn(store, 'showCard');
  const { result, rerender } = renderHook(usePlanWithGraphSync, {
    initialProps: rows([first, second]),
    wrapper: ({ children }: PropsWithChildren) => (
      <Provider store={jotai}>
        <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
      </Provider>
    ),
  });
  expect(result.current.byAnchor.size).toBe(0);
  expect(store.getView(ROOM, original.run)?.status).toBe('running');
  expect(showCard).not.toHaveBeenCalled();

  const content = workflowContent(2, 'completed');
  const edit = workflowEdit(
    '$run2',
    {
      ...content,
      [WORKFLOW_RUN_CONTENT_KEY]: {
        ...content[WORKFLOW_RUN_CONTENT_KEY],
        graph: { log: ['Sample workflow finished'] },
      },
    },
    { eventId: '$edit-run2', ts: START + 4000 }
  );
  second.makeReplaced(edit);
  rerender(rows([first, second, edit]));
  expect([...result.current.hiddenEventIds]).toEqual(['$run2']);
  expect(store.getView(ROOM, original.run)).toMatchObject({
    status: 'completed',
    graph: { log: ['Sample workflow finished'] },
  });
  expect(showCard).toHaveBeenCalledTimes(1);
  expect(store.getView(ROOM, runId(1))).toBeUndefined();
  cleanup();
  store.clear();
});

it('keeps the thread ID when opening Graph from a shelved thread root', () => {
  const content = workflowContent(1);
  const root = new MatrixEvent({
    ...workflowEvent(1).event,
    unsigned: { 'm.relations': { 'm.thread': { count: 1 } } },
    content: {
      ...content,
      [WORKFLOW_RUN_CONTENT_KEY]: {
        ...content[WORKFLOW_RUN_CONTENT_KEY],
        graph: { log: ['Sample workflow finished'] },
      },
    },
  });
  const threadId = root.getId()!;
  const reply = workflowEvent(2);
  const shelfRows = rows([
    root,
    new MatrixEvent({
      ...reply.event,
      content: {
        ...reply.getContent(),
        'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
      },
    }),
  ]);
  expect(root.isThreadRoot).toBe(true);
  expect(root.threadRootId).toBeUndefined();
  const mx = { getRoom: () => null } as unknown as MatrixClient;
  const store = getWorkflowRunStore(mx);
  const jotai = createStore();
  function Shelf() {
    const { byAnchor } = usePlanWithGraphSync(shelfRows);
    return <WorkflowRunShelf group={byAnchor.get(threadId)!} roomId={ROOM} threadId={threadId} />;
  }
  try {
    render(
      <Provider store={jotai}>
        <MatrixClientProvider value={mx}>
          <Shelf />
        </MatrixClientProvider>
      </Provider>
    );
    fireEvent.click(screen.getByRole('button', { name: /2 workflows/ }));
    expect(store.getView(ROOM, runId(1))?.threadId).toBe(threadId);
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(jotai.get(workflowRunPanelAtom)).toMatchObject({ run: runId(1), threadId });
    expect(store.getView(ROOM, runId(1))?.threadId).toBe(threadId);
  } finally {
    cleanup();
    store.clear();
  }
});

it('keeps a run standalone when a plugin renderer matches its latest edit', () => {
  const first = workflowEvent(1);
  const second = workflowEvent(2);
  const content = { ...workflowContent(2), body: 'Example plugin notice' };
  const edit = workflowEdit(second.getId()!, content, {
    eventId: '$sample-edit',
    ts: START + 3000,
  });
  const match = vi.spyOn(messageRenderers, 'pickRenderer').mockImplementation((_config, event) =>
    event?.content.body === content.body
      ? {
          id: 'sample',
          tag: 'sample@1.0.0',
          renderer: { match: () => true, Component: () => null },
        }
      : undefined
  );
  const mx = {} as MatrixClient;
  try {
    const { result, rerender } = renderHook((props) => useWorkflowRunShelfPlan(props), {
      initialProps: rows([first, second]),
      wrapper: ({ children }: PropsWithChildren) => (
        <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
      ),
    });
    expect([...result.current.hiddenEventIds]).toEqual(['$run2']);
    second.makeReplaced(edit);
    rerender(rows([first, second, edit]));
    expect(result.current.byAnchor.size).toBe(0);
    expect(result.current.hiddenEventIds.size).toBe(0);
    expect(match).toHaveBeenLastCalledWith(
      undefined,
      {
        eventId: '$run2',
        roomId: ROOM,
        type: 'm.room.message',
        sender: AGENT,
        content,
      },
      VIEWER
    );
  } finally {
    cleanup();
    match.mockRestore();
  }
});
