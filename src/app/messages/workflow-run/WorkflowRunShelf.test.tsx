// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ManualExpansionStateContext } from '../../ui/manualExpansionState';
import { getWorkflowRunStore } from '../live/workflowRunStore';
import { ROOM, VIEWER, workflowEvent } from './workflowRunEvents.test-utils';
import { WorkflowRunShelf } from './WorkflowRunShelf';
import { planWorkflowRunShelves } from './workflowRunShelves';

afterEach(cleanup);

it('shows bounded status dots and partial cost without registering any collapsed cards', () => {
  const events = [
    workflowEvent(1),
    workflowEvent(2, { status: 'failed', costUsd: null }),
    workflowEvent(3, { status: 'interrupted' }),
    workflowEvent(4, { status: 'cancelled' }),
    ...Array.from({ length: 6 }, (_, i) => workflowEvent(i + 5)),
  ];
  const { byAnchor } = planWorkflowRunShelves({
    roomId: ROOM,
    events,
    viewerId: VIEWER,
    isHidden: () => false,
    timelineSetFor: () => undefined,
  });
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
