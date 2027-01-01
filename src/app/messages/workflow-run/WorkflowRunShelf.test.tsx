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
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { parseWorkflowRunGraph } from '../../matrix/protocol/workflowFrame';
import {
  parseWorkflowRunCard,
  WORKFLOW_CONTROL_EVENT_TYPE,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../../matrix/protocol/workflowRunContent';
import * as messageRenderers from '../../plugins/messageRenderers';
import { pendingRoomDestinationAtom } from '../../navigation/destinationContext';
import { conversationKey, conversationPanelsAtom } from '../../navigation/conversationPanels';
import { ManualExpansionStateContext } from '../../ui/manualExpansionState';
import { getWorkflowRunStore } from '../live/workflowRunStore';
import {
  AGENT,
  ROOM,
  START,
  VIEWER,
  runId,
  shelfRows,
  workflowContent,
  workflowEdit,
  workflowEvent,
} from './workflowRunEvents.test-utils';
import { WorkflowRunShelf } from './WorkflowRunShelf';
import {
  planWorkflowRunShelves,
  useGroupedWorkflowRunShelves,
  useWorkflowRunLookup,
  useWorkflowRunShelfPlan,
} from './workflowRunShelves';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function shelfHarness(
  mx = { getRoom: () => null, getUserId: () => VIEWER } as unknown as MatrixClient
) {
  const disclosureState = new Map<string, boolean>();
  const jotai = createStore();
  const store = getWorkflowRunStore(mx);
  const wrapper = ({ children }: PropsWithChildren) => (
    <Provider store={jotai}>
      <MatrixClientProvider value={mx}>
        <ManualExpansionStateContext value={disclosureState}>
          {children}
        </ManualExpansionStateContext>
      </MatrixClientProvider>
    </Provider>
  );
  return { wrapper, jotai, store };
}

it('shows bounded status dots and partial cost without registering any collapsed cards', () => {
  const events = [
    workflowEvent(1, { costUsd: 0.509 }),
    workflowEvent(2, { status: 'failed', costUsd: null }),
    workflowEvent(3, { status: 'interrupted' }),
    workflowEvent(4, { status: 'cancelled' }),
    ...Array.from({ length: 6 }, (_, i) => workflowEvent(i + 5)),
  ];
  const { byAnchor } = planWorkflowRunShelves(shelfRows(events));
  const group = byAnchor.get('$run1')!;
  const { wrapper, store } = shelfHarness();
  const showCard = vi.spyOn(store, 'showCard');
  const element = <WorkflowRunShelf group={group} roomId={ROOM} />;
  const { container, unmount } = render(element, { wrapper });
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
  render(element, { wrapper });
  expect(screen.getByRole('button', { name: /10 workflows/ }).getAttribute('aria-expanded')).toBe(
    'true'
  );
  cleanup();
  store.clear();
});

it('keeps a shelf open when an older run becomes its anchor, and remembers the close', () => {
  const events = [workflowEvent(1), workflowEvent(2), workflowEvent(3)];
  const initial = planWorkflowRunShelves(shelfRows(events.slice(1))).byAnchor.get('$run2')!;
  const prepended = planWorkflowRunShelves(shelfRows(events)).byAnchor.get('$run1')!;
  const { wrapper, store } = shelfHarness();
  const shelf = (group: typeof initial) => (
    <WorkflowRunShelf key={group.members[0].eventId} group={group} roomId={ROOM} />
  );
  const { rerender } = render(shelf(initial), { wrapper });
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
  store.clear();
});

it.each(['mounted', 'remounted'] as const)(
  'keeps a %s shelf closed when a resumed run finishes and rejoins',
  (lifecycle) => {
    const firstTwo = [workflowEvent(1), workflowEvent(2)];
    const finished = planWorkflowRunShelves(
      shelfRows([...firstTwo, workflowEvent(3)])
    ).byAnchor.get('$run1')!;
    const resumed = planWorkflowRunShelves(
      shelfRows([...firstTwo, workflowEvent(3, { status: 'running' })])
    ).byAnchor.get('$run1')!;
    const { wrapper, store } = shelfHarness();
    const shelf = (group: typeof finished) => <WorkflowRunShelf group={group} roomId={ROOM} />;
    const { rerender, unmount } = render(shelf(finished), { wrapper });
    const threeRunToggle = () => screen.getByRole('button', { name: /3 workflows/ });
    fireEvent.click(threeRunToggle());

    rerender(shelf(resumed));
    const twoRunToggle = screen.getByRole('button', { name: /2 workflows/ });
    expect(twoRunToggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(twoRunToggle);
    expect(twoRunToggle.getAttribute('aria-expanded')).toBe('false');

    if (lifecycle === 'remounted') {
      unmount();
      render(shelf(finished), { wrapper });
    } else {
      rerender(shelf(finished));
    }
    expect(threeRunToggle().getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(threeRunToggle());
    cleanup();
    render(shelf(finished), { wrapper });
    expect(threeRunToggle().getAttribute('aria-expanded')).toBe('true');
    cleanup();
    store.clear();
  }
);

it.each(['mounted', 'remounted'] as const)(
  'keeps the newer close when a %s shelf merges with a closed shelf',
  (lifecycle) => {
    const events = [1, 2, 3, 4, 5].map((index) => workflowEvent(index, { requester: VIEWER }));
    const finished = planWorkflowRunShelves(shelfRows(events));
    const split = planWorkflowRunShelves(
      shelfRows(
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
    const { wrapper, store } = shelfHarness(mx);
    const shelves = (plan: typeof finished) =>
      Array.from(plan.byAnchor, ([anchor, group]) => (
        <WorkflowRunShelf key={anchor} group={group} roomId={ROOM} />
      ));
    const { rerender, unmount } = render(shelves(finished), { wrapper });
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
      render(shelves(finished), { wrapper });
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
    render(shelves(finished), { wrapper });
    expect(mergedToggle().getAttribute('aria-expanded')).toBe('false');
    cleanup();
    store.clear();
  }
);

it('keeps confirmation and a pending Resume when the shelf is closed and reopened', async () => {
  vi.useFakeTimers();
  const group = planWorkflowRunShelves(
    shelfRows([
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
  const { wrapper, store } = shelfHarness(mx);
  const showCard = vi.spyOn(store, 'showCard');
  render(<WorkflowRunShelf group={group} roomId={ROOM} />, { wrapper });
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
  const { wrapper, store, jotai } = shelfHarness();
  const original = parseWorkflowRunCard(second.getContent())!;
  store.showCard(ROOM, AGENT, original, second.getTs());
  jotai.set(conversationPanelsAtom, {
    [conversationKey(ROOM)]: { kind: 'workflow', run: original.run, threadId: null },
  });
  const showCard = vi.spyOn(store, 'showCard');
  const { result, rerender } = renderHook(useWorkflowRunShelfPlan, {
    initialProps: shelfRows([first, second]),
    wrapper,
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
  rerender(shelfRows([first, second, edit]));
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

it.each(['running', 'failed', 'interrupted', 'cancelled'] as const)(
  'does not offer a %s workflow to activity, and leaves the other completed singleton claimable',
  (status) => {
    const { wrapper } = shelfHarness();
    const { result } = renderHook(
      (rows: ReturnType<typeof shelfRows>) => {
        const lookup = useWorkflowRunLookup(rows);
        const shelf = useGroupedWorkflowRunShelves(lookup);
        const remaining = useGroupedWorkflowRunShelves(lookup, new Set(['$run2']));
        return { lookup, shelf, remaining };
      },
      {
        wrapper,
        initialProps: shelfRows([workflowEvent(1, { status }), workflowEvent(2)]),
      }
    );
    expect([...result.current.lookup.completedById.keys()]).toEqual(['$run2']);
    expect(result.current.shelf.byAnchor.size).toBe(status === 'running' ? 0 : 1);
    expect(result.current.remaining.byAnchor.size).toBe(0);
  }
);

it('offers a singleton on live completion and forwards its durable edit to an open Graph', () => {
  const { wrapper, jotai, store } = shelfHarness();
  const event = workflowEvent(1, { status: 'running' });
  const card = parseWorkflowRunCard(event.getContent())!;
  const run = card.run;
  const threadId = '$root';
  jotai.set(conversationPanelsAtom, {
    [conversationKey(ROOM, threadId)]: { kind: 'workflow', run, threadId },
  });
  const { result, rerender } = renderHook(
    (rows: ReturnType<typeof shelfRows>) => {
      const lookup = useWorkflowRunLookup(rows);
      useGroupedWorkflowRunShelves(lookup, new Set(['$run1']));
      return lookup;
    },
    { wrapper, initialProps: shelfRows([event]) }
  );
  expect(result.current.completedById.size).toBe(0);
  const now = Date.now();
  act(() =>
    store.ingest(
      ROOM,
      AGENT,
      {
        run,
        seq: 1,
        sid: `${now}-aaaaaaaa`,
        snapshot: parseWorkflowRunGraph({})!,
        meta: {
          ...card,
          status: 'completed',
          startedAt: now / 1000 - 1,
          endedAt: now / 1000,
          agent: 'sample',
          threadId,
        },
      },
      now
    )
  );
  expect([...result.current.completedById.keys()]).toEqual(['$run1']);
  const durable = workflowContent(1);
  event.makeReplaced(
    workflowEdit(
      '$run1',
      {
        ...durable,
        [WORKFLOW_RUN_CONTENT_KEY]: {
          ...durable[WORKFLOW_RUN_CONTENT_KEY],
          ended_at: now / 1000 + 1,
          graph: { log: ['Done'] },
        },
      },
      { eventId: '$edit', ts: now + 1000 }
    )
  );
  rerender(shelfRows([event]));
  expect(store.getView(ROOM, run)?.graph?.log).toEqual(['Done']);
  expect(store.getView(ROOM, run)?.threadId).toBe(threadId);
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
  const inputs = shelfRows([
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
  const { wrapper, store, jotai } = shelfHarness();
  function Shelf() {
    const { byAnchor } = useWorkflowRunShelfPlan(inputs);
    return <WorkflowRunShelf group={byAnchor.get(threadId)!} roomId={ROOM} threadId={threadId} />;
  }
  try {
    render(<Shelf />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: /2 workflows/ }));
    expect(store.getView(ROOM, runId(1))?.threadId).toBe(threadId);
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(jotai.get(pendingRoomDestinationAtom)).toEqual({
      roomId: ROOM,
      id: 'workflow',
      request: runId(1),
      threadId,
    });
    expect(store.getView(ROOM, runId(1))?.threadId).toBe(threadId);
  } finally {
    cleanup();
    store.clear();
  }
});

it('falls back to a trusted shelf card when discovery revokes its live overlay', () => {
  const custom = '@sample:example.test';
  const { wrapper, store } = shelfHarness();
  const rows = shelfRows([workflowEvent(1), workflowEvent(2)]);
  setKnownMindroomAgents(VIEWER, new Set([custom]));
  try {
    const { result } = renderHook(useWorkflowRunShelfPlan, { wrapper, initialProps: rows });
    expect(result.current.byAnchor.size).toBe(1);
    const card = parseWorkflowRunCard(workflowContent(2))!;
    const now = Date.now();
    act(() =>
      store.ingest(
        ROOM,
        custom,
        {
          run: card.run,
          sid: `${now}-aaaaaaaa`,
          seq: 1,
          meta: {
            ...card,
            status: 'running',
            agent: 'sample',
            attempt: 2,
            threadId: null,
            startedAt: now / 1000,
          },
          snapshot: parseWorkflowRunGraph({})!,
        },
        now
      )
    );
    expect(result.current.byAnchor.size).toBe(0);
    act(() => setKnownMindroomAgents(VIEWER, new Set()));
    expect(result.current.byAnchor.size).toBe(1);
    expect(store.get(ROOM, card.run)?.sender).toBe(custom);
  } finally {
    cleanup();
    store.clear();
    setKnownMindroomAgents(VIEWER, new Set());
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
  const { wrapper } = shelfHarness();
  try {
    const { result, rerender } = renderHook(useWorkflowRunShelfPlan, {
      initialProps: shelfRows([first, second]),
      wrapper,
    });
    expect([...result.current.hiddenEventIds]).toEqual(['$run2']);
    second.makeReplaced(edit);
    rerender(shelfRows([first, second, edit]));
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
